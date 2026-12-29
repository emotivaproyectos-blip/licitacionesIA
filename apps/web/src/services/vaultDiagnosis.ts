import JSZip from 'jszip';
import { API_BASE_URL } from './api';
import { requestWithDiagnosisQuota } from './diagnosisQuota';
import type { VaultDocument } from './companyVaultService';
import type { PdfTextPage } from './pdfPageText';
import { normalizeProcurementText } from './procurementModalities';
import { relatedVaultSupports, type CitedRequirement, type CompanyEvidence } from './tenderDiagnosis';
import { readVaultFile } from './vaultFiles';

const MAX_PASSAGE = 1_600;
const PASSAGE_OVERLAP = 250;
const REQUIREMENTS_PER_BATCH = 8;
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STOP_WORDS = new Set('este esta estos estas ese esa para como debe debera deberan proponente proponentes oferente oferta cuando documento documentos requisito condiciones empresa exigido acreditar pueda mediante cada entre sobre parte cual cuales los las una uno del con por sin que sus ser han son tiene tienen tener sera sean todo todos toda todas respectivo segun presentacion presentar aportar adjuntar correspondiente'.split(' '));

export interface VaultReviewRequirement {
  id: number;
  title: string;
  quote: string;
}

export function requiresRupReview(row: CitedRequirement, rupExempt: boolean) {
  return rupExempt && /\b(?:rup|registro unico de proponentes)\b/.test(normalizeProcurementText(row.title));
}

export function vaultReviewCandidates(requirements: CitedRequirement[], rupExempt: boolean): VaultReviewRequirement[] {
  const candidates = requirements.flatMap((row, id) => {
    const { quote, page, numeral, title, verification_note } = row;
    if (!quote || !page || !numeral || verification_note || quote.length < 12 || quote.length > 2400
        || title.length > 180 || requiresRupReview(row, rupExempt)) return [];
    return [{ id, title, quote }];
  });
  // Evaluate clauses for the bidder's qualifying contracts before ancillary clauses.
  return candidates.sort((left, right) => Number(isCumulativeExperience(right)) - Number(isCumulativeExperience(left)));
}

function isCumulativeExperience(row: VaultReviewRequirement) {
  return /\bexperiencia\b/.test(normalizeProcurementText(row.title)) && /\bsumatoria\b/i.test(row.quote)
    && /presupuesto oficial/i.test(row.quote);
}

export const pendingVaultMessages = {
  missing_document: 'Falta el documento que pide el pliego.',
  insufficient_evidence: 'Los soportes revisados no acreditan toda la condición.',
  external_verification: 'Hace falta una comprobación fuera de la bóveda.',
  incomplete_clause: 'Falta confirmar el texto completo de la cláusula.',
  not_documentary: 'La cláusula requiere una gestión o condición que no se acredita con un archivo de la bóveda.',
  no_candidate: 'No se encontraron pasajes de la bóveda relacionados con el requisito.',
  unconfirmed: 'La revisión no confirmó evidencia suficiente ni identificó un faltante concreto.',
  rate_limited: 'La revisión de este requisito quedó pendiente por el límite de Gemini.',
  unavailable: 'La revisión de este requisito quedó pendiente porque Gemini no respondió.',
} as const;

export interface VaultPending {
  reason: keyof typeof pendingVaultMessages;
  excerpt?: string;
}

interface VaultHolder {
  name: string;
  nit: string;
}

export interface VaultCitation {
  document: VaultDocument;
  page?: number;
  quote: string;
  simulation?: boolean;
  holder?: VaultHolder;
}

const vaultHolderPattern = /(?:Razón social(?: de prueba)?|Contratista de prueba)\s*:?\s+(.{1,160}?)\s+NIT(?: del perfil de prueba)?\s*:?\s+([\d.]{6,18}(?:-\d)?)(?=\s|$)/i;

function readVaultHolder(text: string): VaultHolder | undefined {
  const fields = vaultHolderPattern.exec(text);
  if (fields) return { name: fields[1].trim(), nit: fields[2] };
}

