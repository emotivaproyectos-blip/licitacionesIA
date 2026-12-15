import { useState, type FormEvent } from 'react';
import { Download, FolderOpen, Plus } from 'lucide-react';
import {
  getPaymentStatus, getPaymentSupportStatus, getPaymentToday, nextPaymentEvents, paymentStatusLabels, recordPaymentEvent,
  type ContractPayment, type PaymentEvent, type PaymentSupport,
} from '../services/contractPayments';
import {
  getVaultDocumentKind, getVaultDocumentStatus, isUsableVaultDocument, loadCompanyVault, type VaultDocument,
} from '../services/companyVaultService';
import { formatOfferPrice } from '../services/offerPricing';
import { downloadContractSupport } from '../services/contractWorkspace';
import { triggerFileDownload } from '../services/dossierGenerator';
import { readVaultFile } from '../services/vaultFiles';

const inputClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950';
const buttonClass = 'inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800';
const linkClass = 'font-semibold text-blue-700 hover:underline dark:text-blue-300';
const eventLabels: Record<PaymentEvent['type'], string> = {
  filed: 'Radicación de la factura',
  returned: 'Devolución',
  resubmitted: 'Radicación de la corrección',
  accepted: 'Aceptación de la factura',
  paid: 'Pago',
};
const eventActions: Record<PaymentEvent['type'], string> = {
  filed: 'Registrar radicación',
  returned: 'Registrar devolución',
  resubmitted: 'Registrar corrección y nueva radicación',
  accepted: 'Registrar aceptación',
  paid: 'Registrar pago',
};
const eventDateLabels: Record<PaymentEvent['type'], string> = {
  filed: 'Fecha de radicación de la factura',
  returned: 'Fecha de devolución',
  resubmitted: 'Fecha de la nueva radicación',
  accepted: 'Fecha de aceptación de la factura',
  paid: 'Fecha de pago',
};
const supportStatuses = {
  ready: 'Listo', missing: 'Falta', expiring: 'Vence pronto', expired: 'Vencido', not_applicable: 'No aplica',
};
const statusColors = {
  ready: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  missing: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  expiring: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  expired: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
  not_applicable: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
};
const dateFormat = new Intl.DateTimeFormat('es-CO', { dateStyle: 'medium', timeZone: 'UTC' });
const showDate = (value?: string) => value ? dateFormat.format(new Date(value + 'T00:00:00Z')) : 'Pendiente';

const checklistOpen = (payment: ContractPayment) => !['accepted', 'paid'].includes(getPaymentStatus(payment));

