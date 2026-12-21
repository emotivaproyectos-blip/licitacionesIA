import React, { useState, useEffect } from 'react';
import {
  X, ExternalLink, Copy, Bookmark, CheckCircle2, Calendar, Clock, Building2, FileText, SendHorizontal, ArrowRight, FileSpreadsheet, Bot, CheckSquare, Radio, Users, Sparkles, Lock, Send, Loader2, FileCheck, Zap, TrendingUp, Tag,
} from 'lucide-react';
import { formatCOP, getModalitySemanticBadge } from './tenderCategories';
import { SimilarTendersDeck } from '../SimilarTendersDeck';
import { TenderHistoryPanel } from '../TenderHistoryPanel';
import { getRupExemptModality, isRupCertificate } from '../../services/procurementModalities';
import { 
  formatProcurementTitle, 
  formatProcurementDescription, 
  formatEntityName 
} from '../../lib/procurementTextFormatter';
import { TenderDiagnosisPanel } from '../TenderDiagnosisPanel';
import { TenderSecopQueries } from './TenderSecopQueries';
import type { VaultDocument } from '../../services/companyVaultService';

export interface TenderDetailDrawerProps {
  tender: any | null;
  isOpen: boolean;
  onClose: () => void;
  company: any;
  planLimits: any;
  onTriggerPlanGate: (feature: any) => void;
  isSaved: boolean;
  onToggleSave: (tender: any) => void;
  onOpenDossier: () => void;
  onOpenSubmissionWizard: () => void;
  onOpenHistory: () => void;
  onOpenConsortium: () => void;
  accountId?: string;
  vaultDocs: VaultDocument[];
  onOpenVault: () => void;
  selectedSubmission?: any;
  queryHistory: Array<{ sender: 'user' | 'system'; text: string }>;
  queryMessage: string;
  setQueryMessage: (msg: string) => void;
  onSendQuery: (e?: React.FormEvent) => void;
  isQuerying: boolean;
  chatBottomRef: React.RefObject<HTMLDivElement>;
  similarTenders: any[];
  onSelectSimilarTender: (tender: any) => void;
  savedTenderIds: Set<string>;
  formatFriendlyDate: (d: string) => string;
}