const evidenceLabels = [
  [/\bRazón social de prueba\b/gi, 'Razón social'],
  [/\bNIT del perfil de prueba\b/gi, 'NIT'],
  [/\bContratista de prueba\b/gi, 'Razón social'],
  [/\bCaso de prueba (?=[\w-]+-\d)/gi, 'Proceso '],
  [/\bIdentificación del contrato simulado\b/gi, 'Identificación del contrato'],
  [/\bContratante simulado\b/gi, 'Contratante'],
  [/\bFecha de (inicio|terminación) simulada\b/gi, 'Fecha de $1'],
  [/\bEstado simulado\b/gi, 'Estado'],
  [/\bEjecución simulada\b/gi, 'Ejecución'],
  [/\bObjeto contractual simulado\b/gi, 'Objeto contractual'],
  [/\bTipo de contribuyente simulado\b/gi, 'Tipo de contribuyente'],
  [/\bForma jurídica simulada\b/gi, 'Forma jurídica'],
  [/\b(Municipio|Domicilio) de prueba\b/gi, '$1'],
  [/\bActividad económica de ejemplo\b/gi, 'Actividad económica'],
] as const;

export function groupVaultEvidence(citations: VaultCitation[]) {
  const sources = new Map<string, {
    key: string; document: VaultDocument; page?: number; holder?: VaultHolder; excerpts: Set<string>;
  }>();
  for (const citation of citations) {
    const { document, page, holder, quote, simulation } = citation;
    const key = JSON.stringify([document.id, page]);
    const source = sources.get(key) ?? { key, document, page, holder, excerpts: new Set<string>() };
    source.holder ??= holder;
    const excerpt = simulation
      ? evidenceLabels.reduce((text, [label, display]) => text.replace(label, display), quote.replace(vaultHolderPattern, '')).trim()
      : quote;
    if (excerpt) source.excerpts.add(excerpt);
    sources.set(key, source);
  }
  return [...sources.values()];
}

interface ReadDocument extends CompanyEvidence {
  pdf: boolean;
  simulation?: boolean;
}

interface Passage {
  id: number;
  document: number;
  page?: number;
  text: string;
  words: Set<string>;
  identifiesCompany: boolean;
  simulation: boolean;
}

interface ModelRequirement extends VaultReviewRequirement {
  passages: number[];
}

interface Batch {
  requirements: ModelRequirement[];
  passages: Passage[];
}

export async function readVaultSupport(document: VaultDocument, companyNit: string, accountId?: string) {
  const file = await readVaultFile(document, companyNit, accountId);
  const header = new TextDecoder().decode(await file.slice(0, 1024).arrayBuffer());
  return file.slice(0, file.size, header.includes('%PDF-') ? 'application/pdf' : 'application/octet-stream');
}

