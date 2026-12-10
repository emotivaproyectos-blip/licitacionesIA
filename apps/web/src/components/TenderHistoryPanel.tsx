import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { formatOfferPrice } from '../services/offerPricing';
import { fetchTenderHistory, type TenderHistory } from '../services/tenderHistory';

const percent = new Intl.NumberFormat('es-CO', { style: 'percent', maximumFractionDigits: 1 });
const count = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 1 });

type HistoryState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: TenderHistory | null };

export function TenderHistoryPanel({ processId }: { processId: string }) {
  const [state, setState] = useState<HistoryState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    fetchTenderHistory(processId).then(data => {
      if (active) setState({ status: 'ready', data });
    }).catch(() => {
      if (active) setState({ status: 'error' });
    });
    return () => { active = false; };
  }, [processId, attempt]);

  const retry = () => {
    setState({ status: 'loading' });
    setAttempt(value => value + 1);
  };

  if (state.status === 'loading') return <p role="status" className="text-sm text-slate-500">Consultando adjudicaciones y ofertas en SECOP II…</p>;
  if (state.status === 'error') return (
    <p role="status" className="text-sm text-slate-600 dark:text-slate-300">
      No pudimos consultar el histórico de SECOP II.{' '}
      <button type="button" onClick={retry} className="font-semibold text-blue-700 underline dark:text-blue-300">Reintentar</button>
    </p>
  );
  const data = state.data;
  if (!data) return <p className="text-sm text-slate-500">SECOP II no tiene datos suficientes de entidad, modalidad y rubro para comparar este proceso.</p>;

  return (
    <section className="space-y-3" aria-label="Histórico de adjudicaciones">
      <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        {data.entity} · {data.modality} · familia UNSPSC {data.family}. Hasta 30 adjudicaciones recientes desde {data.firstYear}.
      </p>
      {data.processes.length === 0 ? <p className="text-sm text-slate-500">No encontramos procesos adjudicados con esos criterios.</p> : (
        <>
          <dl className="grid gap-2 sm:grid-cols-3">
            {[
              ['Mediana de oferentes', data.medianBidders === null ? 'Sin datos' : count.format(data.medianBidders), data.bidderSampleSize],
              ['Con un solo oferente', data.singleBidderShare === null ? 'Sin datos' : percent.format(data.singleBidderShare), data.bidderSampleSize],
              ['Rebaja mediana', data.medianDiscount === null ? 'Sin datos' : percent.format(data.medianDiscount), data.priceSampleSize],
            ].map(([label, value, size]) => (
              <div key={label} className="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-700 dark:bg-slate-900">
                <dt className="text-xs text-slate-600 dark:text-slate-300">{label}</dt>
                <dd className="font-semibold text-slate-900 dark:text-slate-100">{value}</dd>
                <dd className="text-[11px] text-slate-500 dark:text-slate-400">{size} de {data.processes.length} con datos</dd>
              </div>
            ))}
          </dl>
          {data.offersUnavailable && (
            <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
              El conjunto de ofertas no está disponible en este momento.{' '}
              <button type="button" onClick={retry} className="font-semibold underline">Reintentar</button>
            </p>
          )}
          <details className="rounded-xl border border-slate-200 p-2.5 dark:border-slate-700">
            <summary className="cursor-pointer text-xs font-semibold">
              Ver {data.processes.length} {data.processes.length === 1 ? 'proceso comparable' : 'procesos comparables'}
            </summary>
            <div className="mt-2 max-h-72 overflow-auto">
              <table className="w-full min-w-[35rem] text-left text-xs">
                <thead className="text-slate-500 dark:text-slate-400">
                  <tr className="border-b border-slate-200 dark:border-slate-700">
                    <th scope="col" className="p-2">Proceso oficial</th>
                    <th scope="col" className="p-2">Presupuesto</th>
                    <th scope="col" className="p-2">Adjudicado</th>
                    <th scope="col" className="p-2">Oferentes</th>
                    <th scope="col" className="p-2">Rebaja</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                  {data.processes.map(row => (
                    <tr key={row.id}>
                      <th scope="row" className="p-2 font-normal" title={row.title}>
                        <a href={row.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-blue-700 hover:underline dark:text-blue-300">
                          {row.reference} <ExternalLink aria-hidden="true" className="h-3 w-3 shrink-0" />
                        </a>
                        <span className="block text-[11px] text-slate-500 dark:text-slate-400">{row.awardedAt}</span>
                      </th>
                      <td className="whitespace-nowrap p-2">{row.budget === null ? '—' : formatOfferPrice(row.budget)}</td>
                      <td className="whitespace-nowrap p-2">{row.awardedValue === null ? '—' : formatOfferPrice(row.awardedValue)}</td>
                      <td className="p-2">{row.bidders ?? '—'}</td>
                      <td className="p-2">{row.discount === null ? '—' : percent.format(row.discount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">La rebaja se calcula frente al presupuesto oficial de cada proceso. Los valores negativos indican adjudicaciones por encima del presupuesto registrado.</p>
        </>
      )}
    </section>
  );
}
