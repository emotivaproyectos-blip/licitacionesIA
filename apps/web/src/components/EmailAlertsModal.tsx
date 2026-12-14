import { useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { loadDigestSettings, saveDigestSettings, type DigestResult } from '../services/emailAlertsService';

const departments = [
  'Amazonas', 'Antioquia', 'Arauca', 'Atlántico', 'Bogotá D.C.', 'Bolívar', 'Boyacá', 'Caldas', 'Caquetá',
  'Casanare', 'Cauca', 'Cesar', 'Chocó', 'Córdoba', 'Cundinamarca', 'Guainía', 'Guaviare', 'Huila',
  'La Guajira', 'Magdalena', 'Meta', 'Nariño', 'Norte de Santander', 'Putumayo', 'Quindío', 'Risaralda',
  'San Andrés y Providencia', 'Santander', 'Sucre', 'Tolima', 'Valle del Cauca', 'Vaupés', 'Vichada',
];

const statuses: Record<DigestResult['status'], string> = {
  sent: 'Aceptado por el proveedor de correo', no_matches: 'Sin invitaciones', pending: 'Pendiente de confirmación', failed: 'Envío sin confirmar',
};

const inputClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  organizationId?: string;
  canManage: boolean;
  accountId: string;
  accountEmail?: string;
  profileCodes: string[];
  profileDepartment?: string;
}