async function readWordText(file: Blob, signal: AbortSignal): Promise<string> {
  const maxXmlBytes = 2 * 1024 * 1024;
  const archive = await JSZip.loadAsync(await file.arrayBuffer());
  signal.throwIfAborted();
  const document = archive.file('word/document.xml');
  if (!document) return '';
  // JSZip exposes this streaming API at runtime, but omits it from JSZipObject's declarations.
  const xmlEntry = document as typeof document & { internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array> };
  const xml = await new Promise<string>((resolve, reject) => {
    const decoder = new TextDecoder();
    const stream = xmlEntry.internalStream('uint8array');
    let xmlText = '';
    let bytes = 0;
    stream.on('data', chunk => {
      bytes += chunk.byteLength;
      if (bytes > maxXmlBytes || signal.aborted) {
        stream.pause();
        reject(new Error('El documento supera el límite de lectura o se canceló la revisión.'));
        return;
      }
      xmlText += decoder.decode(chunk, { stream: true });
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(xmlText + decoder.decode()));
    stream.resume();
  });
  signal.throwIfAborted();
  if (/<!DOCTYPE/i.test(xml)) return '';
  const parsed = new DOMParser().parseFromString(xml, 'application/xml');
  return Array.from(parsed.getElementsByTagNameNS(WORD_NS, 'p'), paragraph => (
    Array.from(paragraph.getElementsByTagNameNS(WORD_NS, 't'), node => node.textContent ?? '').join('')
  )).join('\n').trim();
}

export async function readVaultForDiagnosis(documents: VaultDocument[], companyNit: string, accountId: string, signal: AbortSignal) {
  const { readPdfPages, MAX_PDF_BYTES } = await import('./pdfPageText');
  const readable: ReadDocument[] = [];
  let unreadable = 0;
  for (const document of documents) {
    signal.throwIfAborted();
    let pages: PdfTextPage[] = [];
    let pdf = false;
    try {
      const file = await readVaultSupport(document, companyNit, accountId);
      signal.throwIfAborted();
      pdf = file.type === 'application/pdf';
      if (pdf) pages = await readPdfPages(file, signal);
      else if (/\.docx$/i.test(document.filename) && file.size <= MAX_PDF_BYTES) {
        pages = [{ page: 1, text: await readWordText(file, signal) }];
      }
    } catch {
      signal.throwIfAborted();
    }
    if (pages.some(page => page.text.trim())) {
      const simulation = /^(?:soportes?-)?prueba-/i.test(document.filename) || pages.some(page => {
        const text = normalizeProcurementText(page.text);
        return text.includes('uso interno de pruebas') || (text.includes('documento de prueba') && text.includes('sin validez'));
      });
      readable.push({ document, pages, pdf, simulation });
    }
    else unreadable++;
  }
  return { readable, unreadable };
}

function tokens(text: string): Set<string> {
  const words = normalizeProcurementText(text).split(' ').filter(word => word.length >= 3 && !STOP_WORDS.has(word));
  return new Set(words.map(word => word.replace(/([aeiou])s$/, '$1')));
}

function passagesOf(documents: ReadDocument[], companyNit: string, companyName: string): Passage[] {
  const passages: Passage[] = [];
  const nit = companyNit.split('-')[0].replace(/\D/g, '');
  const nitPattern = nit.length >= 6 && nit.length <= 12 ? new RegExp(`(?<!\\d)${nit.split('').join('[. ]*')}(?!\\d)`) : null;
  const name = normalizeProcurementText(companyName);
  const ordered = documents.map((doc, index) => ({ ...doc, index })).sort((a, b) => a.pages.length - b.pages.length);
  const simulatedPages = new Set<string>();
  ordered.forEach(({ pages, pdf, simulation = false, index: document }) => {
    for (const { page, text } of pages) {
      const content = text.normalize('NFC').replace(/\s+/g, ' ').trim();
      if (simulation && simulatedPages.has(content)) continue;
      if (simulation) simulatedPages.add(content);
      for (let start = 0; start < content.length;) {
        const limit = Math.min(start + MAX_PASSAGE, content.length);
        const wordBoundary = content.lastIndexOf(' ', limit);
        const end = limit < content.length && wordBoundary > start + MAX_PASSAGE - 200 ? wordBoundary : limit;
        const excerpt = content.slice(start, end).trim();
        const normalized = normalizeProcurementText(excerpt);
        passages.push({ id: passages.length, document, page: pdf ? page : undefined, simulation, text: excerpt, words: tokens(excerpt),
          identifiesCompany: Boolean(nitPattern?.test(excerpt) || (name.length >= 6 && ` ${normalized} `.includes(` ${name} `))) });
        if (end === content.length) break;
        start = Math.max(start + 1, end - PASSAGE_OVERLAP);
      }
    }
  });
  return passages;
}

export function buildVaultReviewBatches(requirements: VaultReviewRequirement[], documents: ReadDocument[], company: { nit: string; name: string }): Batch[] {
  const passages = passagesOf(documents, company.nit, company.name);
  const docIndex = new Map(documents.map(({ document }, index) => [document.id, index]));
  const companyIdentity = new Map<number, Passage>();
  const docFrequency = new Map<string, number>();
  for (const passage of passages) {
    if (passage.identifiesCompany && !companyIdentity.has(passage.document)) companyIdentity.set(passage.document, passage);
    for (const word of passage.words) docFrequency.set(word, (docFrequency.get(word) ?? 0) + 1);
  }
  const vaultDocs = documents.map(({ document }) => document);
  const selections = requirements.map(requirement => {
    const { title, quote } = requirement;
    const wanted = tokens(`${title} ${quote}`);
    const relevantDocs = new Set(relatedVaultSupports(`${title} ${quote}`, vaultDocs).map(doc => docIndex.get(doc.id)));
    const ranked = passages.map(passage => {
      const recognized = relevantDocs.has(passage.document);
      let hits = 0;
      let score = recognized ? 5 : 0;
      for (const word of wanted) {
        if (passage.words.has(word)) {
          hits++;
          score += Math.log1p(passages.length / (docFrequency.get(word) ?? 1));
        }
      }
      return { passage, score, relevant: recognized || hits >= 2 };
    }).filter(candidate => candidate.relevant).sort((left, right) => right.score - left.score);

    const chosen = new Map<number, Passage>();
    const perDocument = new Map<number, number>();
    // Reserve room for evidence from several documents, such as a set of contracts.
    for (const { passage } of ranked) {
      if (perDocument.has(passage.document)) continue;
      chosen.set(passage.id, passage);
      perDocument.set(passage.document, 1);
      if (chosen.size === 4) break;
    }
    for (const { passage } of ranked) {
      const count = perDocument.get(passage.document) ?? 0;
      if (!count || count >= 3 || chosen.has(passage.id)) continue;
      chosen.set(passage.id, passage);
      perDocument.set(passage.document, count + 1);
      if (chosen.size === 6) break;
    }
    for (const document of perDocument.keys()) {
      const identity = companyIdentity.get(document);
      if (identity) chosen.set(identity.id, identity);
      if (chosen.size === 10) break;
    }
    return { requirement: { ...requirement, passages: [...chosen.keys()] }, passages: [...chosen.values()] };
  });

  const prioritized = selections.filter(row => isCumulativeExperience(row.requirement));
  const ordinary = selections.filter(row => !isCumulativeExperience(row.requirement));
  const batches: Batch[] = [];
  for (const group of [prioritized, ordinary]) {
    const available = group.filter(row => row.passages.length);
    for (let index = 0; index < available.length; index += REQUIREMENTS_PER_BATCH) {
      const selected = available.slice(index, index + REQUIREMENTS_PER_BATCH);
      const unique = new Map(selected.flatMap(row => row.passages.map(passage => [passage.id, passage] as const)));
      batches.push({ requirements: selected.map(row => row.requirement), passages: [...unique.values()] });
    }
  }
  return batches;
}

export function verifiedVaultCitations(raw: unknown, batch: Batch, documents: ReadDocument[]): Map<number, VaultCitation[]> {
  if (!raw || typeof raw !== 'object' || !('matches' in raw) || !Array.isArray(raw.matches)) {
    throw new Error('El servicio devolvió una revisión de bóveda inválida.');
  }
  const requirements = new Map(batch.requirements.map(row => [row.id, new Set(row.passages)]));
  const passages = new Map(batch.passages.map(passage => [passage.id, passage]));
  const results = new Map<number, VaultCitation[]>();
  const seen = new Set<number>();
  for (const row of raw.matches) {
    if (!row || !requirements.has(row.requirement_id)) continue;
    if (seen.has(row.requirement_id)) {
      results.delete(row.requirement_id);
      continue;
    }
    seen.add(row.requirement_id);
    if (!Array.isArray(row.evidence) || !row.evidence.length || row.evidence.length > 8) continue;
    const expected = requirements.get(row.requirement_id);
    const matches: VaultCitation[] = [];
    for (const reference of row.evidence) {
      const passage = passages.get(reference?.passage_id);
      if (!passage || !expected?.has(passage.id) || typeof reference.quote !== 'string') break;
      const quote = reference.quote.normalize('NFC').replace(/\s+/g, ' ').trim();
      const document = documents[passage.document]?.document;
      if (!document || quote.length < 12 || !passage.text.includes(quote)) break;
      if (passage.simulation && row.simulation !== true) break;
      matches.push({
        document, page: passage.page, quote, simulation: row.simulation === true, holder: readVaultHolder(passage.text),
      });
    }
    if (matches.length === row.evidence.length) results.set(row.requirement_id, matches);
  }
  return results;
}

function pendingVaultReview(raw: unknown, batch: Batch, matches: Map<number, VaultCitation[]>): Map<number, VaultPending> {
  const output = raw as { pending?: unknown; provider_status?: unknown };
  const results = new Map<number, VaultPending>();
  const entries = Array.isArray(output.pending) ? output.pending : [];
  const allowedReasons = new Set(['missing_document', 'insufficient_evidence', 'external_verification', 'incomplete_clause', 'not_documentary']);
  const defaultReason = output.provider_status === 'rate_limited' || output.provider_status === 'unavailable'
    ? output.provider_status : 'unconfirmed';
  for (const requirement of batch.requirements) {
    if (matches.has(requirement.id)) continue;
    const candidates = entries.filter(row => row?.requirement_id === requirement.id);
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    if (!candidate || !allowedReasons.has(candidate.reason)) {
      results.set(requirement.id, { reason: defaultReason });
      continue;
    }
    const quote = requirement.quote.normalize('NFC').replace(/\s+/g, ' ').trim();
    const excerpt = typeof candidate.clause_excerpt === 'string'
      ? candidate.clause_excerpt.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
    results.set(requirement.id, { reason: candidate.reason, excerpt: excerpt && excerpt !== quote && quote.includes(excerpt) ? excerpt : undefined });
  }
  return results;
}

export async function reviewVaultRequirements(
  requirements: VaultReviewRequirement[], documents: ReadDocument[], company: { nit: string; name: string }, signal: AbortSignal,
  onBatch: (matches: Map<number, VaultCitation[]>, processed: number, pending: Map<number, VaultPending>) => void,
  context: { closingDate?: string; budgetCop?: number } = {},
  onQuotaProgress?: (seconds: number) => void,
) {
  if (!requirements.length || !documents.length) return;
  const batches = buildVaultReviewBatches(requirements, documents, company);
  const submitted = new Set(batches.flatMap(batch => batch.requirements.map(row => row.id)));
  const withoutCandidates = new Map<number, VaultPending>(requirements.filter(row => !submitted.has(row.id))
    .map(row => [row.id, { reason: 'no_candidate' }]));
  let processed = withoutCandidates.size;
  if (withoutCandidates.size) onBatch(new Map(), processed, withoutCandidates);
  if (!batches.length) return;
  const { apiAuthorization } = await import('./supabase');
  const headers = { 'Content-Type': 'application/json', ...await apiAuthorization() };
  const closingDay = context.closingDate?.match(/^\d{4}-\d{2}-\d{2}(?=T|\s|$)/)?.[0];
  const budget = context.budgetCop && Number.isSafeInteger(context.budgetCop) && context.budgetCop > 0 ? context.budgetCop : undefined;

  for (const [index, batch] of batches.entries()) {
    signal.throwIfAborted();
    const body = JSON.stringify({ company_nit: company.nit, company_name: company.name, closing_date: closingDay, budget_cop: budget,
      requirements: batch.requirements, passages: batch.passages.map(({ id, document, text, simulation }) => ({ id, document, text, simulation })) });
    const request = () => fetch(API_BASE_URL + '/api/v1/secop/tender-diagnosis/vault', {
      method: 'POST', headers, body, signal: AbortSignal.any([signal, AbortSignal.timeout(48_000)]),
    }).catch(() => undefined);
    const response = await requestWithDiagnosisQuota(request, signal, onQuotaProgress);
    signal.throwIfAborted();
    if (response?.status === 401 || response?.status === 403) throw new Error('Inicia sesión nuevamente para verificar la bóveda.');
    if (response && !response.ok && response.status !== 429 && response.status < 500) {
      throw new Error('La revisión de la bóveda recibió una solicitud inválida.');
    }
    const raw = response?.ok ? await response.json() : { matches: [], provider_status: response?.status === 429 ? 'rate_limited' : 'unavailable' };
    const matches = verifiedVaultCitations(raw, batch, documents);
    const pending = pendingVaultReview(raw, batch, matches);
    signal.throwIfAborted();
    processed += batch.requirements.length;
    if (raw.provider_status === 'rate_limited' || raw.provider_status === 'unavailable') {
      const remaining = batches.slice(index + 1).flatMap(next => next.requirements);
      for (const row of remaining) pending.set(row.id, { reason: raw.provider_status });
      onBatch(matches, processed, pending);
      if (pending.size) {
        throw new Error(raw.provider_status === 'rate_limited'
          ? 'Gemini alcanzó su límite de revisión. Los resultados verificados siguen disponibles.'
          : 'Gemini no respondió. Los resultados verificados siguen disponibles.');
      }
      return;
    }
    onBatch(matches, processed, pending);
  }
}
