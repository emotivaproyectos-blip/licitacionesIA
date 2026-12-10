const processesDataset = 'p6dx-8zbt';
const offerDatasets = ['wi7w-2nvm', 'b28v-edj8'];
const firstYear = '2023';
const sampleSize = 30;
const offerGroupLimit = 5000;
const processIdPattern = /^CO1\.(?:REQ|BDOS)\.\d+$/;

interface SecopProcess {
  id_del_proceso: string;
  id_del_portafolio?: string;
  referencia_del_proceso?: string;
  nombre_del_procedimiento?: string;
  nit_entidad?: string;
  codigo_entidad?: string;
  entidad?: string;
  modalidad_de_contratacion?: string;
  codigo_principal_de_categoria?: string;
  fecha_adjudicacion?: string;
  precio_base?: string;
  valor_total_adjudicacion?: string;
  urlproceso?: { url?: string } | string;
}

interface SecopOffer {
  id_del_proceso_de_compra: string;
  nit_del_proveedor?: string;
  c_digo_proveedor?: string;
}

export interface HistoricalTender {
  id: string;
  reference: string;
  title: string;
  awardedAt: string;
  budget: number | null;
  awardedValue: number | null;
  discount: number | null;
  bidders: number | null;
  url: string;
}

export interface TenderHistory {
  entity: string;
  modality: string;
  family: string;
  firstYear: string;
  processes: HistoricalTender[];
  bidderSampleSize: number;
  priceSampleSize: number;
  medianBidders: number | null;
  singleBidderShare: number | null;
  medianDiscount: number | null;
  offersUnavailable: boolean;
}

const requestCache = new Map<string, { expires: number; request: Promise<TenderHistory | null> }>();

export const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