export function TenderDetailDrawer({
  tender,
  isOpen,
  onClose,
  company,
  planLimits,
  onTriggerPlanGate,
  isSaved,
  onToggleSave,
  onOpenDossier,
  onOpenSubmissionWizard,
  onOpenHistory,
  onOpenConsortium,
  accountId,
  vaultDocs,
  onOpenVault,
  selectedSubmission,
  queryHistory,
  queryMessage,
  setQueryMessage,
  onSendQuery,
  isQuerying,
  chatBottomRef,
  similarTenders,
  onSelectSimilarTender,
  savedTenderIds,
  formatFriendlyDate
}: TenderDetailDrawerProps) {
  const [activeTab, setActiveTab] = useState<'matriz' | 'resumen' | 'documentos' | 'asistente' | 'historico'>('matriz');
  const [copiedRef, setCopiedRef] = useState(false);
  const [mobileViewMode, setMobileViewMode] = useState<'detail' | 'similar'>('detail');

  // Formato compacto de presupuesto idéntico a la referencia ($19.7M COP)
  const formatBudgetCompact = (budget?: number) => {
    if (!budget || budget === 0) return 'Sin cuantía';
    if (budget >= 1000000000) return `$${(budget / 1000000000).toFixed(1)}B COP`;
    if (budget >= 1000000) return `$${(budget / 1000000).toFixed(1)}M COP`;
    if (budget >= 1000) return `$${(budget / 1000).toFixed(0)}K COP`;
    return `$${budget.toLocaleString('es-CO')} COP`;
  };

  // Al cambiar de licitación, abrir por defecto la pestaña de diagnóstico
  useEffect(() => {
    if (tender) {
      setActiveTab('matriz');
      setMobileViewMode('detail');
    }
  }, [tender?.id, tender?.secop_id, tender?.process_number]);

  // Cerrar con Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !tender) return null;

  const handleCopyProcessNumber = () => {
    const ref = tender.process_number || tender.secop_id || '';
    if (ref) {
      navigator.clipboard.writeText(ref);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 2000);
    }
  };

  const modalityBadge = getModalitySemanticBadge(
    tender.modalidad_de_contratacion || tender.contract_type,
    tender.is_minima_cuantia
  );

  const score = typeof tender.compatibility_score === 'number' ? tender.compatibility_score : null;
  const rupExempt = getRupExemptModality(tender);

  return (
    <div className="fixed inset-0 z-50 overflow-hidden flex justify-end">
      
      {/* TELÓN DE FONDO (BACKDROP) */}
      <div 
        className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs transition-opacity duration-300"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* CONTENEDOR EXPANDIDO PARA PANTALLA DIVIDIDA 50/50 */}
      <div className="relative w-full max-w-full lg:max-w-[98vw] 2xl:max-w-[1920px] bg-white dark:bg-[#111827] shadow-2xl flex flex-col h-full z-10 transition-transform duration-300 overflow-hidden border-l border-[#E4EAF3] dark:border-slate-800">
        
        {/* BARRA SUPERIOR RESPONSIVA PARA PANTALLAS PEQUEÑAS (TABLETS / MÓVILES) */}
        <div className="lg:hidden flex items-center justify-between p-3 border-b border-[#E4EAF3] dark:border-slate-800 bg-[#F5F8FC] dark:bg-slate-900 flex-shrink-0">
          <div className="flex items-center gap-1.5 p-1 bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700">
            <button
              type="button"
              onClick={() => setMobileViewMode('similar')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                mobileViewMode === 'similar'
                  ? 'bg-[#0B5FFF] text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Similares</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                mobileViewMode === 'similar' ? 'bg-blue-800 text-white' : 'bg-blue-100 text-blue-700'
              }`}>
                {similarTenders.length}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setMobileViewMode('detail')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                mobileViewMode === 'detail'
                  ? 'bg-[#0B5FFF] text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
              }`}
            >
              Detalle del Proceso
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-xl hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
            title="Cerrar (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* CUERPO PRINCIPAL DIVIDIDO EN 2 COLUMNAS (35% / 65%) */}
        <div className="flex-1 flex flex-col lg:flex-row h-full overflow-hidden divide-y lg:divide-y-0 lg:divide-x divide-[#E4EAF3] dark:divide-slate-800">
          
          {/* ============================================================== */}
          {/* COLUMNA 1 (IZQUIERDA - 35%): LICITACIONES SIMILARES A ESTE PROCESO */}
          {/* ============================================================== */}
          <div className={`w-full lg:w-[35%] flex flex-col h-full overflow-hidden bg-[#F8FAFC] dark:bg-[#0E1526] ${
            mobileViewMode === 'similar' ? 'flex' : 'hidden lg:flex'
          }`}>
            
            {/* Cabecera oficial idéntica a Imagen 1 */}
            <div className="p-5 sm:p-6 border-b border-[#E4EAF3] dark:border-slate-800 bg-white dark:bg-[#111827] flex-shrink-0 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-[#0B5FFF] text-white flex items-center justify-center shadow-xs flex-shrink-0">
                  <Sparkles className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm sm:text-base font-bold text-[#0B1739] dark:text-white">
                      Licitaciones Similares a este Proceso
                    </h3>
                    <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-[#EBF2FF] text-[#0B5FFF] dark:bg-blue-950 dark:text-blue-300">
                      {similarTenders.length}
                    </span>
                  </div>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                    Oportunidades afines por objeto contractual, códigos UNSPSC y presupuesto
                  </p>
                </div>
              </div>
            </div>

            {/* Listado scrolleable de tarjetas adaptadas al espacio */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
              {similarTenders.length > 0 ? (
                similarTenders.map((sim, idx) => {
                  const rawItem = sim;
                  const simTender = rawItem.tender || rawItem;
                  const matchScore = typeof rawItem.matchScore === 'number' ? rawItem.matchScore : 45;
                  const matchReasons: string[] = Array.isArray(rawItem.matchReasons) && rawItem.matchReasons.length > 0
                    ? rawItem.matchReasons
                    : [
                        'Misma familia de bienes/servicios UNSPSC',
                        simTender.is_minima_cuantia ? 'Modalidad Mínima Cuantía (Sin RUP)' : 'Modalidad de contratación comparable'
                      ];
                  const tenderId = simTender.id || simTender.secop_id || simTender.process_number || `sim-${idx}`;
                  const isSimSaved = Boolean(
                    (simTender.id && savedTenderIds.has(String(simTender.id))) ||
                    (simTender.secop_id && savedTenderIds.has(String(simTender.secop_id))) ||
                    (simTender.process_number && savedTenderIds.has(String(simTender.process_number)))
                  );

                  return (
                    <div
                      key={tenderId}
                      onClick={() => onSelectSimilarTender(simTender)}
                      className="group relative cursor-pointer p-4 sm:p-5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-400 dark:hover:border-blue-500/70 shadow-xs hover:shadow-md transition-all duration-200 flex flex-col justify-between"
                    >
                      <div className="space-y-2.5">
                        {/* Fila superior: Similitud, Modalidad y Guardar */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className={`px-2.5 py-1 rounded-lg text-xs font-bold border flex items-center gap-1.5 ${
                              matchScore >= 75
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : matchScore >= 40
                                ? 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300'
                                : 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300'
                            }`}>
                              <TrendingUp className="w-3.5 h-3.5" />
                              <span>{matchScore}% Similitud</span>
                            </span>

                            {simTender.is_minima_cuantia ? (
                              <span className="px-2.5 py-1 rounded-lg text-xs bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 font-bold border border-emerald-300 dark:border-emerald-700 flex items-center gap-1">
                                <Zap className="w-3.5 h-3.5 text-emerald-600" />
                                <span>Min. Cuantía</span>
                              </span>
                            ) : (
                              <span className="px-2.5 py-1 rounded-lg text-xs bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-bold border border-blue-200 flex items-center gap-1">
                                <span>{simTender.contract_type || simTender.modalidad_de_contratacion || 'Convocatoria'}</span>
                              </span>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleSave(simTender);
                            }}
                            className={`p-1.5 sm:p-2 rounded-xl border transition-all ${
                              isSimSaved
                                ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-500 fill-amber-500 shadow-xs'
                                : 'border-slate-200 dark:border-slate-800 text-slate-400 hover:text-amber-500 hover:border-amber-300 bg-white dark:bg-slate-800'
                            }`}
                            title={isSimSaved ? 'Quitar de guardadas' : 'Guardar licitación'}
                          >
                            <Bookmark className={`w-4 h-4 ${isSimSaved ? 'fill-current text-amber-500' : ''}`} />
                          </button>
                        </div>

                        {/* Etiqueta azul: Similar a proceso ... */}
                        <div className="flex items-center gap-1.5 text-xs text-[#0B5FFF] dark:text-blue-400 font-semibold">
                          <Tag className="w-3.5 h-3.5 flex-shrink-0" />
                          <span>Similar a proceso {tender.process_number || tender.secop_id || 'este proceso'}</span>
                        </div>

                        {/* Título de la licitación */}
                        <h4 className="font-bold text-sm sm:text-base text-[#0B1739] dark:text-white line-clamp-2 leading-snug group-hover:text-[#0B5FFF] dark:group-hover:text-blue-400 transition-colors">
                          {formatProcurementTitle(simTender.title)}
                        </h4>

                        {/* Entidad compradora */}
                        <p className="text-xs text-[#64748B] dark:text-slate-400 flex items-center gap-1.5">
                          <Building2 className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                          <span className="font-medium text-slate-700 dark:text-slate-300 truncate">
                            {formatEntityName(simTender.entity_name)}
                          </span>
                        </p>

                        {/* Viñetas verdes de afinidad */}
                        <div className="space-y-1 pt-1 text-xs">
                          {matchReasons.map((reason, rIdx) => (
                            <p key={rIdx} className="text-slate-600 dark:text-slate-300 flex items-center gap-2">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 flex-shrink-0" />
                              <span>{reason}</span>
                            </p>
                          ))}
                        </div>
                      </div>

                      {/* Pie de tarjeta: Presupuesto y "Ver detalle ->" */}
                      <div className="mt-4 pt-3.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                        <div>
                          <span className="text-[11px] text-[#64748B] dark:text-slate-400 block font-medium">
                            Presupuesto
                          </span>
                          <span className="font-bold text-[#0B5FFF] dark:text-blue-400 font-mono text-sm sm:text-base">
                            {formatBudgetCompact(simTender.budget_cop)}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300 group-hover:text-[#0B5FFF] dark:group-hover:text-blue-400 font-bold text-xs sm:text-sm transition-colors">
                          <span>Ver detalle</span>
                          <ArrowRight className="w-4 h-4 transform group-hover:translate-x-1 transition-transform" />
                        </div>
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="p-8 text-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl space-y-2">
                  <Sparkles className="w-8 h-8 text-slate-300 mx-auto" />
                  <p className="text-xs font-bold text-slate-700 dark:text-slate-300">
                    No hay otros procesos con alta similitud registrados
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Explora el catálogo general de SECOP para encontrar más oportunidades activas.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* ============================================================== */}
          {/* COLUMNA 2 (DERECHA - 65%): DETALLE DEL PROCESO SELECCIONADO */}
          {/* ============================================================== */}
          <div className={`w-full lg:w-[65%] flex flex-col h-full overflow-hidden bg-white dark:bg-[#111827] ${
            mobileViewMode === 'detail' ? 'flex' : 'hidden lg:flex'
          }`}>
            
            {/* 1. ENCABEZADO FIJO DEL DETALLE */}
            <div className="p-5 sm:p-6 border-b border-[#E4EAF3] dark:border-slate-800 bg-white dark:bg-[#111827] flex-shrink-0">
          
          {/* Fila 1: Badges y Botón de Cierre */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <span className={`px-2.5 py-0.5 rounded-md text-xs font-bold uppercase tracking-wider border ${modalityBadge.pillClass}`}>
                {modalityBadge.label}
              </span>

              {tender.source_platform === 'SECOP_I' ? (
                <span className="px-2.5 py-0.5 rounded-md bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-300 text-xs font-bold">
                  SECOP I
                </span>
              ) : (
                <span className="px-2.5 py-0.5 rounded-md bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 border border-blue-200 text-xs font-bold">
                  SECOP II OFICIAL
                </span>
              )}

              {tender.is_active === false ? (
                <span className="rounded-md border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                  PROCESO CERRADO
                </span>
              ) : (
                <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300 text-xs font-bold border border-emerald-200 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  <span>CONVOCATORIA ACTIVA</span>
                </span>
              )}

              {selectedSubmission && (
                <span className="px-2.5 py-0.5 rounded-md bg-[#0B5FFF] text-white text-xs font-bold shadow-xs flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>RADICADA: {selectedSubmission.radicadoCode}</span>
                </span>
              )}
            </div>

            {/* BOTÓN CERRAR (X) */}
            <button
              type="button"
              onClick={onClose}
              className="p-2 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              title="Cerrar detalle (Esc)"
              aria-label="Cerrar detalle"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* TÍTULO COMPLETO DEL PROCESO */}
          <h2 className="text-base sm:text-lg font-bold text-[#0B1739] dark:text-white mt-3 leading-snug">
            {formatProcurementTitle(tender.title)}
          </h2>

          {/* ENTIDAD Y ACCIONES RÁPIDAS */}
          <div className="flex items-center justify-between gap-4 mt-3 flex-wrap">
            <div className="flex items-center gap-2 text-xs text-[#64748B] dark:text-slate-400">
              <Building2 className="w-4 h-4 text-slate-400 flex-shrink-0" />
              <span className="font-semibold text-slate-700 dark:text-slate-200">{formatEntityName(tender.entity_name)}</span>
              <span className="text-slate-300 dark:text-slate-600 font-light">—</span>
              <span>{tender.department || 'Colombia'}</span>
            </div>

            <div className="flex items-center gap-2">
              {/* COPIAR REFERENCIA */}
              <button
                type="button"
                onClick={handleCopyProcessNumber}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition-colors"
                title="Copiar número de proceso para buscar en SECOP"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{copiedRef ? '¡Copiado!' : (tender.process_number || 'Copiar Ref')}</span>
              </button>

              {/* ENLACE OFICIAL SECOP */}
              {tender.process_url && (
                <a
                  href={tender.process_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#EDF4FF] text-[#0B5FFF] hover:bg-[#DBEAFE] border border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800 transition-colors"
                >
                  <span>Ver en SECOP Oficial</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}

              {/* BOTÓN GUARDAR */}
              <button
                type="button"
                onClick={() => onToggleSave(tender)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-all ${
                  isSaved
                    ? 'bg-amber-50 text-amber-600 border-amber-300 dark:bg-amber-950/40 dark:text-amber-400 font-bold'
                    : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50'
                }`}
              >
                <Bookmark className={`w-3.5 h-3.5 ${isSaved ? 'fill-current text-amber-500' : ''}`} />
                <span>{isSaved ? 'Guardada' : 'Guardar'}</span>
              </button>
            </div>
          </div>

          {/* GRID METADATOS CLAVE (CIERRE, PRESUPUESTO, MATCH) */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 p-3 rounded-xl bg-[#F5F8FC] dark:bg-slate-900 border border-[#E4EAF3] dark:border-slate-800 text-xs">
            <div>
              <span className="text-[10px] text-[#64748B] uppercase font-bold block flex items-center gap-1">
                <Calendar className="w-3 h-3 text-[#0B5FFF]" /> Publicación
              </span>
              <span className="font-bold text-[#0B1739] dark:text-slate-200">
                {formatFriendlyDate(tender.publication_date)}
              </span>
            </div>

            <div>
              <span className="text-[10px] text-amber-600 uppercase font-bold block flex items-center gap-1">
                <Clock className="w-3 h-3 text-amber-500" /> Cierre Ofertas
              </span>
              <span className="font-bold text-amber-700 dark:text-amber-400">
                {formatFriendlyDate(tender.closing_date)}
              </span>
            </div>

            <div>
              <span className="text-[10px] text-[#64748B] uppercase font-bold block">Presupuesto Oficial</span>
              <span className="font-bold text-[#0B5FFF] font-mono">
                {formatCOP(tender.budget_cop)}
              </span>
            </div>

            <div>
              <span className="text-[10px] text-[#64748B] uppercase font-bold block">Afinidad estimada</span>
              <span className={`font-bold inline-flex items-center gap-1 ${
                score === null ? 'text-slate-500' : score >= 80 ? 'text-emerald-600' : score >= 50 ? 'text-amber-600' : 'text-rose-600'
              }`}>
                {score === null ? 'Sin estimación' : `${score}%`}
              </span>
            </div>
          </div>

          {/* BARRA DE ACCIÓN PRINCIPAL DE POSTULACIÓN */}
          <div className="mt-4">
            {selectedSubmission ? (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 dark:bg-emerald-950/40 dark:border-emerald-700 flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  <span className="text-xs font-bold text-emerald-950 dark:text-emerald-200">
                    Postulación Radicada: <span className="font-mono">{selectedSubmission.radicadoCode}</span> ({selectedSubmission.submittedAt})
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onOpenHistory}
                    className="px-3 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-semibold"
                  >
                    Ver Historial
                  </button>
                  <button
                    type="button"
                    onClick={onOpenDossier}
                    className="px-3 py-1.5 bg-[#0B5FFF] text-white rounded-lg text-xs font-semibold"
                  >
                    Ver Expediente
                  </button>
                </div>
              </div>
            ) : tender.is_active !== false && (
              <div className="flex flex-col sm:flex-row items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    if (!planLimits.hasDossierGenerator) {
                      onTriggerPlanGate('dossier_generator');
                      return;
                    }
                    onOpenDossier();
                  }}
                  className="flex-1 w-full py-2.5 px-4 bg-[#0B5FFF] hover:bg-[#084BD6] text-white font-bold text-xs rounded-xl shadow-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <FileCheck className="w-4 h-4" />
                  <span>Preparar Documentación y Expediente ({company.name})</span>
                  {!planLimits.hasDossierGenerator && <Lock className="w-3.5 h-3.5 text-blue-200" />}
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!planLimits.has1ClickSubmission) {
                      onTriggerPlanGate('submission_1click');
                      return;
                    }
                    onOpenSubmissionWizard();
                  }}
                  className="w-full sm:w-auto py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl shadow-xs flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <SendHorizontal className="w-4 h-4" />
                  <span>Asistente de Radicación SECOP</span>
                  {!planLimits.has1ClickSubmission && <Lock className="w-3.5 h-3.5 text-emerald-200" />}
                </button>
              </div>
            )}
          </div>

        </div>

        {/* 2. PESTAÑAS DE CONTENIDO */}
        <div className="px-6 border-b border-[#E4EAF3] dark:border-slate-800 bg-[#F5F8FC] dark:bg-slate-900 flex items-center gap-4 flex-shrink-0 overflow-x-auto no-scrollbar">
          <button
            type="button"
            onClick={() => setActiveTab('matriz')}
            className={`py-3 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 whitespace-nowrap ${
              activeTab === 'matriz'
                ? 'border-[#0B5FFF] text-[#0B5FFF] dark:text-blue-400'
                : 'border-transparent text-[#64748B] hover:text-[#0B1739] dark:hover:text-slate-200'
            }`}
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Diagnóstico del pliego</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('asistente')}
            className={`py-3 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 whitespace-nowrap ${
              activeTab === 'asistente'
                ? 'border-[#0B5FFF] text-[#0B5FFF] dark:text-blue-400'
                : 'border-transparent text-[#64748B] hover:text-[#0B1739] dark:hover:text-slate-200'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>Consultas de la licitación</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('documentos')}
            className={`py-3 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 whitespace-nowrap ${
              activeTab === 'documentos'
                ? 'border-[#0B5FFF] text-[#0B5FFF] dark:text-blue-400'
                : 'border-transparent text-[#64748B] hover:text-[#0B1739] dark:hover:text-slate-200'
            }`}
          >
            <CheckSquare className="w-3.5 h-3.5" />
            <span>Checklist & Documentos</span>
            <span className="px-2 py-0.5 bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-300 text-[10px] font-bold rounded-full flex items-center gap-1">
              {!planLimits.hasChecklistDocs && <Lock className="w-2.5 h-2.5" />}
              <span>Docs</span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('resumen')}
            className={`py-3 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 whitespace-nowrap ${
              activeTab === 'resumen'
                ? 'border-[#0B5FFF] text-[#0B5FFF] dark:text-blue-400'
                : 'border-transparent text-[#64748B] hover:text-[#0B1739] dark:hover:text-slate-200'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Resumen del Proceso</span>
          </button>
          {tender.source_platform === 'SECOP_II' && (
            <button type="button" onClick={() => setActiveTab('historico')} aria-pressed={activeTab === 'historico'}
              className={`py-3 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 whitespace-nowrap ${activeTab === 'historico'
                ? 'border-[#0B5FFF] text-[#0B5FFF] dark:text-blue-400'
                : 'border-transparent text-[#64748B] hover:text-[#0B1739] dark:hover:text-slate-200'}`}>
              <TrendingUp className="w-3.5 h-3.5" />
              <span>Histórico SECOP II</span>
            </button>
          )}
        </div>

        {/* 3. ÁREA DE CONTENIDO SCROLLEABLE */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {activeTab === 'historico' && tender.source_platform === 'SECOP_II' && (
            <TenderHistoryPanel key={tender.secop_id} processId={tender.secop_id} />
          )}
          
          {/* PESTAÑA: RESUMEN */}
          {activeTab === 'resumen' && (
            <div className="space-y-5 text-xs">
              
              {/* OBJETO CONTRACTUAL DETALLADO */}
              <div className="p-4 rounded-xl bg-white dark:bg-[#111827] border border-[#E4EAF3] dark:border-slate-800 space-y-2">
                <h4 className="font-bold text-[#0B1739] dark:text-white uppercase tracking-wider text-[11px]">
                  Objeto del Proceso
                </h4>
                <p className="text-slate-700 dark:text-slate-300 leading-relaxed text-sm">
                  {formatProcurementDescription(tender.description || tender.title)}
                </p>
              </div>

              {/* DETALLES DE LA CONVOCATORIA */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-white dark:bg-[#111827] border border-[#E4EAF3] dark:border-slate-800 space-y-2">
                  <h4 className="font-bold text-[#0B1739] dark:text-white uppercase tracking-wider text-[11px]">
                    Entidad Estatal
                  </h4>
                  <p className="font-semibold text-slate-800 dark:text-slate-200">{formatEntityName(tender.entity_name)}</p>
                  <p className="text-slate-500">NIT: {tender.entity_nit || 'No disponible'}</p>
                  <p className="text-slate-500">Departamento: {tender.department || 'Nacional'}</p>
                </div>

                <div className="p-4 rounded-xl bg-white dark:bg-[#111827] border border-[#E4EAF3] dark:border-slate-800 space-y-2">
                  <h4 className="font-bold text-[#0B1739] dark:text-white uppercase tracking-wider text-[11px]">
                    Parámetros de Contratación
                  </h4>
                  <p className="text-slate-700 dark:text-slate-300">
                    <strong>Modalidad:</strong> {tender.modalidad_de_contratacion || tender.contract_type}
                  </p>
                  <p className="text-slate-700 dark:text-slate-300">
                    <strong>Plataforma:</strong> {tender.source_platform}
                  </p>
                  <p className="text-slate-700 dark:text-slate-300">
                    <strong>Exp. SMMLV Requerida:</strong> {tender.experience_compliance?.smmlv_required || 0} SMMLV
                  </p>
                </div>
              </div>

              {/* MONITOREO DE ADENDAS 24/7 */}
              <div className="p-4 rounded-xl bg-purple-50/60 border border-purple-200 dark:bg-purple-950/20 dark:border-purple-800 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-purple-100 dark:bg-purple-900 text-purple-700 dark:text-purple-300 flex items-center justify-center">
                    <Radio className="w-4 h-4 text-purple-600 animate-pulse" />
                  </div>
                  <div>
                    <p className="font-bold text-purple-950 dark:text-purple-200 text-xs">Vigilancia de Adendas y Pliegos Definitivos</p>
                    <p className="text-[11px] text-purple-700 dark:text-purple-400">Rastreo de cambios de fecha, respuestas a observaciones y anexos oficiales en SECOP.</p>
                  </div>
                </div>
                {!planLimits.hasAddendaMonitoring247 && (
                  <button
                    type="button"
                    onClick={() => onTriggerPlanGate('addenda_monitoring_247')}
                    className="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-xs font-semibold"
                  >
                    Activar
                  </button>
                )}
              </div>

            </div>
          )}

          {/* PESTAÑA: MATRIZ & DIAGNÓSTICO RUP */}
          <div hidden={activeTab !== 'matriz'} className="space-y-4">
            <TenderDiagnosisPanel
              key={JSON.stringify([accountId, company.nit, tender.source_platform, tender.id, tender.process_number])}
              companyNit={company.nit}
              companyName={company.name}
              closingDate={tender.closing_date}
              budgetCop={tender.budget_cop}
              isActive={isOpen && activeTab === 'matriz'}
              accountId={accountId}
              vaultDocs={vaultDocs}
              processUrl={tender.process_url}
              processNumber={tender.process_number || tender.secop_id || ''}
              sourcePlatform={tender.source_platform}
              secopId={tender.secop_id}
              rupExempt={Boolean(rupExempt)}
              onOpenVault={onOpenVault}
            />
            {!rupExempt && <button type="button"
              onClick={() => planLimits.hasAdvancedConsortium ? onOpenConsortium() : onTriggerPlanGate('advanced_consortium')}
              className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm font-semibold dark:border-slate-800">
              <Users className="h-4 w-4" /> Simular consorcio o unión temporal
              {!planLimits.hasAdvancedConsortium && <Lock className="h-3.5 w-3.5" />}
            </button>}
          </div>

          {activeTab === 'documentos' && (
            <section className="space-y-4 rounded-xl border border-slate-200 p-4 text-sm dark:border-slate-800">
              <h3 className="font-bold">Documentos orientativos para preparar la oferta</h3>
              <p className="text-slate-600 dark:text-slate-300">Consulta el diagnóstico del pliego para ver las exigencias y sus citas.</p>
              <ul className="list-disc space-y-2 pl-5">
                {(tender.required_documents ?? []).filter((item: string) => !rupExempt || !isRupCertificate(item))
                  .map((item: string) => <li key={item}>{item}</li>)}
              </ul>
              <button type="button" onClick={onOpenDossier}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-3 py-2 font-semibold text-white">
                <FileCheck className="h-4 w-4" /> Preparar expediente
              </button>
            </section>
          )}

          {activeTab === 'asistente' && (
            <div className="mb-3 space-y-3">
              <TenderSecopQueries key={tender.source_platform + ':' + tender.secop_id} tender={tender} />
              {!planLimits.hasRagAssistant && (
                <button type="button" onClick={() => onTriggerPlanGate('rag_assistant')}
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm font-semibold dark:border-slate-800">
                  <Lock className="h-4 w-4" /> Chat avanzado · Plan Pyme
                </button>
              )}
            </div>
          )}

          {/* PESTAÑA: ASISTENTE LEGAL IA */}
          {activeTab === 'asistente' && planLimits.hasRagAssistant && (
            <div className="flex flex-col h-[400px] border border-[#E4EAF3] dark:border-slate-800 rounded-2xl bg-white dark:bg-[#111827] overflow-hidden">
              
              {/* HISTORIAL DE CHAT */}
              <div className="flex-1 p-4 overflow-y-auto space-y-3 text-xs">
                {queryHistory.map((item, idx) => (
                  <div
                    key={idx}
                    className={`flex ${item.sender === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div className={`max-w-[85%] p-3 rounded-2xl ${
                      item.sender === 'user'
                        ? 'bg-[#0B5FFF] text-white'
                        : 'bg-[#F5F8FC] dark:bg-slate-800 text-[#0B1739] dark:text-slate-200 border border-[#E4EAF3] dark:border-slate-700'
                    }`}>
                      <p className="whitespace-pre-line leading-relaxed">{item.text}</p>
                    </div>
                  </div>
                ))}
                {isQuerying && (
                  <div className="flex justify-start">
                    <div className="p-3 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center gap-2 text-xs text-slate-500">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0B5FFF]" />
                      <span>Consultando al asistente…</span>
                    </div>
                  </div>
                )}
                <div ref={chatBottomRef} />
              </div>

              {/* BARRA DE ENTRADA DEL CHAT */}
              <form 
                onSubmit={onSendQuery}
                className="p-3 border-t border-[#E4EAF3] dark:border-slate-800 bg-[#F5F8FC] dark:bg-slate-900 flex items-center gap-2"
              >
                <input
                  type="text"
                  value={queryMessage}
                  onChange={(e) => setQueryMessage(e.target.value)}
                  placeholder="Pregunta sobre requisitos habilitantes, adendas, plazos..."
                  className="flex-1 bg-white dark:bg-slate-800 border border-[#E4EAF3] dark:border-slate-700 rounded-xl px-3 py-2 text-xs text-[#0B1739] dark:text-white focus:outline-none focus:border-[#0B5FFF]"
                />
                <button
                  type="submit"
                  disabled={!queryMessage.trim() || isQuerying}
                  className="p-2 bg-[#0B5FFF] hover:bg-[#084BD6] disabled:opacity-50 text-white rounded-xl shadow-xs transition-colors"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>

            </div>
          )}

        </div>

          </div>

        </div>

      </div>

    </div>
  );
}
