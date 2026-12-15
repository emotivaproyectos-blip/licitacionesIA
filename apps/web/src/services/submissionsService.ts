/**
 * Servicio de Gestión y Seguimiento en Tiempo Real de Postulaciones (SECOP I & II)
 * Persiste las postulaciones en localStorage y permite sincronizar su estado con la API de Datos Abiertos.
 */

import { resolveSecopUrl } from './api';
import { applyApplicationTracking, fetchPublicApplicationTracking, safeSecopTrackingUrl, summarizePublicProcess,
  type SecopPortalTracking, type SecopTracking } from './secopTracking';

export type SubmissionStatus = 
  | 'EN_EVALUACION'
  | 'INFORME_PRELIMINAR'
  | 'SUBSANACION_REQUERIDA'
  | 'ADJUDICADA'
  | 'NO_ADJUDICADA'
  | 'DESIERTA';

export type ResponseType = 
  | 'INFORME_PRELIMINAR'
  | 'REQUERIMIENTO_SUBSANACION'
  | 'RESOLUCION_ADJUDICACION'
  | 'OBSERVACIONES_RESPUESTAS'
  | 'EN_REVISION';

export interface EntityResponseInfo {
  hasResponse: boolean;
  responseType: ResponseType;
  title: string;
  summary: string;
  responseDate: string;
  scoreAwarded?: string;
  eligibilityRank?: string;
  resolutionCode?: string;
  actionRequired?: string;
  actionDeadline?: string;
  isWinner?: boolean;
  officialDocUrl?: string;
}

export interface ApplicationTimelineEvent {
  title: string;
  date: string;
  description: string;
  status: 'completed' | 'current' | 'pending';
}

export interface ApplicationRecord {
  id: string;
  tenderId: string;
  secopId?: string;
  processNumber: string;
  entityName: string;
  entityNit?: string;
  title: string;
  sourcePlatform: 'SECOP_I' | 'SECOP_II';
  budgetCop: number;
  proposedValue: number;
  radicadoCode: string;
  submittedAt: string;
  receiptUrl?: string;
  closingDate: string;
  department: string;
  processUrl?: string;
  contractType?: string;
  status: SubmissionStatus;
  entityResponse: EntityResponseInfo;
  timeline: ApplicationTimelineEvent[];
  lastSyncedAt: string;
  tracking?: SecopTracking;
}

function getStorageKey(companyNit: string | undefined, accountId: string | undefined): string | null {
  if (!accountId) return null;
  return `licitia_applications_history_v2:${accountId}:${companyNit?.replace(/[^a-z0-9]/gi, '').toUpperCase() ?? ''}`;
}

/**
 * Usa el historial sincronizado y conserva la copia local mientras se importa.
 */
export function getApplicationsHistory(companyNit: string | undefined, accountId: string | undefined): ApplicationRecord[] {
  const key = getStorageKey(companyNit, accountId);
  return key ? syncedApplications.get(key) ?? readLocalApplications(companyNit, accountId) : [];
}

const syncedApplications = new Map<string, ApplicationRecord[]>();

export function setSyncedApplications(companyNit: string, accountId: string, records: ApplicationRecord[]): void {
  const key = getStorageKey(companyNit, accountId);
  if (key) syncedApplications.set(key, records);
}

export function applicationKey(record: ApplicationRecord): string {
  const reference = record.radicadoCode?.trim().toUpperCase();
  return reference ? `${record.sourcePlatform}:${reference}` : record.id;
}

export function readLocalApplications(companyNit: string | undefined, accountId: string | undefined): ApplicationRecord[] {
  try {
    const key = getStorageKey(companyNit, accountId);
    if (!key) return [];
    const raw = localStorage.getItem(key);
    
    if (!raw) {
      return [];
    }

    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    // Purgar postulaciones demo o mock anteriores
    const realApps = parsed.filter(app => 
      Boolean(
        app && 
        app.id && 
        !app.id.startsWith('app-epm-') && 
        !app.id.startsWith('app-mintic-') && 
        !app.id.startsWith('app_demo_') &&
        !String(app.processNumber || '').includes('RAD-SECOP1') &&
        !String(app.tenderId || '').includes('RAD_TI')
      )
    );

    // Sanitizar URLs de registros anteriores si quedaron con enlaces de prueba
    return realApps.map(app => {
      const safeUrl = resolveSecopUrl(app.sourcePlatform, app.processUrl, app.processNumber, app.tenderId);
      return {
        ...app,
        processUrl: safeUrl,
        entityResponse: app.entityResponse ? {
          ...app.entityResponse,
          officialDocUrl: app.sourcePlatform === 'SECOP_II'
            ? safeSecopTrackingUrl(app.entityResponse.officialDocUrl) ?? safeSecopTrackingUrl(safeUrl)
            : app.entityResponse.officialDocUrl ? resolveSecopUrl(app.sourcePlatform, app.entityResponse.officialDocUrl, app.processNumber, app.tenderId) : safeUrl
        } : app.entityResponse
      };
    });
  } catch {
    return [];
  }
}

/**
 * Guarda el historial actualizado en localStorage para la empresa activa
 */
