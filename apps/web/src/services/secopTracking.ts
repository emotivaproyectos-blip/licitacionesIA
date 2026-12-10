import { literal, querySecop } from './tenderHistory.ts';
import type { ApplicationRecord, EntityResponseInfo, SubmissionStatus } from './submissionsService';

export type SecopNoticeType = 'INFORME' | 'SUBSANACION' | 'ADJUDICACION';

export interface SecopNotice {
  type: SecopNoticeType;
  title: string;
  date?: string;
  deadline?: string;
  url?: string;
  answered?: boolean;
}

export interface SecopTracking {
  processState?: string;
  processPhase?: string;
  publicCheckedAt?: string;
  portalCheckedAt?: string;
  portalPublicCheckedAt?: string;
  privateCheckedAt?: string;
  processUrl?: string;
  processAwarded?: boolean;
  companyAwarded?: boolean;
  awardDate?: string;
  awardId?: string;
  outcome?: 'ADJUDICADA' | 'NO_ADJUDICADA' | 'DESIERTA';
  outcomeSource?: 'public' | 'portal';
  notices: SecopNotice[];
}

export interface SecopPortalTracking {
  notices: SecopNotice[];
  checkedAt: string;
  privateCheckedAt?: string;
  publicCheckedAt?: string;
  processUrl?: string;
  outcome?: 'ADJUDICADA' | 'NO_ADJUDICADA';
}

export interface PublicProcessRow {
  id_del_proceso: string;
  id_del_portafolio?: string;
  referencia_del_proceso?: string;
  entidad?: string;
  nit_entidad?: string;
  estado_del_procedimiento?: string;
  fase?: string;
  fecha_de_ultima_publicaci?: string;
  adjudicado?: string;
  id_adjudicacion?: string;
  nit_del_proveedor_adjudicado?: string;
  fecha_adjudicacion?: string;
  urlproceso?: { url?: string } | string;
}

export function safeSecopTrackingUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.origin === 'https://community.secop.gov.co' && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

