import { useId, useState } from 'react';
import { getDocumentReadiness, type ReadinessStatus } from '../services/documentReadiness';
import { getRupExemptModality, type ProcurementModality } from '../services/procurementModalities';
import type { VaultDocument, VaultDocumentKind } from '../services/companyVaultService';

const statusLabels: Record<ReadinessStatus, string> = {
  ready: 'Listo', missing: 'Falta', expiring: 'Vence pronto', expired: 'Vencido', not_applicable: 'No aplica',
};
const statusStyles: Record<ReadinessStatus, string> = {
  ready: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  missing: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
  expiring: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  expired: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
  not_applicable: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
};

export function DocumentReadinessChecklist({ documents, tender, naturalPerson, secopAccount, onAccountChange, onUpload, onView }: {
  documents: VaultDocument[];
  tender?: ProcurementModality & { source_platform?: 'SECOP_I' | 'SECOP_II'; process_number?: string };
  naturalPerson?: boolean;
  secopAccount?: boolean;
  onAccountChange: (value: boolean) => void;
  onUpload: (kind: VaultDocumentKind) => void;
  onView: (id: string) => void;
}) {
  const id = useId();
  const [modality, setModality] = useState('general');
  const rupExempt = getRupExemptModality(tender ?? { modalidad_de_contratacion: modality });
  const items = getDocumentReadiness(documents, { rupExempt, naturalPerson, secopAccount, forSecopI: tender?.source_platform === 'SECOP_I' });
  const ready = items.filter(item => item.status === 'ready' || item.status === 'expiring').length;
  const applicable = items.filter(item => item.status !== 'not_applicable').length;

  return (
    <section className="mx-auto w-full max-w-4xl space-y-4 p-4 sm:p-6" aria-labelledby={id}>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 id={id} className="text-lg font-bold text-slate-900 dark:text-white">Preparación documental</h3>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{ready} de {applicable} puntos aplicables disponibles.</p>
        </div>
        {tender ? <p className="text-xs text-slate-600 dark:text-slate-300">Proceso {tender.process_number}</p> : (
          <label className="flex flex-col gap-1 text-xs font-semibold text-slate-700 dark:text-slate-200">
            Modalidad de referencia
            <select value={modality} onChange={event => setModality(event.currentTarget.value)}
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-900">
              <option value="general">Preparación general</option>
              <option value="Mínima cuantía">Mínima cuantía</option>
              <option value="Contratación directa">Contratación directa</option>
            </select>
          </label>
        )}
      </header>
      <ul className="divide-y divide-slate-200 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900/40">
        {items.map(item => (
          <li key={item.id} className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">{item.label}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${statusStyles[item.status]}`}>{statusLabels[item.status]}</span>
              </div>
              {item.detail && <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{item.detail}</p>}
              {item.documents?.map(document => (
                <p key={document.id} className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  <button type="button" onClick={() => onView(document.id)} className="text-left font-medium text-blue-700 hover:underline dark:text-blue-300">
                    {document.name}
                  </button>
                  {document.expiryDate && ` · Vence ${document.expiryDate}`}
                </p>
              ))}
            </div>
            {item.status !== 'not_applicable' && (item.id === 'secop' ? (
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label className="flex items-center gap-2 font-medium text-slate-700 dark:text-slate-200">
                  <input type="checkbox" checked={Boolean(secopAccount)} onChange={event => onAccountChange(event.currentTarget.checked)} />
                  Tengo cuenta
                </label>
                <a href="https://www.colombiacompra.gov.co/base-conocimiento/registro-de-proveedores-secop-ii" target="_blank" rel="noopener noreferrer" className="font-semibold text-blue-700 hover:underline dark:text-blue-300">
                  Guía de registro
                </a>
              </div>
            ) : (item.status !== 'ready' && (
              <button type="button" onClick={() => { if (item.id !== 'secop') onUpload(item.id); }}
                className="justify-self-start rounded-lg border border-blue-200 px-3 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950">
                {item.status === 'missing' ? 'Cargar soporte' : 'Renovar soporte'}
              </button>
            )))}
          </li>
        ))}
      </ul>
      <p className="text-xs text-slate-600 dark:text-slate-400">La lista usa los archivos y fechas de tu bóveda. Verifica los documentos y la vigencia que pide cada convocatoria.</p>
    </section>
  );
}
