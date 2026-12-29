import { API_BASE_URL } from './api';
import { requestWithDiagnosisQuota } from './diagnosisQuota';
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
  pending_pages?: number[];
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

export function groupDiagnosisPages(pages: PdfTextPage[], maxPages = MAX_BATCH_PAGES): { batches: PdfTextPage[][]; skipped: number[] } {
  const batches: PdfTextPage[][] = [];
  const skipped: number[] = [];
  let batch: PdfTextPage[] = [];
  let length = 0;
  for (const page of pages) {
    if (!page.text.trim() || page.text.length > MAX_BATCH_TEXT) {
      skipped.push(page.page);
      continue;
    }
    if (batch.length === maxPages || length + page.text.length > MAX_BATCH_TEXT) {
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
class DiagnosisBlocked extends Error {}
type DiagnosisQuotaProgress = (seconds: number, pages: number[]) => void;

function canRetryAnalysis(error: unknown): boolean {
  return error instanceof DiagnosisUnavailable || error instanceof TypeError
    || (error instanceof DOMException && error.name === 'TimeoutError');
}

async function analyzeDiagnosisPages(
  pages: PdfTextPage[], signal: AbortSignal, onQuotaProgress?: (seconds: number) => void,
): Promise<DiagnosisBatchResult> {
  const { apiAuthorization } = await import('./supabase');
  const request = async () => fetch(`${API_BASE_URL}/api/v1/secop/tender-diagnosis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...await apiAuthorization() },
    body: JSON.stringify({ pages }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
  });
  const response = await requestWithDiagnosisQuota(request, signal, onQuotaProgress);
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new DiagnosisBlocked('Inicia sesión nuevamente para analizar el pliego.');
    if (response.status === 429) throw new DiagnosisBlocked('Se alcanzó el límite de análisis. Intenta nuevamente en un minuto.');
    const message = 'El servicio de análisis no pudo leer estas páginas.';
    if (response.status === 502 || response.status === 503 || response.status === 504) throw new DiagnosisUnavailable(message);
    throw new Error(message);
  }
  const result: DiagnosisBatchResult = await response.json();
  if (!Array.isArray(result.requirements) || typeof result.incomplete !== 'boolean') {
    throw new Error('Respuesta de análisis inválida.');
  }
  if (result.pending_pages !== undefined &&
      (!Array.isArray(result.pending_pages) || result.incomplete !== (result.pending_pages.length > 0)
        || result.pending_pages.some(page => !pages.some(source => source.page === page)))) {
    throw new Error('La respuesta no identifica correctamente las páginas pendientes.');
  }
  return result;
}

type DiagnosisAttempt = { pages: number[] } & ({ result: DiagnosisBatchResult } | { error: unknown });

export async function analyzeDiagnosisBatch(
  pages: PdfTextPage[], signal: AbortSignal, onQuotaProgress?: DiagnosisQuotaProgress,
): Promise<DiagnosisAttempt[]> {
  async function attempt(chunk: PdfTextPage[]): Promise<DiagnosisAttempt> {
    const numbers = chunk.map(page => page.page);
    signal.throwIfAborted();
    try {
      const result = await analyzeDiagnosisPages(chunk, signal, seconds => onQuotaProgress?.(seconds, numbers));
      return { pages: numbers, result };
    } catch (error) {
      signal.throwIfAborted();
      return { pages: numbers, error };
    }
  }

  const first = await attempt(pages);
  const shouldSplit = 'error' in first
    ? canRetryAnalysis(first.error)
    : first.result.incomplete && first.result.requirements.length === 0
      && (first.result.pending_pages?.length ?? pages.length) === pages.length;
  if (!shouldSplit || pages.length < 2) return [first];

  const middle = Math.ceil(pages.length / 2);
  const firstHalf = await attempt(pages.slice(0, middle));
  const secondHalf = pages.slice(middle);
  if ('error' in firstHalf && firstHalf.error instanceof DiagnosisBlocked) {
    return [firstHalf, { pages: secondHalf.map(page => page.page), error: firstHalf.error }];
  }
  return [firstHalf, await attempt(secondHalf)];
}

interface DocumentDiagnosis {
  requirements: CitedRequirement[];
  skipped: number[];
  pending: { pages: number[]; message: string | null }[];
}

export async function analyzeDiagnosisDocument(
  pages: PdfTextPage[],
  signal: AbortSignal,
  onBatch: (pages: number[]) => void,
  onQuotaProgress?: DiagnosisQuotaProgress,
): Promise<DocumentDiagnosis> {
  const { batches, skipped } = groupDiagnosisPages(pages, 4);
  const requirements = new Map<string, CitedRequirement>();
  const readable = new Map(batches.flat().map(page => [page.page, page]));
  const outstanding = new Map(Array.from(readable.keys(), page => [page, {
    retry: true,
    message: null as string | null,
  }]));

  let stopped: string | undefined;
  scan: for (const batchSize of [4, 2, 1]) {
    const remaining = Array.from(readable.values()).filter(page => outstanding.get(page.page)?.retry);
    let plan = batchSize === 4 ? batches : groupDiagnosisPages(remaining, batchSize).batches;
    if (batchSize === 1) {
      plan = remaining.map(page => {
        const neighbors = [readable.get(page.page - 1), page, readable.get(page.page + 1)]
          .filter((candidate): candidate is PdfTextPage => candidate !== undefined);
        return groupDiagnosisPages(neighbors, 3).batches
          .find(group => group.some(candidate => candidate.page === page.page)) ?? [page];
      });
    }
    for (const batch of plan) {
      signal.throwIfAborted();
      const requested = batch.filter(page => outstanding.get(page.page)?.retry);
      if (!requested.length) continue;
      onBatch(requested.map(page => page.page));
      for (const attempt of await analyzeDiagnosisBatch(batch, signal, onQuotaProgress)) {
        const pending = attempt.pages.filter(page => outstanding.get(page)?.retry);
        if ('error' in attempt) {
          const message = attempt.error instanceof Error ? attempt.error.message : 'Análisis pendiente.';
          const retry = canRetryAnalysis(attempt.error);
          for (const page of pending) outstanding.set(page, { retry, message });
          if (attempt.error instanceof DiagnosisBlocked) {
            stopped = message;
            break scan;
          }
          continue;
        }

        for (const row of attempt.result.requirements) {
          const key = JSON.stringify([row.page, row.quote || row.title]);
          if (!requirements.has(key)) requirements.set(key, row);
        }
        for (const page of pending) {
          const stillPending = attempt.result.pending_pages?.includes(page) ?? attempt.result.incomplete;
          if (stillPending) outstanding.set(page, { retry: true, message: null });
          else outstanding.delete(page);
        }
      }
    }
  }

  const grouped = new Map<string | null, number[]>();
  for (const [page, state] of outstanding) {
    const message = state.message ?? stopped ?? null;
    const group = grouped.get(message) ?? [];
    group.push(page);
    grouped.set(message, group);
  }
  return {
    requirements: Array.from(requirements.values()),
    skipped,
    pending: Array.from(grouped, ([message, pages]) => ({ pages, message })),
  };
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