export function saveApplicationsHistory(list: ApplicationRecord[], companyNit: string | undefined, accountId: string | undefined): boolean {
  try {
    const key = getStorageKey(companyNit, accountId);
    if (!key) return false;
    localStorage.setItem(key, JSON.stringify(list));
    return true;
  } catch (err) {
    console.error('Error guardando historial de postulaciones:', err);
    return false;
  }
}

export async function deleteApplicationRecord(id: string, companyNit: string | undefined, accountId: string | undefined) {
  const { removeCloudApplications } = await import('./companyWorkspace');
  return removeCloudApplications(companyNit ?? '', accountId, id);
}

export async function clearApplicationsHistory(companyNit: string | undefined, accountId: string | undefined) {
  const { removeCloudApplications } = await import('./companyWorkspace');
  return removeCloudApplications(companyNit ?? '', accountId);
}

/**
 * Registra una nueva postulación radicada por el usuario
 */
export async function addApplicationRecord(
  record: Omit<ApplicationRecord, 'id' | 'lastSyncedAt' | 'timeline' | 'entityResponse' | 'status'> & {
    status?: SubmissionStatus;
    entityResponse?: EntityResponseInfo;
  },
  companyNit: string | undefined, accountId: string | undefined
): Promise<ApplicationRecord> {
  const newRecord: ApplicationRecord = {
    ...record,
    id: `app-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
    status: record.status || 'EN_EVALUACION',
    lastSyncedAt: '',
    entityResponse: record.entityResponse || {
      hasResponse: false,
      responseType: 'EN_REVISION',
      title: 'Oferta Radicada en Espera de Evaluación',
      summary: `La oferta fue radicada satisfactoriamente ante ${record.entityName}. Se encuentra en espera del inicio del período de evaluación por parte de la entidad.`,
      responseDate: 'En Evaluación',
      scoreAwarded: 'Pendiente de Evaluación',
      actionRequired: 'Monitorear la publicación del informe preliminar de evaluación.',
      isWinner: false
    },
    timeline: [{
      title: 'Radicación de oferta',
      date: record.submittedAt || 'Fecha sin publicar en la vista de SECOP',
      description: `Oferta presentada oficialmente con radicado ${record.radicadoCode}`,
      status: 'completed',
    }],
  };

  const visible = getApplicationsHistory(companyNit, accountId);
  const local = readLocalApplications(companyNit, accountId);
  const key = applicationKey(newRecord);
  const existing = visible.find(item => applicationKey(item) === key) ?? local.find(item => applicationKey(item) === key);
  if (existing) return existing;
  if (!saveApplicationsHistory([newRecord, ...local], companyNit, accountId)) {
    const { updateCloudApplications } = await import('./companyWorkspace');
    const records = await updateCloudApplications(companyNit ?? '', accountId, current =>
      current.some(item => applicationKey(item) === key) ? current : [newRecord, ...current]);
    return records.find(item => applicationKey(item) === key) ?? newRecord;
  }
  if (accountId) setSyncedApplications(companyNit ?? '', accountId, [newRecord, ...visible]);
  return newRecord;
}

export async function syncApplicationsWithLiveSecop(companyNit: string | undefined, accountId: string | undefined) {
  const current = getApplicationsHistory(companyNit, accountId);
  const secopII = current.filter(app => app.sourcePlatform === 'SECOP_II');
  const changes = new Map<string, Partial<SecopTracking>>();
  let failedCount = 0;
  let missingCount = 0;
  for (let offset = 0; offset < secopII.length; offset += 25) {
    const batch = secopII.slice(offset, offset + 25);
    try {
      const rows = await fetchPublicApplicationTracking(batch);
      const now = new Date().toISOString();
      for (const app of batch) {
        const tracking = summarizePublicProcess(app, rows, companyNit ?? '', now);
        if (tracking) changes.set(app.id, tracking);
        else missingCount++;
      }
    } catch {
      failedCount += batch.length;
    }
  }
  const { updateCloudApplications } = await import('./companyWorkspace');
  const applications = changes.size ? await updateCloudApplications(companyNit ?? '', accountId, current => current.map(app => {
    const tracking = changes.get(app.id);
    return tracking?.publicCheckedAt && tracking.publicCheckedAt > (app.tracking?.publicCheckedAt ?? '')
      ? applyApplicationTracking(app, tracking, tracking.publicCheckedAt) : app;
  })) : getApplicationsHistory(companyNit, accountId);
  return { applications, checkedCount: changes.size, failedCount, missingCount, ignoredCount: current.length - secopII.length };
}

export async function saveSecopPortalTracking(id: string, portal: SecopPortalTracking, companyNit: string | undefined, accountId: string | undefined) {
  const checkedAt = portal.checkedAt;
  const { updateCloudApplications } = await import('./companyWorkspace');
  return updateCloudApplications(companyNit ?? '', accountId, current => current.map(record => record.id !== id
    || (record.tracking?.portalCheckedAt ?? '') >= checkedAt ? record : applyApplicationTracking(record, {
    portalCheckedAt: checkedAt,
    ...(portal.privateCheckedAt && { privateCheckedAt: portal.privateCheckedAt }),
    ...(portal.publicCheckedAt && { portalPublicCheckedAt: portal.publicCheckedAt }),
    ...(portal.outcome && { outcome: portal.outcome, outcomeSource: 'portal' }),
    processUrl: safeSecopTrackingUrl(portal.processUrl),
    notices: portal.notices,
  }, checkedAt)));
}
