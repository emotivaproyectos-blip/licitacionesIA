import JSZip from 'jszip';
import { API_BASE_URL } from './api';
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
  const priority = (row: VaultReviewRequirement) =>
    Number(/\bexperiencia\b/.test(normalizeProcurementText(row.title)) && /\bsumatoria\b/.test(normalizeProcurementText(row.quote)));
  return candidates.sort((left, right) => priority(right) - priority(left));
}

export interface VaultCitation {
  document: VaultDocument;
  page?: number;
  quote: string;
  simulation?: boolean;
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
  return new Set(normalizeProcurementText(text).split(' ').filter(word => word.length >= 3 && !STOP_WORDS.has(word)));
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
      let score = relevantDocs.has(passage.document) ? 2 : 0;
      for (const word of wanted) {
        if (passage.words.has(word)) score += Math.log1p(passages.length / (docFrequency.get(word) ?? 1));
      }
      return { passage, score };
    }).sort((left, right) => right.score - left.score);

    const chosen = new Map<number, Passage>();
    const perDocument = new Map<number, number>();
    // Reserve room for evidence from several documents, such as a set of contracts.
    for (const { passage, score } of ranked) {
      if (!score || perDocument.has(passage.document)) continue;
      chosen.set(passage.id, passage);
      perDocument.set(passage.document, 1);
      if (chosen.size === 4) break;
    }
    for (const { passage } of ranked) {
      const count = perDocument.get(passage.document) ?? 0;
      if (count >= 3 || chosen.has(passage.id)) continue;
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

  const batches: Batch[] = [];
  for (let index = 0; index < selections.length; index += REQUIREMENTS_PER_BATCH) {
    const selected = selections.slice(index, index + REQUIREMENTS_PER_BATCH).filter(row => row.passages.length);
    if (!selected.length) continue;
    const unique = new Map(selected.flatMap(row => row.passages.map(passage => [passage.id, passage] as const)));
    batches.push({ requirements: selected.map(row => row.requirement), passages: [...unique.values()] });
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
      matches.push({ document, page: passage.page, quote, simulation: row.simulation === true });
    }
    if (matches.length === row.evidence.length) results.set(row.requirement_id, matches);
  }
  return results;
}

class VaultBatchUnavailable extends Error {}

export async function reviewVaultRequirements(
  requirements: VaultReviewRequirement[], documents: ReadDocument[], company: { nit: string; name: string }, signal: AbortSignal,
  onBatch: (matches: Map<number, VaultCitation[]>, processed: number) => void,
  context: { closingDate?: string; budgetCop?: number } = {},
) {
  if (!requirements.length || !documents.length) return;
  const batches = buildVaultReviewBatches(requirements, documents, company);
  const { apiAuthorization } = await import('./supabase');
  const headers = { 'Content-Type': 'application/json', ...await apiAuthorization() };
  const closingDay = context.closingDate?.match(/^\d{4}-\d{2}-\d{2}(?=T|\s|$)/)?.[0];
  const budget = Number.isSafeInteger(context.budgetCop) && context.budgetCop! > 0 ? context.budgetCop : undefined;
  let processed = 0;

  async function reviewBatch(batch: Batch) {
    signal.throwIfAborted();
    const body = JSON.stringify({ company_nit: company.nit, company_name: company.name, closing_date: closingDay, budget_cop: budget,
      requirements: batch.requirements, passages: batch.passages.map(({ id, document, text, simulation }) => ({ id, document, text, simulation })) });
    const request = () => fetch(`${API_BASE_URL}/api/v1/secop/tender-diagnosis/vault`, {
      method: 'POST', headers, body, signal: AbortSignal.any([signal, AbortSignal.timeout(48_000)]),
    }).catch(() => {
      signal.throwIfAborted();
      return undefined;
    });
    let response = await request();
    if (!response || [502, 503, 504].includes(response.status)) {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      signal.throwIfAborted();
      response = await request();
    }
    if (!response) throw new Error('No pudimos conectar con el servicio de verificación de la bóveda.');
    if (response.status === 401 || response.status === 403) throw new Error('Inicia sesión nuevamente para verificar la bóveda.');
    if (response.status === 429) throw new Error('Se alcanzó el límite de verificación. Intenta en un minuto.');
    if (!response.ok) throw new VaultBatchUnavailable('Parte de la revisión de la bóveda con Gemini quedó pendiente.');
    const matches = verifiedVaultCitations(await response.json(), batch, documents);
    signal.throwIfAborted();
    processed += batch.requirements.length;
    onBatch(matches, processed);
  }

  let partialFailure: unknown;
  for (let index = 0; index < batches.length; index += 2) {
    const settled = await Promise.allSettled(batches.slice(index, index + 2).map(reviewBatch));
    const failed = settled.find(result => result.status === 'rejected');
    signal.throwIfAborted();
    if (failed) {
      if (!(failed.reason instanceof VaultBatchUnavailable)) throw failed.reason;
      partialFailure ??= failed.reason;
    }
  }
  if (partialFailure) throw partialFailure;
}
