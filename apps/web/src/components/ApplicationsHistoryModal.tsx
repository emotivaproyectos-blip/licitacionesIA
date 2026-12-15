import React, { useEffect, useRef, useState } from 'react';
import { 
  X, 
  Search, 
  RefreshCw, 
  ExternalLink, 
  FileCheck, 
  CheckCircle2, 
  Clock, 
  AlertTriangle, 
  Building2, 
  Award, 
  Check, 
  ChevronRight, 
  FileText, 
  AlertCircle, 
  BellRing, 
  Inbox,
  Trash2
} from 'lucide-react';
import { 
  ApplicationRecord, 
  SubmissionStatus, 
  syncApplicationsWithLiveSecop, 
  saveSecopPortalTracking,
  deleteApplicationRecord,
  clearApplicationsHistory
} from '../services/submissionsService';
import { formatOfferPrice } from '../services/offerPricing';
import { checkExtensionAvailability, readApplicationUpdates, type TrackingScan, type TrackingScope } from '../services/secopExtensionBridge';
import { safeSecopTrackingUrl, type SecopNoticeType } from '../services/secopTracking';

const checkDate = new Intl.DateTimeFormat('es-CO', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Bogota',
});

const statusLabels: Record<SubmissionStatus, string> = {
  EN_EVALUACION: 'En seguimiento',
  INFORME_PRELIMINAR: 'Informe publicado',
  SUBSANACION_REQUERIDA: 'Subsanación requerida',
  ADJUDICADA: 'Adjudicada',
  NO_ADJUDICADA: 'Oferta no adjudicada',
  DESIERTA: 'Proceso desierto',
};

const noticeLabels: Record<SecopNoticeType, string> = {
  INFORME: 'Informe',
  SUBSANACION: 'Subsanación',
  ADJUDICACION: 'Adjudicación',
};

function scannedMessage(scan: TrackingScan) {
  const count = scan.result?.notices.length ?? 0;
  return count ? `Expediente y buzón consultados. Se encontraron ${count} publicaciones o solicitudes relacionadas.`
    : 'Expediente y buzón consultados. Sin publicaciones o solicitudes relacionadas en las secciones visibles.';
}

interface ApplicationsHistoryModalProps {
  isOpen: boolean;
  accountId?: string;
  onClose: () => void;
  applications: ApplicationRecord[];
  workspaceError: string;
  onRetrySync: () => Promise<void>;
  onApplicationsChange: (updated: ApplicationRecord[]) => void;
  onOpenSubmissionReceipt?: (app: ApplicationRecord) => void;
  onOpenContract?: (app: ApplicationRecord) => void;
  companyNit?: string;
  companyName?: string;
  userEmail?: string;
}

