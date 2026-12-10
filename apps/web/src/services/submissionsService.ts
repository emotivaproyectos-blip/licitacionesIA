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
 * Carga el historial completo de postulaciones reales para la empresa activa desde localStorage.
 * Purga automáticamente cualquier registro de demostración previo.
 */
export function getApplicationsHistory(companyNit: string | undefined, accountId: string | undefined): ApplicationRecord[] {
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

    if (realApps.length !== parsed.length) {
      localStorage.setItem(key, JSON.stringify(realApps));
    }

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
export function saveApplicationsHistory(list: ApplicationRecord[], companyNit: string | undefined, accountId: string | undefined): void {
  try {
    const key = getStorageKey(companyNit, accountId);
    if (key) localStorage.setItem(key, JSON.stringify(list));
  } catch (err) {
    console.error('Error guardando historial de postulaciones:', err);
  }
}

/**
 * Elimina una postulación específica del historial
 */
export function deleteApplicationRecord(id: string, companyNit: string | undefined, accountId: string | undefined): ApplicationRecord[] {
  const current = getApplicationsHistory(companyNit, accountId);
  const updated = current.filter(app => app.id !== id);
  saveApplicationsHistory(updated, companyNit, accountId);
  return updated;
}

/**
 * Limpia todo el historial de postulaciones para la empresa actual
 */
export function clearApplicationsHistory(companyNit: string | undefined, accountId: string | undefined): ApplicationRecord[] {
  saveApplicationsHistory([], companyNit, accountId);
  return [];
}

/**
 * Registra una nueva postulación radicada por el usuario
 */
export function addApplicationRecord(
  record: Omit<ApplicationRecord, 'id' | 'lastSyncedAt' | 'timeline' | 'entityResponse' | 'status'> & {
    status?: SubmissionStatus;
    entityResponse?: EntityResponseInfo;
  },
  companyNit: string | undefined, accountId: string | undefined
): ApplicationRecord {
  const history = getApplicationsHistory(companyNit, accountId);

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

  // Prevenir duplicados del mismo radicado o licitación
  const filtered = history.filter(item => item.tenderId !== newRecord.tenderId && item.radicadoCode !== newRecord.radicadoCode);
  const updated = [newRecord, ...filtered];
  saveApplicationsHistory(updated, companyNit, accountId);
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
  // Volver a leer para conservar postulaciones nuevas y cambios recibidos durante la consulta.
  const applications = getApplicationsHistory(companyNit, accountId).map(app => {
    const tracking = changes.get(app.id);
    return tracking?.publicCheckedAt ? applyApplicationTracking(app, tracking, tracking.publicCheckedAt) : app;
  });
  if (changes.size) saveApplicationsHistory(applications, companyNit, accountId);
  return { applications, checkedCount: changes.size, failedCount, missingCount, ignoredCount: current.length - secopII.length };
}

export function saveSecopPortalTracking(id: string, portal: SecopPortalTracking, companyNit: string | undefined, accountId: string | undefined) {
  const checkedAt = portal.checkedAt;
  const applications = getApplicationsHistory(companyNit, accountId).map(record => record.id !== id
    || (record.tracking?.portalCheckedAt ?? '') >= checkedAt ? record : applyApplicationTracking(record, {
    portalCheckedAt: checkedAt,
    ...(portal.privateCheckedAt && { privateCheckedAt: portal.privateCheckedAt }),
    ...(portal.publicCheckedAt && { portalPublicCheckedAt: portal.publicCheckedAt }),
    ...(portal.outcome && { outcome: portal.outcome, outcomeSource: 'portal' }),
    processUrl: safeSecopTrackingUrl(portal.processUrl),
    notices: portal.notices,
  }, checkedAt));
  saveApplicationsHistory(applications, companyNit, accountId);
  return applications;
}
