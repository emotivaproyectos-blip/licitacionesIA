import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ExternalLink, FileText, Plus, X } from 'lucide-react';
import { ContractPaymentPanel } from './ContractPaymentPanel';
import {
  createPayment, getContractSecopUrl, getPaymentStatus, paymentStatusLabels,
  type ContractDetails, type ContractPayment, type ContractRecord, type PaymentDetails,
} from '../services/contractPayments';
import { openContractWorkspace, syncContractSupport, updateContractWorkspace } from '../services/contractWorkspace';
import type { VaultDocument } from '../services/companyVaultService';
import { formatOfferPrice, parseOfferPrice } from '../services/offerPricing';
import type { ApplicationRecord } from '../services/submissionsService';

const inputClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950';
const buttonClass = 'inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800';
const primaryClass = 'inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
const panelClass = 'space-y-4 rounded-xl border border-slate-200 p-4 dark:border-slate-800';

const contractFields = [
  { name: 'reference', label: 'Número de contrato', required: true, max: 120 },
  { name: 'entity', label: 'Entidad contratante', required: true, max: 240 },
  { name: 'title', label: 'Objeto del contrato', required: true, max: 1200 },
  { name: 'secopUrl', label: 'Enlace oficial de SECOP', required: false, max: 2000 },
] as const;

function ContractForm({ initial, busy, onCancel, onSave }: {
  initial: Partial<ContractDetails>;
  busy: boolean;
  onCancel: () => void;
  onSave: (details: ContractDetails) => void;
}) {
  const [error, setError] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (name: keyof ContractDetails) => String(form.get(name) ?? '').trim();
    const reference = read('reference');
    const title = read('title');
    const entity = read('entity');
    if (!reference || !title || !entity) {
      setError('Completa el número, la entidad y el objeto del contrato.');
      return;
    }
    const link = read('secopUrl');
    const secopUrl = getContractSecopUrl(link);
    if (link && !secopUrl) {
      setError('Usa un enlace oficial de SECOP que comience por https://.');
      return;
    }
    setError('');
    onSave({ reference, title, entity, secopUrl: secopUrl ?? '', paymentTerms: read('paymentTerms') });
  };

  return (
    <form onSubmit={submit} className={panelClass}>
      <h3 className="font-bold">{initial.reference ? 'Editar ficha de contrato' : 'Nueva ficha de contrato'}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        {contractFields.map(field => (
          <label key={field.name} className={'space-y-1 text-xs font-semibold' + (field.name === 'title' || field.name === 'secopUrl' ? ' sm:col-span-2' : '')}>
            {field.label}
            <input name={field.name} defaultValue={initial[field.name]} required={field.required} maxLength={field.max}
              type={field.name === 'secopUrl' ? 'url' : 'text'} className={inputClass} />
          </label>
        ))}
        <label className="space-y-1 text-xs font-semibold sm:col-span-2">Forma de pago
          <textarea name="paymentTerms" defaultValue={initial.paymentTerms} rows={3} maxLength={1200} className={inputClass} placeholder="Ej. Tres pagos contra entregas aprobadas" />
        </label>
      </div>
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primaryClass}>Guardar contrato</button>
        <button type="button" onClick={onCancel} className={buttonClass}>Cancelar</button>
      </div>
    </form>
  );
}

function PaymentForm({ initial, busy, onCancel, onSave }: {
  initial?: PaymentDetails;
  busy: boolean;
  onCancel: () => void;
  onSave: (details: PaymentDetails) => void;
}) {
  const [error, setError] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const concept = String(form.get('concept') ?? '').trim();
    const amount = parseOfferPrice(String(form.get('amount') ?? ''));
    if (!concept || amount === null) {
      setError('Ingresa la entrega o concepto y un valor en pesos mayor a cero.');
      return;
    }
    setError('');
    onSave({ concept, amount });
  };
  return (
    <form onSubmit={submit} className={panelClass}>
      <h3 className="font-bold">{initial ? 'Editar cobro' : 'Nuevo cobro'}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs font-semibold">Entrega o concepto
          <input className={inputClass} name="concept" required maxLength={300} defaultValue={initial?.concept} placeholder="Ej. Entrega parcial de suministros" />
        </label>
        <label className="space-y-1 text-xs font-semibold">Valor del cobro (COP)
          <input className={inputClass} name="amount" inputMode="decimal" required maxLength={24} defaultValue={initial?.amount} placeholder="Ej. 1.500.000" />
        </label>
      </div>
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primaryClass}>Guardar cobro</button>
        <button type="button" onClick={onCancel} className={buttonClass}>Cancelar</button>
      </div>
    </form>
  );
}