export const ApplicationsHistoryModal: React.FC<ApplicationsHistoryModalProps> = ({
  isOpen,
  accountId,
  onClose,
  applications,
  workspaceError,
  onRetrySync,
  onApplicationsChange,
  onOpenSubmissionReceipt,
  onOpenContract,
  companyNit,
  companyName,
  userEmail
}) => {
  const [filterTab, setFilterTab] = useState<'all' | 'with_response' | 'in_evaluation' | 'awarded'>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [expandedAppId, setExpandedAppId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState<boolean>(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [portalScan, setPortalScan] = useState<{ id: string; busy: boolean; message: string; canOpen?: boolean } | null>(null);
  const mounted = useRef(false);
  const runningPortal = useRef(false);
  const pendingPortal = useRef<TrackingScope | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!isOpen || !portalScan?.canOpen) return;
    let active = true;
    const completedInSecop = async () => {
      const scope = pendingPortal.current;
      if (!scope || runningPortal.current) return;
      const scan = await readApplicationUpdates('GET', scope).catch(() => null);
      if (!active || runningPortal.current || scope !== pendingPortal.current || !scan?.result) return;
      try {
        const records = await saveSecopPortalTracking(scope.applicationId, scan.result, companyNit, accountId);
        if (active) onApplicationsChange(records);
      } catch {
        if (active) setSyncNotice('No se pudo guardar el seguimiento en Supabase. Intenta nuevamente.');
        return;
      }
      if (!active) return;
      if (scan.status === 'done') setPortalScan({ id: scope.applicationId, busy: false, message: scannedMessage(scan) });
    };
    window.addEventListener('focus', completedInSecop);
    void completedInSecop();
    return () => {
      active = false;
      window.removeEventListener('focus', completedInSecop);
    };
  }, [isOpen, portalScan?.canOpen, companyNit, accountId, onApplicationsChange]);

  if (!isOpen) return null;

  const handleSync = async () => {
    setIsSyncing(true);
    setSyncNotice(null);
    try {
      const result = await syncApplicationsWithLiveSecop(companyNit, accountId);
      if (!mounted.current) return;
      onApplicationsChange(result.applications);
      setSyncNotice([
        result.checkedCount ? `${result.checkedCount} postulaciones verificadas en Datos Abiertos de SECOP II.` : 'Sin postulaciones verificadas en esta consulta.',
        result.missingCount ? `${result.missingCount} sin coincidencia en la fuente pública.` : '',
        result.failedCount ? `${result.failedCount} con error de consulta. Puedes volver a intentarlo.` : '',
        result.ignoredCount ? `${result.ignoredCount} corresponden a SECOP I.` : '',
      ].filter(Boolean).join(' '));
    } catch {
      if (mounted.current) setSyncNotice('No pudimos consultar Datos Abiertos de SECOP II. Vuelve a intentarlo.');
    } finally {
      if (mounted.current) setIsSyncing(false);
    }
  };

  const handlePortal = async (app: ApplicationRecord, open = false) => {
    if (runningPortal.current) return;
    if (!companyNit || !userEmail) {
      setPortalScan({ id: app.id, busy: false, message: 'Inicia sesión en LicitIA con la empresa que presentó esta oferta.' });
      return;
    }
    runningPortal.current = true;
    setPortalScan({ id: app.id, busy: true, message: 'Consultando el expediente y el buzón del proveedor en SECOP II…' });
    let started = false;
    try {
      const extension = await checkExtensionAvailability();
      if (!extension.tracking) throw new Error('Instala o actualiza la extensión de LicitIA a la versión 1.3.0 y recarga esta página.');
      const scope: TrackingScope = {
        userEmail, providerNit: companyNit, providerName: companyName ?? '', applicationId: app.id,
        radicadoCode: app.radicadoCode, processNumber: app.processNumber, secopId: app.secopId ?? app.tenderId,
        processUrl: app.tracking?.processUrl ?? app.processUrl, entityName: app.entityName,
      };
      pendingPortal.current = scope;
      const run = async (action: 'START' | 'OPEN' | 'GET') => {
        const scan = await readApplicationUpdates(action, scope);
        if (scan?.result && mounted.current) {
          const records = await saveSecopPortalTracking(app.id, scan.result, companyNit, accountId);
          if (mounted.current) onApplicationsChange(records);
        }
        return scan;
      };
      let scan: TrackingScan | null = await run(open ? 'OPEN' : 'START');
      started = Boolean(scan);
      const until = Date.now() + 28000;
      while (mounted.current && scan?.status === 'scanning' && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 1400));
        if (!mounted.current) return;
        scan = await run('GET');
      }
      if (!mounted.current) return;
      if (scan?.status === 'done') {
        setPortalScan({ id: app.id, busy: false, message: scannedMessage(scan) });
      } else {
        setPortalScan({ id: app.id, busy: false, canOpen: started, message: scan?.reason
          ?? 'La consulta quedó incompleta. Abre el expediente en SECOP II y verifica que esté visible el proceso de esta oferta.' });
      }
    } catch (error) {
      if (mounted.current) setPortalScan({ id: app.id, busy: false, canOpen: started,
        message: error instanceof Error ? error.message : 'No pudimos consultar el expediente de SECOP II.' });
    } finally {
      runningPortal.current = false;
    }
  };

  const handleDeleteSingle = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDeleteId(id);
  };

  const removeApplications = async (id?: string) => {
    if (isRemoving) return;
    setIsRemoving(true);
    setSyncNotice(null);
    try {
      const records = id
        ? await deleteApplicationRecord(id, companyNit, accountId)
        : await clearApplicationsHistory(companyNit, accountId);
      if (!mounted.current) return;
      onApplicationsChange(records);
      setConfirmDeleteId(null);
      setConfirmClearAll(false);
    } catch (error) {
      setSyncNotice(error instanceof Error ? error.message : 'No se pudo actualizar el historial.');
      setConfirmDeleteId(null);
      setConfirmClearAll(false);
    } finally {
      setIsRemoving(false);
    }
  };

  const handleClearAll = () => {
    setConfirmClearAll(true);
  };

  // Filtrado de postulaciones
  const filteredApps = applications.filter(app => {
    // Filtro por pestaña
    if (filterTab === 'with_response' && !app.entityResponse.hasResponse) return false;
    if (filterTab === 'in_evaluation' && app.status !== 'EN_EVALUACION') return false;
    if (filterTab === 'awarded' && app.status !== 'ADJUDICADA') return false;

    // Filtro por término de búsqueda
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase();
      const matchProcess = app.processNumber.toLowerCase().includes(q);
      const matchEntity = app.entityName.toLowerCase().includes(q);
      const matchTitle = app.title.toLowerCase().includes(q);
      const matchRadicado = app.radicadoCode.toLowerCase().includes(q);
      return matchProcess || matchEntity || matchTitle || matchRadicado;
    }

    return true;
  });

  const totalCount = applications.length;
  const withResponseCount = applications.filter(a => a.entityResponse.hasResponse).length;
  const inEvaluationCount = applications.filter(a => a.status === 'EN_EVALUACION').length;
  const awardedCount = applications.filter(a => a.status === 'ADJUDICADA').length;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl max-w-6xl w-full flex flex-col max-h-[92vh] overflow-hidden">
        
        {/* ENCABEZADO DEL HISTORIAL */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/70 dark:bg-slate-900/50">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-blue-600 text-white flex items-center justify-center font-bold shadow-xs">
              <Inbox className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Historial de Postulaciones & Respuestas Oficiales
                </h2>
                <span className="px-2.5 py-0.5 text-[10px] font-bold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 rounded-full border border-emerald-200 dark:border-emerald-800 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  Seguimiento SECOP II
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Rastreo del estado procesal, informes preliminares de evaluación, subsanaciones y adjudicaciones
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {/* BOTÓN LIMPIAR HISTORIAL */}
            {applications.length > 0 && (
              <button
                onClick={handleClearAll}
                title="Limpiar todas las postulaciones de prueba para esta empresa"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-rose-950/40 text-slate-600 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 font-semibold text-xs transition-colors border border-slate-200 dark:border-slate-800"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Limpiar Historial</span>
              </button>
            )}

            {/* BOTÓN SINCRONIZAR EN TIEMPO REAL CON SECOP */}
            <button
              onClick={handleSync}
              disabled={isSyncing || !applications.length}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/50 dark:hover:bg-blue-900/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 font-semibold text-xs transition-colors shadow-xs"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin text-blue-600' : ''}`} />
              <span>{isSyncing ? 'Consultando…' : 'Actualizar estados públicos'}</span>
            </button>

            <button
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* NOTIFICACIÓN DE SINCRONIZACIÓN */}
        {(syncNotice || workspaceError) && (
          <div role="status" className="bg-blue-50 dark:bg-blue-950/40 border-b border-blue-200 dark:border-blue-800 px-6 py-2 text-xs font-semibold text-blue-800 dark:text-blue-300 flex items-center gap-2">
            <RefreshCw className="w-4 h-4 text-blue-600" />
            <span>{syncNotice || workspaceError}</span>
            {workspaceError && <button type="button" onClick={() => void onRetrySync()} className="font-semibold underline">Reintentar sincronización</button>}
          </div>
        )}

        {/* CUERPO DEL MODAL (KPIS + FILTROS + LISTADO) */}
        <div className="flex-1 p-6 overflow-y-auto space-y-5 bg-slate-50/40 dark:bg-slate-900/20">
          
          {/* TARJETAS DE INDICADORES (KPIS) */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 shadow-xs">
              <span className="text-[11px] font-medium text-slate-500 block">Total Postuladas</span>
              <p className="text-xl font-bold text-slate-900 dark:text-white mt-1">{totalCount}</p>
              <span className="text-[10px] text-slate-400">Ofertas Radicadas</span>
            </div>

            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 shadow-xs">
              <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 block flex items-center gap-1">
                <BellRing className="w-3.5 h-3.5" /> Con Respuesta Oficial
              </span>
              <p className="text-xl font-bold text-emerald-600 dark:text-emerald-400 mt-1">{withResponseCount}</p>
              <span className="text-[10px] text-slate-400">Informes o Subsanaciones</span>
            </div>

            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 shadow-xs">
                <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400 block">En seguimiento</span>
              <p className="text-xl font-bold text-blue-600 dark:text-blue-400 mt-1">{inEvaluationCount}</p>
              <span className="text-[10px] text-slate-400">Estado de la oferta por verificar</span>
            </div>

            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 shadow-xs">
              <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400 block">Adjudicadas</span>
              <p className="text-xl font-bold text-amber-600 dark:text-amber-400 mt-1">{awardedCount}</p>
              <span className="text-[10px] text-slate-400">Contratos Obtenidos</span>
            </div>
          </div>

          {/* BARRA DE BÚSQUEDA Y PESTAÑAS DE FILTRADO */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-white dark:bg-slate-950 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
            
            {/* PESTAÑAS DE FILTRO */}
            <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-900 p-1 rounded-lg text-xs font-semibold w-full sm:w-auto">
              <button
                onClick={() => setFilterTab('all')}
                className={`py-1.5 px-3 rounded-md transition-colors ${
                  filterTab === 'all'
                    ? 'bg-blue-600 text-white shadow-xs font-bold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                Todas ({totalCount})
              </button>

              <button
                onClick={() => setFilterTab('with_response')}
                className={`py-1.5 px-3 rounded-md transition-colors flex items-center gap-1.5 ${
                  filterTab === 'with_response'
                    ? 'bg-emerald-600 text-white shadow-xs font-bold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                <span className="w-2 h-2 rounded-full bg-emerald-300"></span>
                <span>Con Respuestas ({withResponseCount})</span>
              </button>

              <button
                onClick={() => setFilterTab('in_evaluation')}
                className={`py-1.5 px-3 rounded-md transition-colors ${
                  filterTab === 'in_evaluation'
                    ? 'bg-blue-600 text-white shadow-xs font-bold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                En seguimiento ({inEvaluationCount})
              </button>

              <button
                onClick={() => setFilterTab('awarded')}
                className={`py-1.5 px-3 rounded-md transition-colors ${
                  filterTab === 'awarded'
                    ? 'bg-amber-600 text-white shadow-xs font-bold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                Adjudicadas ({awardedCount})
              </button>
            </div>

            {/* BUSCADOR */}
            <div className="relative w-full sm:w-72">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-400" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar por proceso, entidad o radicado..."
                className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-blue-500"
              />
            </div>
          </div>

          {/* LISTA DE POSTULACIONES Y DETALLE DE RESPUESTAS */}
          <div className="space-y-4">
            {filteredApps.length > 0 ? (
              filteredApps.map((app) => {
                const isExpanded = expandedAppId === app.id;
                const hasResp = app.entityResponse.hasResponse;
                const isSecop1 = app.sourcePlatform === 'SECOP_I';

                return (
                  <div
                    key={app.id}
                    className={`p-5 rounded-2xl bg-white dark:bg-slate-950 border transition-all shadow-sm ${
                      hasResp
                        ? 'border-emerald-200 dark:border-emerald-800/80 ring-1 ring-emerald-500/10'
                        : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    {/* CABECERA DE LA POSTULACIÓN */}
                    <div className="flex items-start justify-between gap-4 flex-wrap pb-3 border-b border-slate-100 dark:border-slate-800">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-mono font-bold text-xs text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
                            {app.processNumber}
                          </span>

                          {isSecop1 ? (
                            <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 text-[10.5px] font-bold border border-amber-300 dark:border-amber-700">
                              SECOP I
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 text-[10.5px] font-bold border border-blue-200 dark:border-blue-800">
                              SECOP II
                            </span>
                          )}

                          <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 font-mono text-[10.5px] font-bold border border-emerald-200 dark:border-emerald-800 flex items-center gap-1">
                            <FileCheck className="w-3 h-3 text-emerald-600" />
                            <span>Radicado: {app.radicadoCode}</span>
                          </span>
                        </div>

                        <h3 className="font-bold text-sm text-slate-900 dark:text-white leading-snug mt-1">
                          {app.title}
                        </h3>

                        <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                          <Building2 className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                          <span>{app.entityName}</span>
                          <span>•</span>
                          <span>{app.department}</span>
                        </p>
                      </div>

                      {/* ESTADO Y VALOR PROPUESTO */}
                      <div className="text-right space-y-1">
                        <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${
                          app.status === 'INFORME_PRELIMINAR'
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300'
                            : app.status === 'SUBSANACION_REQUERIDA'
                            ? 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300'
                            : app.status === 'ADJUDICADA'
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300'
                        }`}>
                          {app.status === 'INFORME_PRELIMINAR' && <CheckCircle2 className="w-3.5 h-3.5" />}
                          {app.status === 'SUBSANACION_REQUERIDA' && <AlertTriangle className="w-3.5 h-3.5" />}
                          {app.status === 'EN_EVALUACION' && <Clock className="w-3.5 h-3.5" />}
                          {app.status === 'ADJUDICADA' && <Award className="w-3.5 h-3.5" />}
                          
                          <span>{statusLabels[app.status]}</span>
                        </span>

                        <div className="text-xs">
                          <span className="text-slate-400 block text-[10px]">Valor Propuesto</span>
                          <span className="font-bold text-slate-900 dark:text-white font-mono">
                            {formatOfferPrice(app.proposedValue)} COP
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* BLOQUE DESTACADO: RESPUESTA OFICIAL DE LA ENTIDAD CONTRATANTE */}
                    <div className="mt-4">
                      {hasResp ? (
                        <div className={`p-4 rounded-xl border text-xs space-y-3 ${
                          app.entityResponse.responseType === 'INFORME_PRELIMINAR'
                            ? 'bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800'
                            : 'bg-amber-50/70 border-amber-200 dark:bg-amber-950/30 dark:border-amber-800'
                        }`}>
                          <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="flex items-center gap-2 font-bold text-xs text-slate-900 dark:text-white">
                              {app.entityResponse.responseType === 'INFORME_PRELIMINAR' ? (
                                <span className="p-1 rounded bg-emerald-600 text-white font-bold">
                                  <Award className="w-3.5 h-3.5" />
                                </span>
                              ) : (
                                <span className="p-1 rounded bg-amber-600 text-white font-bold">
                                  <AlertCircle className="w-3.5 h-3.5" />
                                </span>
                              )}
                              <span>{app.entityResponse.title}</span>
                            </div>

                            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                              Fecha de Emisión: {app.entityResponse.responseDate}
                            </span>
                          </div>

                          <p className="text-slate-700 dark:text-slate-300 leading-relaxed font-medium">
                            {app.entityResponse.summary}
                          </p>

                          {/* PUNTAJE Y ORDEN DE ELEGIBILIDAD */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-200/80 dark:border-slate-800/80">
                            {app.entityResponse.scoreAwarded && (
                              <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <span className="text-[10px] uppercase font-bold text-slate-400 block">Calificación Obtenida</span>
                                <span className="font-bold text-slate-900 dark:text-emerald-400 text-xs">
                                  {app.entityResponse.scoreAwarded}
                                </span>
                              </div>
                            )}

                            {app.entityResponse.eligibilityRank && (
                              <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <span className="text-[10px] uppercase font-bold text-slate-400 block">Orden de Elegibilidad</span>
                                <span className="font-bold text-blue-600 dark:text-blue-400 text-xs">
                                  {app.entityResponse.eligibilityRank}
                                </span>
                              </div>
                            )}
                          </div>

                          {/* ACCIÓN REQUERIDA Y FECHA LÍMITE */}
                          {app.entityResponse.actionRequired && (
                            <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/80 flex items-start gap-2.5">
                              <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                              <div className="text-xs">
                                <span className="font-bold text-amber-900 dark:text-amber-300 block">Acción Recomendada:</span>
                                <span className="text-slate-700 dark:text-slate-300">{app.entityResponse.actionRequired}</span>
                                {app.entityResponse.actionDeadline && (
                                  <span className="block text-[11px] font-bold text-amber-700 dark:text-amber-400 mt-1">
                                    ⏰ Fecha Límite de Atención: {app.entityResponse.actionDeadline}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                            <Clock className="w-4 h-4 text-blue-500 animate-pulse flex-shrink-0" />
                            <span>
                              {app.tracking?.portalCheckedAt ? 'Sin respuestas importadas de las secciones consultadas.' : 'Consulta SECOP II para ver publicaciones y mensajes de la entidad.'}
                            </span>
                          </div>
                          <span className="text-[10px] text-slate-400">{app.submittedAt || 'Fecha de radicación pendiente'}</span>
                        </div>
                      )}
                    </div>

                    {!isSecop1 && (
                      <div className="mt-3 space-y-2 text-xs text-slate-600 dark:text-slate-300">
                        {app.tracking?.processState && <p><strong>Estado del proceso</strong> · {app.tracking.processState}{app.tracking.processPhase && ` · ${app.tracking.processPhase}`}</p>}
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
                          <span>Datos Abiertos · {app.tracking?.publicCheckedAt ? checkDate.format(new Date(app.tracking.publicCheckedAt)) : 'Por consultar'}</span>
                          <span>Publicaciones · {app.tracking?.portalPublicCheckedAt ? checkDate.format(new Date(app.tracking.portalPublicCheckedAt)) : 'Por consultar'}</span>
                          <span>Buzón del proveedor · {app.tracking?.privateCheckedAt ? checkDate.format(new Date(app.tracking.privateCheckedAt)) : 'Por consultar'}</span>
                        </div>
                        {app.entityResponse.hasResponse && safeSecopTrackingUrl(app.entityResponse.officialDocUrl) && (
                          <a href={safeSecopTrackingUrl(app.entityResponse.officialDocUrl)} target="_blank" rel="noreferrer"
                            className="inline-flex items-center gap-1 font-semibold text-blue-700 hover:underline dark:text-blue-300">
                            Abrir fuente en SECOP II <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                        {portalScan?.id === app.id && (
                          <div className="flex flex-wrap items-center gap-2">
                            <p role="status">{portalScan.message}</p>
                            {portalScan.canOpen && (
                              <button type="button" onClick={() => void handlePortal(app, true)} className="font-semibold text-blue-700 underline dark:text-blue-300">
                                Abrir expediente y continuar
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* LÍNEA DE TIEMPO EXPANDIBLE */}
                    {isExpanded && (
                      <div className="mt-4 pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                        <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200 uppercase tracking-wider">
                          Línea de Tiempo del Procedimiento en SECOP
                        </h4>

                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                          {(app.tracking ? app.timeline : app.timeline.slice(0, 1)).map((item, idx) => (
                            <div 
                              key={idx} 
                              className={`p-3 rounded-lg border text-xs space-y-1 ${
                                item.status === 'completed'
                                  ? 'bg-emerald-50/50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800'
                                  : item.status === 'current'
                                  ? 'bg-blue-50/50 dark:bg-blue-950/20 border-blue-300 dark:border-blue-700 ring-1 ring-blue-500/20 font-semibold'
                                  : 'bg-slate-50 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-400'
                              }`}
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-bold text-[11px] text-slate-800 dark:text-slate-200">{item.title}</span>
                                {item.status === 'completed' && <Check className="w-3.5 h-3.5 text-emerald-600" />}
                              </div>
                              <span className="text-[10px] text-slate-400 block">{item.date}</span>
                              <p className="text-[10.5px] text-slate-600 dark:text-slate-400 leading-snug">{item.description}</p>
                            </div>
                          ))}
                        </div>
                        {!!app.tracking?.notices.length && (
                          <ul aria-label="Publicaciones y solicitudes de SECOP II" className="divide-y divide-slate-200 rounded-lg border border-slate-200 px-3 text-xs dark:divide-slate-800 dark:border-slate-800">
                            {app.tracking.notices.map((notice, index) => (
                              <li key={JSON.stringify([notice.type, notice.title, notice.date, index])} className="flex flex-wrap items-center justify-between gap-1 py-2 text-slate-700 dark:text-slate-300">
                                <span><strong>{noticeLabels[notice.type]}</strong> · {notice.title}{notice.date && ` · ${notice.date}`}
                                  {notice.deadline && ` · Plazo publicado ${notice.deadline}`}{notice.answered && ' · Respondida'}</span>
                                {safeSecopTrackingUrl(notice.url) && (
                                  <a href={safeSecopTrackingUrl(notice.url)} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 hover:underline dark:text-blue-300">
                                    Ver en SECOP II
                                  </a>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {/* BOTONES DE ACCIÓN */}
                    <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        {!isSecop1 && (
                          <button type="button" onClick={() => void handlePortal(app)} disabled={portalScan?.busy}
                            className="flex items-center gap-1.5 rounded-lg bg-blue-50 px-3 py-1.5 font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-60 dark:bg-blue-950 dark:text-blue-200">
                            <RefreshCw className={`h-3.5 w-3.5 ${portalScan?.id === app.id && portalScan.busy ? 'animate-spin' : ''}`} />
                            Consultar mensajes e informes
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setExpandedAppId(isExpanded ? null : app.id)}
                          className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold transition-colors flex items-center gap-1"
                        >
                          <span>{isExpanded ? 'Ocultar Línea de Tiempo' : 'Ver Línea de Tiempo'}</span>
                          <ChevronRight className={`w-3.5 h-3.5 transition-transform ${isExpanded ? 'rotate-90' : ''}`} />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {app.status === 'ADJUDICADA' && onOpenContract && (
                          <button type="button" onClick={() => onOpenContract(app)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-50 px-3 py-1.5 font-semibold text-blue-800 hover:bg-blue-100 dark:bg-blue-950 dark:text-blue-200">
                            <FileText className="h-3.5 w-3.5" />
                            Ficha de contrato
                          </button>
                        )}
                        {app.receiptUrl?.startsWith('https://community.secop.gov.co/') && (
                          <a href={app.receiptUrl} target="_blank" rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-50 px-3 py-1.5 font-semibold text-blue-800 hover:bg-blue-100 dark:bg-blue-950 dark:text-blue-200">
                            Ver radicado en SECOP II <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        )}
                        {(app.tracking?.processUrl || app.processUrl) && (
                          <a
                            href={app.tracking?.processUrl || app.processUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 font-semibold transition-colors"
                          >
                            <span>Ver en {isSecop1 ? 'SECOP I' : 'SECOP II'} Oficial</span>
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        )}

                        <button
                          type="button"
                          onClick={(e) => handleDeleteSingle(app.id, e)}
                          title="Eliminar esta postulación del historial"
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors border border-transparent hover:border-rose-200 dark:hover:border-rose-900"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>

                  </div>
                );
              })
            ) : (
              <div className="p-12 text-center text-slate-400 text-xs bg-white dark:bg-slate-950 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 space-y-2">
                <Inbox className="w-8 h-8 mx-auto text-slate-400" />
                <p className="font-bold text-slate-700 dark:text-slate-300 text-sm">No se encontraron postulaciones con este filtro</p>
                <p className="text-[11px] text-slate-400">
                  Las licitaciones que radiques desde el asistente aparecerán automáticamente registradas aquí para su seguimiento.
                </p>
              </div>
            )}
          </div>

        </div>

      </div>

      {/* ── DIÁLOGO DE CONFIRMACIÓN: ELIMINAR UNA POSTULACIÓN ── */}
      {confirmDeleteId && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl p-6 max-w-sm w-full space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-100 dark:bg-rose-950/60 flex items-center justify-center flex-shrink-0">
                <Trash2 className="w-5 h-5 text-rose-600 dark:text-rose-400" />
              </div>
              <div>
                <h3 className="font-bold text-sm text-slate-900 dark:text-white">Eliminar postulación</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Esta acción no se puede deshacer.</p>
              </div>
            </div>
            <p className="text-sm text-slate-700 dark:text-slate-300">
              ¿Deseas eliminar este registro de postulación de tu historial?
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteId(null)}
                className="px-4 py-2 rounded-xl text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors border border-slate-200 dark:border-slate-700"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => { if (confirmDeleteId) void removeApplications(confirmDeleteId); }}
                disabled={isRemoving}
                className="px-4 py-2 rounded-xl text-sm font-bold text-white bg-rose-600 hover:bg-rose-700 transition-colors shadow-sm"
              >
                Sí, eliminar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── DIÁLOGO DE CONFIRMACIÓN: LIMPIAR HISTORIAL COMPLETO ── */}
      {confirmClearAll && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl p-6 max-w-sm w-full space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-100 dark:bg-rose-950/60 flex items-center justify-center flex-shrink-0">
                <Trash2 className="w-5 h-5 text-rose-600 dark:text-rose-400" />
              </div>
              <div>
                <h3 className="font-bold text-sm text-slate-900 dark:text-white">Limpiar historial completo</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Esta acción no se puede deshacer.</p>
              </div>
            </div>
            <p className="text-sm text-slate-700 dark:text-slate-300">
              ¿Deseas eliminar <strong>todas</strong> las postulaciones del historial de esta empresa?
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmClearAll(false)}
                className="px-4 py-2 rounded-xl text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors border border-slate-200 dark:border-slate-700"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void removeApplications()}
                disabled={isRemoving}
                className="px-4 py-2 rounded-xl text-sm font-bold text-white bg-rose-600 hover:bg-rose-700 transition-colors shadow-sm"
              >
                Sí, limpiar todo
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
