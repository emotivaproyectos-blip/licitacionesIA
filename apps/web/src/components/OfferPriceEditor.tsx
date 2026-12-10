import { useId, useState } from 'react';
import { TenderHistoryPanel } from './TenderHistoryPanel';
import { formatOfferPrice, isValidOfferPrice, parseOfferPrice } from '../services/offerPricing';
import type { TenderData } from '../services/dossierGenerator';

export interface OfferPriceProps {
  offerPrice: number | null;
  onConfirmOfferPrice: (price: number) => void;
}

export function OfferPriceEditor({ tender, offerPrice, onConfirmOfferPrice, hasPricedAttachments = false, disabled = false }: OfferPriceProps & {
  tender: TenderData;
  hasPricedAttachments?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [validation, setValidation] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const value = draft ?? (offerPrice === null ? '' : String(offerPrice).replace('.', ','));
  const parsed = parseOfferPrice(value);
  const changed = draft !== null && parsed !== offerPrice;

  return (
    <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-950">
      <div>
        <label htmlFor={id} className="text-sm font-bold text-slate-900 dark:text-slate-100">Precio total de la oferta (COP)</label>
        {tender.budget_cop > 0 && <p id={`${id}-budget`} className="text-xs text-slate-500">Presupuesto oficial {formatOfferPrice(tender.budget_cop)}</p>}
      </div>
      <form className="flex flex-wrap items-start gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        if (!isValidOfferPrice(parsed)) return setValidation('Ingresa un precio mayor que cero, con hasta dos decimales.');
        if (!isValidOfferPrice(parsed, tender.budget_cop)) return setValidation('El precio debe estar dentro del presupuesto oficial.');
        onConfirmOfferPrice(parsed);
        setDraft(null);
        setValidation('');
      }}>
        <input id={id} type="text" inputMode="decimal" value={value} disabled={disabled}
          aria-describedby={[tender.budget_cop > 0 && `${id}-budget`, validation && `${id}-error`].filter(Boolean).join(' ') || undefined}
          aria-invalid={Boolean(validation)} placeholder="Ej. 59.100.000" maxLength={23}
          onChange={event => { setDraft(event.currentTarget.value); setValidation(''); }}
          className="min-w-28 flex-1 rounded-xl border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-slate-600" />
        <button type="submit" disabled={disabled || (offerPrice !== null && !changed)}
          className="rounded-xl bg-blue-700 px-3 py-2 text-xs font-bold text-white hover:bg-blue-800 disabled:opacity-50">
          Confirmar precio
        </button>
      </form>
      {validation && <p id={`${id}-error`} role="alert" className="text-xs text-rose-700 dark:text-rose-300">{validation}</p>}
      {offerPrice !== null && <p role="status" className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">Precio confirmado {formatOfferPrice(offerPrice)} COP</p>}
      {changed && hasPricedAttachments && <p className="text-xs text-amber-800 dark:text-amber-300">Si confirmas otro precio, adjunta de nuevo los documentos vinculados al valor anterior.</p>}
      {tender.source_platform === 'SECOP_II' && (
        <details onToggle={event => setShowHistory(event.currentTarget.open)} className="border-t border-slate-200 pt-2 dark:border-slate-800">
          <summary className="cursor-pointer text-xs font-semibold text-blue-700 dark:text-blue-300">Consultar histórico de precios y oferentes</summary>
          {showHistory && <div className="mt-3"><TenderHistoryPanel key={tender.secop_id} processId={tender.secop_id} /></div>}
        </details>
      )}
    </section>
  );
}
