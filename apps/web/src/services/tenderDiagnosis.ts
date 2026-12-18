import { API_BASE_URL } from './api';
import { getVaultDocumentKind, isUsableVaultDocument, type VaultDocument } from './companyVaultService';
import type { PdfTextPage } from './pdfPageText';
import { normalizeProcurementText } from './procurementModalities';

const MAX_BATCH_TEXT = 32_000;
const MAX_BATCH_PAGES = 8;

export interface CitedRequirement {
  title: string;
  page: number | null;
  numeral: string | null;
  quote: string | null;
  full_line: boolean;
  verification_note: string | null;
}

interface DiagnosisBatchResult {
  requirements: CitedRequirement[];
  incomplete: boolean;
}

export interface CompanyEvidence {
  document: VaultDocument;
  pages: PdfTextPage[];
}

export interface VerifiedEvidence {
  document: VaultDocument;
  page: number;
  quote: string;
}

export function mentionsProcessReference(pages: PdfTextPage[], processNumber: string): boolean {
  const stageSuffix = /\s+\((?:fase de selecci[oó]n\s*\()?presentaci[oó]n de ofertas?\)?\)\s*$/i;
  const reference = normalizeProcurementText(processNumber.replace(stageSuffix, ''));
  if (!reference) return false;
  return pages.some(({ text }) => ` ${normalizeProcurementText(text)} `.includes(` ${reference} `));
}

export function groupDiagnosisPages(pages: PdfTextPage[]): { batches: PdfTextPage[][]; skipped: number[] } {
  const batches: PdfTextPage[][] = [];
  const skipped: number[] = [];
  let batch: PdfTextPage[] = [];
  let length = 0;
  for (const page of pages) {
    if (!page.text.trim() || page.text.length > MAX_BATCH_TEXT) {
      skipped.push(page.page);
      continue;
    }
    if (batch.length === MAX_BATCH_PAGES || length + page.text.length > MAX_BATCH_TEXT) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(page);
    length += page.text.length;
  }
  if (batch.length) batches.push(batch);
  return { batches, skipped };
}

export async function fetchOfficialTenderPdf(
  tender: { source_platform: string; secop_id?: string; process_url?: string },
  signal: AbortSignal,
): Promise<{ file: File; version: string | null }> {
  const { apiAuthorization } = await import('./supabase');
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(65_000)]);
  const options: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...await apiAuthorization() },
    body: JSON.stringify(tender),
    signal: requestSignal,
  };
  const url = API_BASE_URL + '/api/v1/secop/tender-diagnosis/source';
  let response = await fetch(url, options);
  if (response.status === 502 || response.status === 503) {
    await new Promise<void>(resolve => setTimeout(resolve, 1000));
    requestSignal.throwIfAborted();
    response = await fetch(url, options);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('Inicia sesión nuevamente para consultar el pliego.');
    if (response.status === 429) throw new Error('Se alcanzó el límite de consultas de pliegos. Intenta nuevamente en un minuto.');
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.detail === 'string' ? body.detail : 'No pudimos obtener el pliego de SECOP.');
  }
  if (response.headers.get('content-type') !== 'application/pdf') {
    throw new Error('SECOP no devolvió un PDF legible para este pliego.');
  }
  const encodedName = response.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const name = encodedName ? decodeURIComponent(encodedName) : 'Pliego de SECOP.pdf';
  return {
    file: new File([await response.blob()], name, { type: 'application/pdf' }),
    version: response.headers.get('etag'),
  };
}

class DiagnosisUnavailable extends Error {}