function DigestSettings({ organizationId, accountId, accountEmail, profileCodes, profileDepartment }:
  Pick<Props, 'accountId' | 'accountEmail' | 'profileCodes' | 'profileDepartment'> & { organizationId: string }) {
  const [enabled, setEnabled] = useState(false);
  const [selectedDepartments, setDepartments] = useState<string[]>(() =>
    profileDepartment && departments.includes(profileDepartment) ? [profileDepartment] : []);
  const [codesText, setCodesText] = useState(() => profileCodes.join(', '));
  const [previousRecipient, setPreviousRecipient] = useState<string>();
  const [history, setHistory] = useState<DigestResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void loadDigestSettings(organizationId).then(({ preferences, history }) => {
      if (!current) return;
      if (preferences) {
        setEnabled(preferences.enabled);
        setDepartments(preferences.departments);
        setCodesText(preferences.unspsc_codes.join(', '));
        setPreviousRecipient(preferences.recipient_user_id);
      }
      setHistory(history);
    }).catch(() => {
      if (!current) return;
      setLoadFailed(true);
      setError('No se pudo cargar la configuración de alertas. Vuelve a abrir esta pantalla para reintentar.');
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [organizationId]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage('');
    setError('');
    const codes = [...new Set(codesText.trim().split(/[\s,]+/).filter(Boolean))];
    if (!selectedDepartments.length || !codes.length || codes.length > 100 || codes.some(code => !/^(?:[0-9]{2}){1,4}$/.test(code) || /^0+$/.test(code))) {
      setError('Selecciona al menos un departamento e introduce hasta 100 códigos UNSPSC de 2, 4, 6 u 8 dígitos.');
      return;
    }
    setSaving(true);
    try {
      await saveDigestSettings(organizationId, {
        recipient_user_id: accountId, enabled, departments: selectedDepartments, unspsc_codes: codes,
      });
      setCodesText(codes.join(', '));
      setPreviousRecipient(accountId);
      setMessage(enabled ? 'Preferencias guardadas. Las alertas están habilitadas para tu empresa.' : 'Alertas en pausa.');
    } catch {
      setError('No se pudieron guardar tus preferencias. Inténtalo de nuevo.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      {loading && <p role="status" className="text-sm">Cargando preferencias…</p>}
      {!loading && !loadFailed && (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={saving} className="space-y-4 disabled:opacity-60">
            <label className="flex items-center gap-3 rounded-lg border border-slate-200 px-3 py-3 text-sm font-medium dark:border-slate-700">
              <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
              Enviar el resumen diario de mínima cuantía
            </label>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              El resumen se prepara todos los días a las 6:30 a. m. de Colombia. Al guardar, <strong>{accountEmail}</strong> queda como destinatario para los días con coincidencias.
            </p>
            {previousRecipient && previousRecipient !== accountId && (
              <p className="text-sm text-slate-600 dark:text-slate-300">El resumen está asignado a otra cuenta administradora. Al guardar, se asignará a tu cuenta.</p>
            )}

            <div className="space-y-2">
              <label htmlFor="alert-departments" className="block text-sm font-medium">Departamentos</label>
              <select id="alert-departments" className={inputClass} value="" onChange={event => {
                const department = event.target.value;
                if (department) setDepartments(previous => [...previous, department]);
              }}>
                <option value="">Agregar un departamento</option>
                {departments.filter(item => !selectedDepartments.includes(item)).map(item => <option key={item}>{item}</option>)}
              </select>
              <ul className="flex flex-wrap gap-2">
                {selectedDepartments.map(item => (
                  <li key={item}>
                    <button type="button" aria-label={`Quitar ${item}`} className="flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-1 text-xs text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300"
                      onClick={() => setDepartments(previous => previous.filter(department => department !== item))}>
                      {item} <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>

            <div className="space-y-1">
              <label htmlFor="alert-unspsc" className="block text-sm font-medium">Rubros UNSPSC</label>
              <textarea id="alert-unspsc" className={inputClass} rows={2} maxLength={1000} value={codesText}
                onChange={event => setCodesText(event.target.value)} placeholder="72101500, 81111500" aria-describedby="alert-unspsc-hint" />
              <p id="alert-unspsc-hint" className="text-xs text-slate-500 dark:text-slate-400">Separa los códigos con comas. Puedes usar el código completo o el prefijo de segmento, familia o clase.</p>
            </div>
          </fieldset>
          <button type="submit" disabled={saving || !accountEmail} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60">
            {saving ? 'Guardando…' : 'Guardar preferencias'}
          </button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
      {message && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{message}</p>}
      {!loading && !loadFailed && (
        <section aria-labelledby="alert-history" className="border-t border-slate-200 pt-4 dark:border-slate-700">
          <h3 id="alert-history" className="mb-2 text-sm font-semibold">Historial de resúmenes</h3>
          {history.length ? (
            <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-700">
              {history.map(item => (
                <li key={item.digest_date} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                  <time dateTime={item.digest_date}>{item.digest_date.split('-').reverse().join('/')}</time>
                  <span>{statuses[item.status]} · {item.match_count} {item.match_count === 1 ? 'coincidencia' : 'coincidencias'}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-500 dark:text-slate-400">Todavía no hay resúmenes registrados.</p>}
        </section>
      )}
    </div>
  );
}

export function EmailAlertsModal({ isOpen, onClose, organizationId, canManage, ...account }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (isOpen) dialog.current?.showModal();
    else dialog.current?.close();
  }, [isOpen]);

  return (
    <dialog ref={dialog} onCancel={event => { event.preventDefault(); onClose(); }} aria-labelledby="digest-title"
      className="m-auto w-[calc(100%-2rem)] max-w-xl rounded-2xl bg-white text-slate-900 shadow-xl backdrop:bg-slate-950/60 dark:bg-slate-900 dark:text-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-700">
        <h2 id="digest-title" className="text-lg font-semibold">Alertas de mínima cuantía</h2>
        <button type="button" onClick={onClose} aria-label="Cerrar alertas" className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800"><X className="h-5 w-5" /></button>
      </div>
      <div className="p-5">
        {isOpen && (organizationId && canManage
          ? <DigestSettings key={`${organizationId}:${account.accountId}`} organizationId={organizationId} {...account} />
          : <p className="text-sm">El propietario o administrador de la empresa puede configurar las alertas cuando la cuenta esté vinculada a la organización.</p>)}
      </div>
    </dialog>
  );
}