export function ContractPaymentPanel({ payment, vaultDocs, companyNit, userId, busy, onOpenVault, onEdit, onUpdate }: {
  payment: ContractPayment;
  vaultDocs: VaultDocument[];
  companyNit: string;
  userId: string;
  busy: boolean;
  onOpenVault: () => void;
  onEdit: () => void;
  onUpdate: (update: (current: ContractPayment) => ContractPayment, supportFile?: VaultDocument) => Promise<boolean>;
}) {
  const [showSupportForm, setShowSupportForm] = useState(false);
  const [eventType, setEventType] = useState<PaymentEvent['type']>();
  const [downloadError, setDownloadError] = useState('');
  const status = getPaymentStatus(payment);
  const editable = checklistOpen(payment);
  const actions = nextPaymentEvents[status];
  const activeEvent = eventType && actions.includes(eventType) ? eventType : undefined;
  const filed = payment.events.find(event => event.type === 'filed');
  const accepted = payment.events.find(event => event.type === 'accepted');
  const paid = payment.events.find(event => event.type === 'paid');
  const lastInvoice = [...payment.events].reverse().find(event => 'invoiceNumber' in event);
  const usableDocs = vaultDocs.filter(isUsableVaultDocument);
  const ready = payment.supports.filter(support => {
    const value = getPaymentSupportStatus(support, vaultDocs.find(doc => doc.id === support.documentId));
    return value === 'ready' || value === 'expiring';
  }).length;
  const applicable = payment.supports.filter(support => !support.notApplicable).length;

  const updateSupport = (id: string, update: (support: PaymentSupport) => PaymentSupport, supportFile?: VaultDocument) =>
    onUpdate(current => {
      if (!checklistOpen(current)) throw new Error('El cobro ya fue aceptado y su checklist está cerrado.');
      return { ...current, supports: current.supports.map(support => support.id === id ? update(support) : support) };
    }, supportFile);

  const selectSupport = (support: PaymentSupport, value: string) => {
    if (!value || value === 'not_applicable') {
      void updateSupport(support.id, item => ({
        ...item, document: undefined, documentId: undefined, notApplicable: value === 'not_applicable',
      }));
      return;
    }
    const doc = loadCompanyVault(companyNit, userId).find(candidate => candidate.id === value);
    void updateSupport(support.id, item => {
      if (!doc || !isUsableVaultDocument(doc)) throw new Error('El archivo ya no está disponible o está vencido. Selecciona otro soporte.');
      const { fileDataUrl, ...document } = doc;
      return { ...item, document, documentId: doc.id, notApplicable: false };
    }, doc && isUsableVaultDocument(doc) ? doc : undefined);
  };

  const downloadSupport = async (doc: VaultDocument, fromVault = false) => {
    setDownloadError('');
    try {
      const file = fromVault ? await readVaultFile(doc, companyNit, userId) : await downloadContractSupport(userId, doc.id);
      triggerFileDownload(file, doc.filename);
    } catch {
      setDownloadError('No se pudo descargar el soporte. Inténtalo de nuevo.');
    }
  };

  const addSupport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const label = String(new FormData(event.currentTarget).get('label') ?? '').trim();
    if (!label) return;
    const saved = await onUpdate(current => {
      if (!checklistOpen(current)) throw new Error('El cobro ya fue aceptado y su checklist está cerrado.');
      if (current.supports.some(item => item.label.toLowerCase() === label.toLowerCase())) throw new Error('Ese soporte ya está en el checklist.');
      return { ...current, supports: [...current.supports, { id: crypto.randomUUID(), label }] };
    });
    if (saved) setShowSupportForm(false);
  };

  const submitEvent = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeEvent) return;
    const form = new FormData(event.currentTarget);
    const date = String(form.get('date') ?? '');
    const note = String(form.get('note') ?? '').trim();
    const record: PaymentEvent = activeEvent === 'filed' || activeEvent === 'resubmitted'
      ? { type: activeEvent, date, filingNumber: String(form.get('filingNumber') ?? '').trim(), invoiceNumber: String(form.get('invoiceNumber') ?? '').trim() }
      : activeEvent === 'accepted' ? { type: activeEvent, date } : { type: activeEvent, date, note };
    if (await onUpdate(current => {
      if (payment.events.length !== current.events.length) throw new Error('El historial del cobro cambió. Verifica el último evento.');
      return recordPaymentEvent(current, record);
    })) setEventType(undefined);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words text-base font-bold">{payment.concept}</h3>
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-300">{formatOfferPrice(payment.amount)}{lastInvoice && ' · Factura ' + lastInvoice.invoiceNumber}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-800 dark:bg-blue-950 dark:text-blue-200">{paymentStatusLabels[status]}</span>
          {(status === 'draft' || status === 'returned') && <button type="button" className={buttonClass} disabled={busy} onClick={onEdit}>Editar cobro</button>}
        </div>
      </div>

      <section aria-label="Checklist del cobro" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-bold">Checklist del cobro</h4>
            <p className="text-xs text-slate-600 dark:text-slate-400">{ready} de {applicable} soportes aplicables disponibles en la bóveda.</p>
          </div>
          <button type="button" className={buttonClass} onClick={onOpenVault}><FolderOpen className="h-4 w-4" /> Abrir bóveda</button>
        </div>
        <ul className="divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
          {payment.supports.map(support => {
            const doc = vaultDocs.find(item => item.id === support.documentId);
            const savedDoc = support.document;
            const supportStatus = getPaymentSupportStatus(support, doc);
            const selected = support.notApplicable ? 'not_applicable' : support.documentId ?? '';
            const hasAvailableSelection = usableDocs.some(item => item.id === selected);
            const matches = support.id === 'social_security'
              ? usableDocs.filter(item => getVaultDocumentKind(item) === 'seguridad_social') : [];
            const otherDocs = usableDocs.filter(item => !matches.includes(item));
            const options = (docs: VaultDocument[]) => docs.map(item => (
              <option key={item.id} value={item.id}>
                {item.name} — {item.filename}{getVaultDocumentStatus(item) === 'expiring_soon' ? ' (vence pronto)' : ''}
              </option>
            ));
            return (
              <li key={support.id} className="grid items-start gap-2 p-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-words text-sm font-semibold">{support.label}</span>
                    <span className={'rounded-full px-2 py-0.5 text-xs font-semibold ' + statusColors[supportStatus]}>{supportStatuses[supportStatus]}</span>
                  </div>
                  {(supportStatus === 'ready' || supportStatus === 'expiring') && (savedDoc ? (
                    <button type="button" onClick={() => void downloadSupport(savedDoc)}
                      className={'mt-1 inline-flex items-start gap-1 break-all text-left text-xs ' + linkClass}>
                      <Download className="h-3.5 w-3.5 shrink-0" /> {savedDoc.filename}
                    </button>
                  ) : doc && (
                    <button type="button" onClick={() => void downloadSupport(doc, true)}
                      className={'mt-1 inline-flex items-start gap-1 break-all text-left text-xs ' + linkClass}>
                      <Download className="h-3.5 w-3.5 shrink-0" /> {doc.filename}
                    </button>
                  ))}
                </div>
                {editable && (
                  <select aria-label={'Soporte de bóveda para ' + support.label} className={inputClass} disabled={busy} value={selected}
                    onChange={event => selectSupport(support, event.currentTarget.value)}>
                    <option value="">Seleccionar archivo de la bóveda</option>
                    {support.id !== 'invoice' && <option value="not_applicable">No aplica a este cobro</option>}
                    {support.documentId && !hasAvailableSelection && (
                      <option value={support.documentId} disabled>{savedDoc?.name ?? doc?.name ?? 'Archivo retirado de la bóveda'} ({supportStatuses[supportStatus]})</option>
                    )}
                    {matches.length > 0 && <optgroup label="Seguridad social y parafiscales">{options(matches)}</optgroup>}
                    {options(otherDocs)}
                  </select>
                )}
              </li>
            );
          })}
        </ul>
        {downloadError && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{downloadError}</p>}
        {editable && (showSupportForm ? (
          <form className="flex flex-wrap items-end gap-2" onSubmit={addSupport}>
            <label className="min-w-48 flex-1 space-y-1 text-xs font-semibold">
              Nombre del soporte adicional
              <input className={inputClass} name="label" maxLength={120} required />
            </label>
            <button className={buttonClass} disabled={busy} type="submit">Añadir</button>
            <button className={buttonClass} type="button" onClick={() => setShowSupportForm(false)}>Cancelar</button>
          </form>
        ) : (
          <button type="button" className={buttonClass} onClick={() => setShowSupportForm(true)}><Plus className="h-4 w-4" /> Añadir soporte</button>
        ))}
      </section>

      <section aria-label="Seguimiento de la factura" className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
        <h4 className="text-sm font-bold">Seguimiento de la factura</h4>
        <dl className="grid gap-2 rounded-xl bg-slate-50 p-3 text-sm dark:bg-slate-900 sm:grid-cols-3">
          <div><dt className="text-xs text-slate-600 dark:text-slate-400">Fecha de radicación inicial</dt><dd className="font-semibold">{showDate(filed?.date)}</dd></div>
          <div><dt className="text-xs text-slate-600 dark:text-slate-400">Fecha de aceptación</dt><dd className="font-semibold">{showDate(accepted?.date)}</dd></div>
          <div><dt className="text-xs text-slate-600 dark:text-slate-400">Fecha de pago</dt><dd className="font-semibold">{showDate(paid?.date)}</dd></div>
        </dl>
        {payment.events.length > 0 && (
          <ol aria-label="Historial del cobro" className="space-y-2">
            {payment.events.map((event, index) => (
              <li key={index} className="grid items-baseline gap-0.5 border-l-2 border-blue-200 px-3 py-1 text-sm dark:border-blue-900 sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-2">
                <time dateTime={event.date} className="text-xs text-slate-600 dark:text-slate-400">{showDate(event.date)}</time>
                <div className="break-words">
                  <span className="font-semibold">{eventLabels[event.type]}</span>
                  {'filingNumber' in event && <p className="text-xs">Factura {event.invoiceNumber} · Radicado {event.filingNumber}</p>}
                  {'note' in event && event.note && <p className="text-xs">{event.note}</p>}
                </div>
              </li>
            ))}
          </ol>
        )}
        {activeEvent ? (
          <form key={activeEvent} onSubmit={submitEvent} className="space-y-3 rounded-xl border border-blue-200 p-3 dark:border-blue-900">
            <h5 className="text-sm font-semibold">{eventActions[activeEvent]}</h5>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs font-semibold">
                {eventDateLabels[activeEvent]}
                <input name="date" type="date" className={inputClass} required defaultValue={getPaymentToday()}
                  min={payment.events[payment.events.length - 1]?.date} max={getPaymentToday()} />
              </label>
              {(activeEvent === 'filed' || activeEvent === 'resubmitted') && (
                <>
                  <label className="space-y-1 text-xs font-semibold">Número de factura
                    <input className={inputClass} name="invoiceNumber" required maxLength={100} defaultValue={lastInvoice?.invoiceNumber} />
                  </label>
                  <label className="space-y-1 text-xs font-semibold">Número de radicado
                    <input className={inputClass} name="filingNumber" required maxLength={100} />
                  </label>
                </>
              )}
              {(activeEvent === 'returned' || activeEvent === 'paid') && (
                <label className="space-y-1 text-xs font-semibold sm:col-span-2">
                  {activeEvent === 'returned' ? 'Motivo de devolución' : 'Referencia o nota del pago'}
                  <input className={inputClass} name="note" maxLength={400} />
                </label>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button disabled={busy} type="submit" className="rounded-lg bg-blue-700 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50">Guardar evento</button>
              <button className={buttonClass} type="button" onClick={() => setEventType(undefined)}>Cancelar</button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            {actions.map(type => <button key={type} type="button" className={buttonClass} disabled={busy} onClick={() => setEventType(type)}>{eventActions[type]}</button>)}
          </div>
        )}
      </section>
    </div>
  );
}