async function analyzeDiagnosisPages(pages: PdfTextPage[], signal: AbortSignal): Promise<DiagnosisBatchResult> {
  const { apiAuthorization } = await import('./supabase');
  const response = await fetch(`${API_BASE_URL}/api/v1/secop/tender-diagnosis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...await apiAuthorization() },
    body: JSON.stringify({ pages }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('Inicia sesión nuevamente para analizar el pliego.');
    if (response.status === 429) throw new Error('Se alcanzó el límite de análisis. Intenta nuevamente en un minuto.');
    const message = 'El servicio de análisis no pudo leer estas páginas.';
    if (response.status === 503) throw new DiagnosisUnavailable(message);
    throw new Error(message);
  }
  const result: DiagnosisBatchResult = await response.json();
  if (!Array.isArray(result.requirements) || typeof result.incomplete !== 'boolean') throw new Error('Respuesta de análisis inválida.');
  return result;
}

type DiagnosisAttempt = { pages: number[] } & ({ result: DiagnosisBatchResult } | { error: unknown });

export async function analyzeDiagnosisBatch(pages: PdfTextPage[], signal: AbortSignal): Promise<DiagnosisAttempt[]> {
  async function attempt(chunk: PdfTextPage[]): Promise<DiagnosisAttempt> {
    signal.throwIfAborted();
    const numbers = chunk.map(page => page.page);
    try {
      return { pages: numbers, result: await analyzeDiagnosisPages(chunk, signal) };
    } catch (error) {
      signal.throwIfAborted();
      return { pages: numbers, error };
    }
  }

  const first = await attempt(pages);
  const shouldSplit = 'error' in first
    ? first.error instanceof DiagnosisUnavailable
    : first.result.incomplete && first.result.requirements.length === 0;
  if (!shouldSplit || pages.length < 2) return [first];

  const middle = Math.ceil(pages.length / 2);
  return [
    await attempt(pages.slice(0, middle)),
    await attempt(pages.slice(middle)),
  ];
}

const metricLabels = {
  liquidity: '(?:indice de )?liquidez(?: corriente)?',
  debt: '(?:(?:indice|nivel) de )?endeudamiento(?: total)?',
};
const amount = '(\\d{1,3}(?:[.,]\\d{1,4})?)';
const lowerLimit = '(?:≥|>=|igual o superior a|mayor o igual a|minim[oa](?: de)?)';
const upperLimit = '(?:≤|<=|igual o inferior a|menor o igual a|maxim[oa](?: de)?)';
const numericIntro = '(?:el proponente debera acreditar (?:un |una )?)?';
const plainRutRequirement = /^(?:(?:el proponente debera\s+)?(?:adjuntar|aportar|presentar)\s+(?:(?:una )?copia (?:del |de )?|el )?)?(?:rut|registro unico tributario)(?:\s*\((?:rut|registro unico tributario)\))?\.?$/;

function normalizeMetric(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function companyIsIdentified(pages: PdfTextPage[], companyNit: string): boolean {
  const company = companyNit.match(/^([\d. ]+?)(?:\s*-\s*(\d))?$/);
  const base = company?.[1].replace(/\D/g, '');
  if (!company || !base || base.length < 6) return false;

  const ids = pages.flatMap(page => [...page.text.matchAll(/\bN\.?I\.?T\.?\s*[:#]?\s*(\d{1,3}(?:\.\d{3}){1,3}|\d{6,12})(?:\s*-\s*(\d))?(?!\d)/gi)]);
  return ids.length > 0 && ids.every(id => id[1].replace(/\D/g, '') === base && (!company[2] || !id[2] || id[2] === company[2]));
}

export function verifyCompanySupport(requirement: CitedRequirement, supports: CompanyEvidence[], companyNit: string): VerifiedEvidence | undefined {
  if (!requirement.page || !requirement.numeral || !requirement.quote || !requirement.full_line) return undefined;
  const clause = normalizeMetric(requirement.quote).replace(/^\d+(?:\.\d+)*[.)]?\s+/, '');
  if (plainRutRequirement.test(clause)) {
    for (const { document, pages } of supports) {
      if (getVaultDocumentKind(document) !== 'rut' || !isUsableVaultDocument(document) || !companyIsIdentified(pages, companyNit)) continue;
      for (const page of pages) {
        const heading = page.text.split('\n').find(line => /^registro unico tributario(?:\s*\(rut\))?$/.test(normalizeMetric(line)));
        if (heading) return { document, page: page.page, quote: heading.trim() };
      }
    }
    return undefined;
  }

  const minimum = new RegExp(`^${numericIntro}${metricLabels.liquidity}\\s*:?\\s*${lowerLimit}\\s*${amount}(?:\\s+veces)?[.]?$`).exec(clause);
  const maximum = new RegExp(`^${numericIntro}${metricLabels.debt}\\s*:?\\s*${upperLimit}\\s*${amount}\\s*%[.]?$`).exec(clause);
  if (!minimum && !maximum) return undefined;

  const label = minimum ? metricLabels.liquidity : metricLabels.debt;
  const unit = minimum ? '(?:\\s+veces)?' : '\\s*%';
  const evidencePattern = new RegExp(`^${label}\\s*[:=]\\s*${amount}${unit}[.]?$`);
  const comparison = Number((minimum?.[1] ?? maximum?.[1])?.replace(',', '.'));
  const verified: Array<VerifiedEvidence & { value: number }> = [];
  for (const support of supports) {
    const { document, pages } = support;
    const kind = getVaultDocumentKind(document);
    if ((kind !== 'rup' && kind !== 'financieros') || !isUsableVaultDocument(document) || !companyIsIdentified(pages, companyNit)) continue;
    for (const page of pages) {
      for (const line of page.text.split('\n')) {
        const match = evidencePattern.exec(normalizeMetric(line));
        if (match) verified.push({ document, page: page.page, quote: line.trim(), value: Number(match[1].replace(',', '.')) });
      }
    }
  }

  const evidence = verified[0];
  if (!evidence || verified.some(item => item.value !== evidence.value)) return undefined;
  return (minimum ? evidence.value >= comparison : evidence.value <= comparison) ? evidence : undefined;
}

export function relatedVaultSupports(text: string, documents: VaultDocument[]): VaultDocument[] {
  const requirement = normalizeProcurementText(text);
  return documents.filter(doc => {
    switch (getVaultDocumentKind(doc)) {
      case 'rup': return /\b(?:rup|registro unico de proponentes|liquidez|endeudamiento|unspsc|experiencia)\b/.test(requirement);
      case 'rut': return /\b(?:rut|registro unico tributario)\b/.test(requirement);
      case 'camara': return /\b(?:camara de comercio|existencia y representacion)\b/.test(requirement);
      case 'financieros': return /\b(?:financier[oa]s?|liquidez|endeudamiento|patrimonio)\b/.test(requirement);
      case 'seguridad_social': return /\b(?:seguridad social|parafiscales)\b/.test(requirement);
      case 'antecedentes':
      case 'procuraduria':
      case 'contraloria':
      case 'policia': return /\b(?:antecedentes|procuraduria|contraloria|policia)\b/.test(requirement);
      default: return doc.category === 'experiencia' && /\b(?:experiencia|certificaciones? de contratos?)\b/.test(requirement);
    }
  });
}