export function ContractsModal({ companyNit, initialApplication, vaultDocs, vaultOpen, onOpenVault, onClose }: {
  companyNit: string;
  initialApplication?: ApplicationRecord;
  vaultDocs: VaultDocument[];
  vaultOpen: boolean;
  onOpenVault: () => void;
  onClose: () => void;
}) {
  const [workspace, setWorkspace] = useState<Awaited<ReturnType<typeof openContractWorkspace>>>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const openedApplication = useRef(false);
  const [contractId, setContractId] = useState('');
  const [editing, setEditing] = useState<'new' | 'existing' | null>(null);
  const [award, setAward] = useState<ApplicationRecord>();
  const [paymentId, setPaymentId] = useState('');
  const [paymentForm, setPaymentForm] = useState<'new' | 'edit' | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState('');
  const selected = workspace?.records.find(contract => contract.id === contractId);
  const payment = selected?.payments.find(item => item.id === paymentId);
  const secop = selected && getContractSecopUrl(selected.secopUrl);

  useEffect(() => {
    let active = true;
    openContractWorkspace().then(result => {
      if (!active) return;
      setWorkspace(result);
      if (initialApplication && !openedApplication.current) {
        openedApplication.current = true;
        const linked = result.records.find(contract => contract.applicationId === initialApplication.id);
        if (linked) {
          setContractId(linked.id);
          setPaymentId(linked.payments[0]?.id ?? '');
        } else {
          setAward(initialApplication);
          setEditing('new');
        }
      }
    }).catch(cause => {
      if (active) setLoadError(cause instanceof Error ? cause.message : 'No se pudieron cargar los contratos.');
    });
    return () => { active = false; };
  }, [initialApplication, reload]);

  useEffect(() => {
    if (vaultOpen) return;
    const previous = document.activeElement;
    close.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [vaultOpen]);

  const commit = async (update: (current: ContractRecord[]) => ContractRecord[], supportFile?: VaultDocument): Promise<boolean> => {
    if (saving.current || !workspace) return false;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      if (supportFile) await syncContractSupport(workspace.userId, supportFile, companyNit);
      const records = await updateContractWorkspace(workspace.userId, update);
      setWorkspace(current => current ? { ...current, records } : current);
      return true;
    } catch (cause) {
      setError(cause instanceof Error && cause.name === 'Error'
        ? cause.message : 'No se pudo guardar el cambio en Supabase.');
      return false;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const saveContract = async (details: ContractDetails) => {
    const existingId = editing === 'existing' ? selected?.id : undefined;
    const id = existingId ?? crypto.randomUUID();
    const saved = await commit(records => {
      const normalize = (value: string) => value.trim().toLowerCase();
      if (records.some(contract => contract.id !== id && normalize(contract.reference) === normalize(details.reference)
        && normalize(contract.entity) === normalize(details.entity))) {
        throw new Error('Ya existe una ficha con ese número y entidad.');
      }
      if (existingId) return records.map(contract => contract.id === existingId ? { ...contract, ...details } : contract);
      if (award && records.some(contract => contract.applicationId === award.id)) throw new Error('Esta postulación ya tiene una ficha de contrato.');
      return [{ ...details, id, applicationId: award?.id, payments: [] }, ...records];
    });
    if (!saved) return;
    setContractId(id);
    setEditing(null);
    setAward(undefined);
  };

  const updatePayments = (update: (items: ContractPayment[]) => ContractPayment[], supportFile?: VaultDocument) =>
    commit(records => {
      if (!records.some(item => item.id === contractId)) throw new Error('La ficha ya no está disponible.');
      return records.map(item => item.id === contractId ? { ...item, payments: update(item.payments) } : item);
    }, supportFile);

  const addPayment = async (details: PaymentDetails) => {
    const created = createPayment(details);
    if (await updatePayments(items => [created, ...items])) {
      setPaymentId(created.id);
      setPaymentForm(null);
    }
  };

  const updatePayment = (update: (current: ContractPayment) => ContractPayment, supportFile?: VaultDocument) =>
    updatePayments(items => {
      if (!items.some(item => item.id === paymentId)) throw new Error('El cobro ya no está disponible.');
      return items.map(item => item.id === paymentId ? update(item) : item);
    }, supportFile);

  const editPayment = async (details: PaymentDetails) => {
    if (await updatePayment(current => {
      const status = getPaymentStatus(current);
      if (status !== 'draft' && status !== 'returned') throw new Error('El cobro solo se puede editar mientras se prepara o corrige.');
      return { ...current, ...details };
    })) setPaymentForm(null);
  };

  const clearSelection = () => {
    setContractId('');
    setPaymentId('');
    setPaymentForm(null);
    setEditing(null);
    setAward(undefined);
    setError('');
  };

  const retryLoading = () => {
    setLoadError('');
    setError('');
    setWorkspace(undefined);
    setReload(current => current + 1);
  };

  return (
    <div className={vaultOpen ? 'hidden' : 'fixed inset-0 z-50 flex items-center justify-center bg-slate-900/75 p-2 backdrop-blur-sm sm:p-4'}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="contracts-dialog-title"
        className="flex max-h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white text-slate-900 shadow-2xl dark:bg-slate-950 dark:text-slate-100"
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); onClose(); }
          if (event.key !== 'Tab') return;
          const focusable = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled])') ?? []);
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }}>
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 p-4 dark:border-slate-800 sm:px-6">
          <FileText className="h-6 w-6 shrink-0 text-blue-600 dark:text-blue-400" />
          <div className="min-w-0 flex-1">
            <h2 id="contracts-dialog-title" className="text-lg font-bold">Contratos y cobros</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">Seguimiento manual · Guardado en tu cuenta de LicitIA</p>
          </div>
          <button ref={close} type="button" onClick={onClose} aria-label="Cerrar contratos y cobros" className={buttonClass}><X className="h-5 w-5" /></button>
        </header>
        {error && (
          <p role="alert" className="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200">{error}</p>
        )}
        <div className="min-h-0 space-y-4 overflow-auto p-4 sm:p-6">
          {!workspace && (
            loadError ? <div className={panelClass}>
              <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{loadError}</p>
              <button type="button" className={buttonClass} onClick={retryLoading}>Reintentar carga</button>
            </div> : <p role="status" className="text-sm text-slate-600 dark:text-slate-400">Cargando contratos de Supabase…</p>
          )}
          {workspace?.importError && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
              <p role="status">{workspace.importError}</p>
              <button type="button" className={buttonClass} disabled={busy} onClick={retryLoading}>Reintentar importación</button>
            </div>
          )}
          {(selected || editing) && (
            <button type="button" disabled={busy} onClick={clearSelection} className={buttonClass}><ArrowLeft className="h-4 w-4" /> Todos los contratos</button>
          )}

          {workspace && (editing ? (
            <ContractForm initial={editing === 'existing' && selected ? selected : {
              title: award?.title, entity: award?.entityName, secopUrl: getContractSecopUrl(award?.processUrl ?? ''),
            }} busy={busy} onCancel={() => { setEditing(null); setAward(undefined); }} onSave={saveContract} />
          ) : selected ? (
            <>
              <section className={panelClass} aria-label="Ficha de contrato">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words text-xs font-semibold text-blue-700 dark:text-blue-300">Contrato {selected.reference} · {selected.entity}</p>
                    <h3 className="mt-1 break-words text-lg font-bold">{selected.title}</h3>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={buttonClass} onClick={() => setEditing('existing')}>Editar ficha</button>
                    {secop && <a href={secop} target="_blank" rel="noopener noreferrer" className={buttonClass}>Abrir SECOP <ExternalLink className="h-3.5 w-3.5" /></a>}
                  </div>
                </div>
                <dl className="text-sm">
                  <dt className="text-xs font-semibold text-slate-600 dark:text-slate-400">Forma de pago</dt>
                  <dd className="whitespace-pre-wrap break-words">{selected.paymentTerms || 'Pendiente de registrar'}</dd>
                </dl>
              </section>
              <div className="grid items-start gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2.3fr)]">
                <section className={panelClass} aria-label="Cobros del contrato">
                  <h3 className="text-sm font-bold">Cobros del contrato</h3>
                  <button type="button" onClick={() => setPaymentForm('new')} className={primaryClass}><Plus className="h-4 w-4" /> Nuevo cobro</button>
                  {selected.payments.length ? (
                    <ul className="space-y-2">
                      {selected.payments.map(item => (
                        <li key={item.id}>
                          <button type="button" aria-pressed={payment?.id === item.id && paymentForm !== 'new'}
                            className="w-full rounded-lg border border-slate-200 p-2.5 text-left hover:bg-slate-50 aria-pressed:border-blue-500 aria-pressed:bg-blue-50 dark:border-slate-800 dark:hover:bg-slate-900 dark:aria-pressed:border-blue-600 dark:aria-pressed:bg-blue-950/50"
                            onClick={() => { setPaymentId(item.id); setPaymentForm(null); }}>
                            <span className="block break-words text-sm font-semibold">{item.concept}</span>
                            <span className="text-xs text-slate-600 dark:text-slate-400">{formatOfferPrice(item.amount)} · {paymentStatusLabels[getPaymentStatus(item)]}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="text-sm text-slate-600 dark:text-slate-400">Aún no hay cobros registrados.</p>}
                </section>
                {paymentForm ? <PaymentForm key={paymentForm} initial={paymentForm === 'edit' ? payment : undefined} busy={busy}
                  onSave={paymentForm === 'edit' ? editPayment : addPayment} onCancel={() => setPaymentForm(null)} />
                  : payment ? <div className={panelClass}>
                    <ContractPaymentPanel key={payment.id} payment={payment} vaultDocs={vaultDocs} companyNit={companyNit} userId={workspace.userId} busy={busy} onOpenVault={onOpenVault}
                      onEdit={() => setPaymentForm('edit')} onUpdate={updatePayment} />
                  </div> : selected.payments.length > 0 && <p className="pt-3 text-sm text-slate-600 dark:text-slate-400">Selecciona un cobro para ver sus soportes y fechas.</p>}
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-bold">Mis contratos</h3>
                <button type="button" className={primaryClass} onClick={() => { setError(''); setEditing('new'); }}><Plus className="h-4 w-4" /> Nuevo contrato</button>
              </div>
              {workspace.records.length ? <ul className="grid gap-3 sm:grid-cols-2">
                {workspace.records.map(item => (
                  <li key={item.id}>
                    <button type="button" onClick={() => { setContractId(item.id); setPaymentId(item.payments[0]?.id ?? ''); }}
                      className="w-full space-y-1 rounded-xl border border-slate-200 p-4 text-left hover:border-blue-400 hover:bg-blue-50 dark:border-slate-800 dark:hover:border-blue-600 dark:hover:bg-blue-950/30">
                      <span className="block break-words text-xs font-semibold text-blue-700 dark:text-blue-300">{item.reference} · {item.entity}</span>
                      <span className="block break-words font-semibold">{item.title}</span>
                      <span className="block text-xs text-slate-600 dark:text-slate-400">{item.payments.length} {item.payments.length === 1 ? 'cobro' : 'cobros'}</span>
                    </button>
                  </li>
                ))}
              </ul> : <p className={panelClass + ' text-sm text-slate-600 dark:text-slate-400'}>Registra un contrato para preparar sus cobros y seguir cada factura hasta el pago.</p>}
            </>
          ))}
        </div>
      </div>
    </div>
  );
}