export async function querySecop<T>(dataset: string, params: Record<string, string>): Promise<T[]> {
  const response = await fetch(`https://www.datos.gov.co/resource/${dataset}.json?${new URLSearchParams(params)}`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Datos Abiertos respondió con HTTP ${response.status}`);
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error('Datos Abiertos devolvió una respuesta inesperada');
  return rows as T[];
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}

function getMoney(value?: string): number | null {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function getBidderId(value?: string): string | undefined {
  const id = String(value ?? '').replace(/[.\s-]/g, '');
  return /^\d{4,18}$/.test(id) && /[1-9]/.test(id) ? id : undefined;
}

function countBidders(offers: SecopOffer[]): number | null {
  if (!offers.length) return null;
  const identities = offers.map(offer => ({ nit: getBidderId(offer.nit_del_proveedor), code: getBidderId(offer.c_digo_proveedor) }));
  const nitByCode = new Map(identities.flatMap(({ code, nit }) => code && nit ? [[code, nit] as const] : []));
  const unique = new Set<string>();
  for (const { nit, code } of identities) {
    if (!nit && !code) return null;
    const identifiedNit = nit ?? (code && nitByCode.get(code));
    unique.add(identifiedNit ? `nit:${identifiedNit}` : `code:${code}`);
  }
  return unique.size;
}

function getProcessUrl(process: SecopProcess): string {
  const raw = typeof process.urlproceso === 'string' ? process.urlproceso : process.urlproceso?.url;
  const notice = raw?.match(/noticeUID=(CO1\.NTC\.\d+)(?:&|$)/i)?.[1];
  if (notice) return `https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=${notice}`;
  return `https://www.datos.gov.co/d/${processesDataset}?q=${encodeURIComponent(process.id_del_proceso)}`;
}

export function summarizeTenderHistory(processes: SecopProcess[], offers: SecopOffer[]) {
  const offersByProcess = new Map<string, SecopOffer[]>();
  for (const offer of offers) {
    const group = offersByProcess.get(offer.id_del_proceso_de_compra) ?? [];
    group.push(offer);
    offersByProcess.set(offer.id_del_proceso_de_compra, group);
  }

  const rows = new Map<string, HistoricalTender>();
  for (const process of processes) {
    const key = process.id_del_portafolio || process.id_del_proceso;
    if (!processIdPattern.test(process.id_del_proceso) || rows.has(key)) continue;
    const budget = getMoney(process.precio_base);
    const awardedValue = getMoney(process.valor_total_adjudicacion);
    const bidders = countBidders(offersByProcess.get(key) ?? []);
    rows.set(key, {
      id: process.id_del_proceso,
      reference: process.referencia_del_proceso || process.id_del_proceso,
      title: process.nombre_del_procedimiento || '',
      awardedAt: process.fecha_adjudicacion?.slice(0, 10) || '',
      budget,
      awardedValue,
      bidders,
      discount: budget !== null && awardedValue !== null ? (budget - awardedValue) / budget : null,
      url: getProcessUrl(process),
    });
  }

  const comparableProcesses = [...rows.values()];
  const bidderCounts = comparableProcesses.flatMap(row => row.bidders === null ? [] : [row.bidders]);
  const discounts = comparableProcesses.flatMap(row => row.discount === null ? [] : [row.discount]);
  return {
    processes: comparableProcesses,
    bidderSampleSize: bidderCounts.length,
    priceSampleSize: discounts.length,
    medianBidders: median(bidderCounts),
    singleBidderShare: bidderCounts.length ? bidderCounts.filter(count => count === 1).length / bidderCounts.length : null,
    medianDiscount: median(discounts),
  };
}

async function loadTenderHistory(id: string): Promise<TenderHistory | null> {
  const [target] = await querySecop<SecopProcess>(processesDataset, {
    $select: 'id_del_proceso,id_del_portafolio,nit_entidad,codigo_entidad,entidad,modalidad_de_contratacion,codigo_principal_de_categoria',
    $where: `${id.startsWith('CO1.BDOS.') ? 'id_del_portafolio' : 'id_del_proceso'} = ${literal(id)}`,
    $limit: '1',
  });
  const family = target?.codigo_principal_de_categoria?.match(/^(?:V1\.)?(\d{4})\d{4}$/i)?.[1];
  const modality = target?.modalidad_de_contratacion;
  const entityFilter = target?.nit_entidad ? `nit_entidad = ${literal(target.nit_entidad)}`
    : target?.codigo_entidad ? `codigo_entidad = ${literal(target.codigo_entidad)}` : null;
  if (!family || !modality || !entityFilter) return null;

  const processes = await querySecop<SecopProcess>(processesDataset, {
    $select: 'id_del_proceso,id_del_portafolio,referencia_del_proceso,nombre_del_procedimiento,fecha_adjudicacion,precio_base,valor_total_adjudicacion,urlproceso',
    $where: `${entityFilter} AND modalidad_de_contratacion = ${literal(modality)} AND adjudicado = 'Si' AND fecha_adjudicacion >= '${firstYear}-01-01T00:00:00' AND id_del_proceso != ${literal(target.id_del_proceso)} AND (codigo_principal_de_categoria LIKE 'V1.${family}%' OR codigo_principal_de_categoria LIKE '${family}%')`,
    $order: 'fecha_adjudicacion DESC,id_del_proceso ASC',
    $limit: String(sampleSize),
  });

  const ids = [...new Set(processes.map(process => process.id_del_portafolio || process.id_del_proceso))]
    .filter(id => id !== target.id_del_portafolio && processIdPattern.test(id));
  const fields = 'id_del_proceso_de_compra,nit_del_proveedor,c_digo_proveedor';
  const offerResults = ids.length ? await Promise.allSettled(offerDatasets.map(dataset => querySecop<SecopOffer>(dataset, {
    $select: fields,
    $group: fields,
    $where: `id_del_proceso_de_compra in (${ids.map(literal).join(',')})`,
    $limit: String(offerGroupLimit),
  }))) : [];

  const offersUnavailable = offerResults.some(result => result.status === 'rejected' || result.value.length === offerGroupLimit);
  const offers = offersUnavailable ? [] : offerResults.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  return {
    entity: target.entidad || 'Entidad contratante',
    modality,
    family,
    firstYear,
    offersUnavailable,
    ...summarizeTenderHistory(processes.filter(process => !target.id_del_portafolio || process.id_del_portafolio !== target.id_del_portafolio), offers),
  };
}

export function fetchTenderHistory(id: string): Promise<TenderHistory | null> {
  if (!processIdPattern.test(id)) return Promise.resolve(null);
  const cached = requestCache.get(id);
  if (cached && cached.expires > Date.now()) return cached.request;
  if (requestCache.size >= 60) {
    const oldest = requestCache.keys().next().value;
    if (oldest !== undefined) requestCache.delete(oldest);
  }

  const request = loadTenderHistory(id).then(result => {
    if (result?.offersUnavailable && requestCache.get(id)?.request === request) requestCache.delete(id);
    return result;
  }).catch(error => {
    if (requestCache.get(id)?.request === request) requestCache.delete(id);
    throw error;
  });
  requestCache.set(id, { expires: Date.now() + 15 * 60 * 1000, request });
  return request;
}
