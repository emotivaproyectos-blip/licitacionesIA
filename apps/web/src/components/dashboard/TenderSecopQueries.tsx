import { useEffect, useRef, useState } from 'react';
import { fetchSecopTenderFacts, type SecopTenderFacts, type TenderDTO } from '../../services/api';

type Fact = 'closingDate' | 'budgetCop';

const closeDateFormat = new Intl.DateTimeFormat('es-CO', { dateStyle: 'long', timeZone: 'America/Bogota' });
const closeTimeFormat = new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' });
const copFormat = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });

function formatClosingDate(value: string | null): string {
  if (!value) return 'SECOP no publica una fecha de cierre para este proceso.';

  // Las fechas sin zona de Datos Abiertos representan la hora local de Colombia.
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const date = new Date(isDateOnly ? value + 'T00:00:00-05:00' : hasOffset ? value : value + '-05:00');
  if (Number.isNaN(date.getTime())) return 'SECOP no publica una fecha de cierre válida para este proceso.';

  const day = closeDateFormat.format(date);
  return isDateOnly || /T00:00:00(?:\.0+)?$/.test(value)
    ? day
    : day + ' a las ' + closeTimeFormat.format(date) + ' (hora de Colombia)';
}

export function TenderSecopQueries({ tender }: { tender: Pick<TenderDTO, 'secop_id' | 'source_platform'> }) {
  const [fact, setFact] = useState<Fact | null>(null);
  const [data, setData] = useState<SecopTenderFacts | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function consult(selected: Fact) {
    setFact(selected);
    if (data || request.current) return;

    setFailed(false);
    const controller = new AbortController();
    request.current = controller;
    try {
      const facts = await fetchSecopTenderFacts(tender, controller.signal);
      if (!controller.signal.aborted) setData(facts);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  return (
    <section aria-label="Consultas de datos de SECOP" className="space-y-3 rounded-xl border border-slate-200 p-4 text-sm dark:border-slate-800">
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-pressed={fact === 'closingDate'} onClick={() => void consult('closingDate')}
          className="rounded-lg border border-blue-200 px-3 py-2 font-semibold text-blue-700 aria-pressed:bg-blue-100 dark:border-blue-800 dark:text-blue-300 dark:aria-pressed:bg-blue-950">
          Consultar fecha de cierre
        </button>
        <button type="button" aria-pressed={fact === 'budgetCop'} onClick={() => void consult('budgetCop')}
          className="rounded-lg border border-blue-200 px-3 py-2 font-semibold text-blue-700 aria-pressed:bg-blue-100 dark:border-blue-800 dark:text-blue-300 dark:aria-pressed:bg-blue-950">
          Consultar presupuesto
        </button>
      </div>
      {fact && (
        <div role="status" className="space-y-1 rounded-lg bg-slate-50 p-3 text-slate-900 dark:bg-slate-800 dark:text-slate-100">
          {failed ? <p>No se pudo consultar SECOP. Vuelve a seleccionar la consulta para reintentar.</p> : !data ? (
            <p>Consultando el registro oficial de SECOP…</p>
          ) : (
            <>
              <p className="font-semibold">{fact === 'closingDate' ? 'Fecha de cierre' : 'Presupuesto oficial'}</p>
              <p>{fact === 'closingDate' ? formatClosingDate(data.closingDate) : data.budgetCop === null
                ? 'SECOP no publica un presupuesto para este proceso.'
                : '$' + copFormat.format(data.budgetCop) + ' COP'}</p>
              <p className="text-xs text-slate-600 dark:text-slate-300">Fuente: SECOP · Datos Abiertos Colombia</p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