const normalize = (value?: string) => (value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
const technicalId = /^CO1\.(?:REQ|BDOS)\.\d+$/;
const digits = (value?: string) => String(value ?? '').replace(/^(?:nit|cc)\s*[:.-]?\s*/i, '').replace(/[.\s-]/g, '');

function nitMatches(left?: string, right?: string): boolean {
  const a = digits(left);
  const b = digits(right);
  if (!/^\d{5,18}$/.test(a) || !/^\d{5,18}$/.test(b)) return false;
  const withoutCheckDigit = (value?: string) => String(value ?? '').replace(/[.\s]/g, '').match(/^(\d{9})-\d$/)?.[1];
  return a === b || a === withoutCheckDigit(right) || b === withoutCheckDigit(left);
}

const recordIds = (record: ApplicationRecord) => [...new Set([record.secopId, record.tenderId]
  .map(value => value?.trim().toUpperCase()).filter((value): value is string => !!value && technicalId.test(value)))];

function sameBuyer(record: ApplicationRecord, row: PublicProcessRow): boolean {
  if (record.entityNit && row.nit_entidad) return nitMatches(record.entityNit, row.nit_entidad);
  return !!normalize(record.entityName) && normalize(record.entityName) === normalize(row.entidad);
}

function publicDate(value?: string): string | undefined {
  const date = value?.slice(0, 10);
  return date && /^(?:19(?!00)|20)\d{2}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

const noticeId = (value?: string) => new URL(safeSecopTrackingUrl(value) ?? 'https://community.secop.gov.co')
  .searchParams.get('noticeUID')?.toUpperCase();
const rowUrl = (row: PublicProcessRow) => typeof row.urlproceso === 'string' ? row.urlproceso : row.urlproceso?.url;

export function summarizePublicProcess(record: ApplicationRecord, rows: PublicProcessRow[], providerNit: string, checkedAt: string): Partial<SecopTracking> | undefined {
  const ids = recordIds(record);
  const notice = noticeId(record.tracking?.processUrl ?? record.processUrl);
  const portfolio = (row: PublicProcessRow) => row.id_del_portafolio || row.id_del_proceso;
  const exact = new Set(rows.filter(row => ids.includes(row.id_del_proceso) || ids.includes(row.id_del_portafolio ?? '')
    || (notice && noticeId(rowUrl(row)) === notice)).map(portfolio));
  const found = exact.size ? rows.filter(row => exact.has(portfolio(row))) : rows.filter(row => normalize(record.processNumber) === normalize(row.referencia_del_proceso)
    && sameBuyer(record, row));
  if (new Set(found.map(portfolio)).size !== 1) return undefined;
  const current = [...found].sort((a, b) => (b.fecha_de_ultima_publicaci ?? '').localeCompare(a.fecha_de_ultima_publicaci ?? ''))[0];
  const normalizeState = normalize(current.estado_del_procedimiento);
  const desert = /^(?:(?:proceso|declarado|declaratoria de) )?desierto$/.test(normalizeState);
  const awards = desert ? [] : found.filter(row => normalize(row.adjudicado) === 'si');
  const awardedToCompany = awards.find(row => nitMatches(providerNit, row.nit_del_proveedor_adjudicado));
  const award = awardedToCompany ?? awards[0];
  return {
    processState: current.estado_del_procedimiento,
    processPhase: current.fase,
    publicCheckedAt: checkedAt,
    processUrl: safeSecopTrackingUrl(rowUrl(current)),
    processAwarded: awards.length > 0 || normalizeState === 'adjudicado',
    companyAwarded: Boolean(awardedToCompany),
    awardDate: publicDate(award?.fecha_adjudicacion),
    awardId: award?.id_adjudicacion || undefined,
    outcome: desert ? 'DESIERTA' : awardedToCompany ? 'ADJUDICADA' : undefined,
    outcomeSource: 'public',
  };
}

export async function fetchPublicApplicationTracking(records: ApplicationRecord[]): Promise<PublicProcessRow[]> {
  const ids = [...new Set(records.flatMap(recordIds))];
  const refs = [...new Set(records.map(record => record.processNumber.trim()).filter(Boolean))];
  const filters = [
    ids.length ? 'id_del_proceso in (' + ids.map(literal).join(',') + ') OR id_del_portafolio in (' + ids.map(literal).join(',') + ')' : '',
    refs.length ? 'referencia_del_proceso in (' + refs.map(literal).join(',') + ')' : '',
  ].filter(Boolean);
  if (!filters.length) return [];
  const limit = 2000;
  const rows = await querySecop<PublicProcessRow>('p6dx-8zbt', {
    $select: 'id_del_proceso,id_del_portafolio,referencia_del_proceso,entidad,nit_entidad,estado_del_procedimiento,fase,fecha_de_ultima_publicaci,adjudicado,id_adjudicacion,nit_del_proveedor_adjudicado,fecha_adjudicacion,urlproceso',
    $where: filters.join(' OR '), $limit: String(limit),
  });
  if (rows.length === limit) throw new Error('La consulta de SECOP II devolvió una lista incompleta.');
  return rows;
}

export function mergeSecopNotices(existing: SecopNotice[], scanned: SecopNotice[]): SecopNotice[] {
  const notices = [...existing];
  for (const item of scanned) {
    const url = safeSecopTrackingUrl(item.url);
    const matches = notices.flatMap((notice, index) => notice.type === item.type
      && normalize(notice.title) === normalize(item.title) && (!notice.date || !item.date || notice.date === item.date) ? [index] : []);
    if (matches.length === 1) {
      const index = matches[0];
      const previous = notices[index];
      notices[index] = { ...previous, ...item, url: url ?? previous.url, date: item.date ?? previous.date,
        deadline: item.deadline ?? previous.deadline, answered: previous.answered || item.answered };
    } else if (!matches.length || item.date) {
      notices.push({ ...item, url });
    }
  }
  return notices.slice(-150);
}

function currentResponse(tracking: SecopTracking): { status: SubmissionStatus; entityResponse: EntityResponseInfo } {
  const base = (responseType: EntityResponseInfo['responseType'], title: string, summary: string, responseDate?: string, officialDocUrl?: string): EntityResponseInfo => ({
    hasResponse: true, responseType, title, summary, responseDate: responseDate || 'Fecha no disponible', officialDocUrl: officialDocUrl ?? tracking.processUrl,
  });
  if (tracking.outcome) {
    const title = tracking.outcome === 'DESIERTA' ? 'Proceso declarado desierto'
      : tracking.outcome === 'ADJUDICADA' ? 'Adjudicación a tu empresa' : 'Oferta no adjudicada';
    const summary = tracking.outcome === 'DESIERTA' ? 'El estado oficial del proceso indica que fue declarado desierto.'
      : tracking.outcomeSource === 'portal' ? 'SECOP II muestra este resultado para el radicado de tu oferta.'
        : 'Datos Abiertos identifica el NIT de tu empresa como proveedor adjudicado del proceso.';
    return { status: tracking.outcome, entityResponse: base('RESOLUCION_ADJUDICACION', title, summary, tracking.awardDate) };
  }
  const request = [...tracking.notices].reverse().find(notice => notice.type === 'SUBSANACION' && !notice.answered);
  if (request) return {
    status: 'SUBSANACION_REQUERIDA',
    entityResponse: {
      ...base('REQUERIMIENTO_SUBSANACION', request.title, 'SECOP II muestra esta solicitud en el buzón del proveedor.', request.date, request.url),
      actionRequired: 'Abre el mensaje en SECOP II para revisar lo solicitado y responder.',
      actionDeadline: request.deadline,
    },
  };
  if (tracking.processAwarded) {
    return {
      status: 'EN_EVALUACION',
      entityResponse: base('RESOLUCION_ADJUDICACION', 'Adjudicación publicada en el proceso',
        'SECOP II registra una adjudicación. El resultado de tu oferta está por verificar.', tracking.awardDate),
    };
  }
  const answered = [...tracking.notices].reverse().find(notice => notice.type === 'SUBSANACION' && notice.answered);
  const bulletin = [...tracking.notices].reverse().find(notice => notice.type !== 'SUBSANACION');
  if (bulletin) {
    return {
      status: bulletin.type === 'INFORME' ? 'INFORME_PRELIMINAR' : 'EN_EVALUACION',
      entityResponse: base(bulletin.type === 'INFORME' ? 'INFORME_PRELIMINAR' : 'RESOLUCION_ADJUDICACION',
        bulletin.title, 'Publicación consultada en el expediente de SECOP II.', bulletin.date, bulletin.url),
    };
  }
  if (answered) return {
    status: 'EN_EVALUACION',
    entityResponse: base('REQUERIMIENTO_SUBSANACION', answered.title,
      'SECOP II muestra esta solicitud como respondida.', answered.date, answered.url),
  };
  return { status: 'EN_EVALUACION', entityResponse: {
    hasResponse: false, responseType: 'EN_REVISION', title: 'Seguimiento de la oferta',
    summary: 'Consulta el expediente y el buzón del proveedor para ver las publicaciones de SECOP II.', responseDate: '',
  } };
}

export function applyApplicationTracking(record: ApplicationRecord, update: Partial<SecopTracking>, checkedAt: string): ApplicationRecord {
  const previous = record.tracking ?? { notices: [] };
  const tracking: SecopTracking = {
    ...previous,
    ...update,
    processUrl: update.processUrl ?? previous.processUrl,
    notices: mergeSecopNotices(previous.notices, update.notices ?? []),
  };
  if (previous.outcomeSource === 'portal' && update.outcomeSource === 'public' && update.outcome !== 'DESIERTA') {
    tracking.outcome = previous.outcome;
    tracking.outcomeSource = 'portal';
  }
  const response = currentResponse(tracking);
  const timeline = record.timeline?.slice(0, 1) ?? [];
  for (const notice of tracking.notices) {
    timeline.push({ title: notice.title, date: notice.date || 'Fecha no disponible',
      description: notice.deadline ? 'Plazo informado en SECOP II ' + notice.deadline : 'Publicación de SECOP II', status: 'completed' });
  }
  if (tracking.outcome || tracking.processAwarded) {
    timeline.push({ title: tracking.outcome ? response.entityResponse.title : 'Adjudicación publicada',
      date: tracking.awardDate || 'Fecha no disponible', description: tracking.processState || 'Resultado consultado en SECOP II', status: 'completed' });
  }
  return { ...record, ...response, tracking, timeline,
    lastSyncedAt: checkedAt > (record.tracking ? record.lastSyncedAt : '') ? checkedAt : record.lastSyncedAt };
}
