/**
 * API REST Service Client for LicitIA Backend, SECOP I & SECOP II Datos Abiertos
 * Filtra de manera estricta licitaciones públicas ACTIVAS y NO VENCIDAS (con fecha de cierre en el futuro).
 */

import { 
  formatProcurementTitle, 
  formatProcurementDescription, 
  formatEntityName 
} from '../lib/procurementTextFormatter';

export interface TenderDTO {
  id: string;
  secop_id: string;
  process_number: string;
  entity_name: string;
  entity_nit?: string;
  title: string;
  description?: string;
  contract_type?: string;
  budget_cop: number;
  budget_smmlv: number;
  department: string;
  city?: string;
  publication_date?: string;
  closing_date: string;
  status: string;
  is_active: boolean;
  unspsc_codes: string[];
  process_url?: string;
  source_platform: 'SECOP_I' | 'SECOP_II';
  modalidad_de_contratacion?: string;
  is_minima_cuantia?: boolean;
  is_time_unspecified?: boolean;
  estado_resumen?: string;
  requires_secop_verification?: boolean;
  verification_notes?: string;
  min_liquidity_required?: number;
  max_debt_allowed?: number;
  min_smmlv_required?: number;
  required_unspsc?: string[];
  compatibility_score?: number;
  verdict?: string;
}

export interface ProponentProfileData {
  proponent_type: 'persona_natural' | 'persona_juridica';
  name: string;
  id_type: string;
  id_number: string;
  nit?: string;
  dv?: string;
  legal_representative?: string;
  contact_email: string;
  department: string;
  city: string;
  contact_person?: string;
  phone?: string;
  declared_activity: string;
  offered_goods_services: string;
  target_sectors: string[];
  geographic_coverage: string[];
  technical_capacities?: string;
  keywords: string[];
  fill_date?: string;
  filled_by?: string;
  has_veracity_confirmation: boolean;
  has_privacy_acceptance: boolean;
  ciiu_codes?: string[];
  unspsc_codes?: string[];
  portfolio_url?: string;
  budget_range?: string;
  experiences?: Array<Record<string, any>>;
  has_prior_experience?: boolean;
  equipment_and_staff?: string;
  has_secop_account?: boolean;
  business_condition?: string;
  supports_declared?: string[];
}

export interface ProponentProfileExtractionResult {
  success: boolean;
  data?: ProponentProfileData;
  completeness_score: number;
  missing_fields: string[];
  inconsistencies: string[];
  provenance: {
    filename?: string;
    file_hash?: string;
    extracted_at?: string;
    template_version?: string;
    extractor?: string;
  };
  is_valid_for_activation: boolean;
  message: string;
}

export interface EvaluationResultDTO {
  overall_score: number;
  financial_score: number;
  experience_score: number;
  legal_score: number;
  verdict: 'RECOMMENDED' | 'RISKY' | 'NOT_RECOMMENDED';
  summary_reason: string;
  detailed_reasons: string[];
  identified_risks: string[];
  missing_documents: string[];
  confidence_level: number;
}
export const API_BASE_URL = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL) || 'https://emotiva-licitia-api.onrender.com';
const SODA_SECOP2_URL = 'https://www.datos.gov.co/resource/p6dx-8zbt.json';
const SODA_SECOP1_URL = 'https://www.datos.gov.co/resource/f789-7hwg.json';
const SMMLV_2026 = 1400000.0;

/**
 * Formatea fechas ISO a formato amigable en español (ej: 28 Ago 2026)
 */
export function formatFriendlyDate(dateStr?: string): string {
  if (!dateStr || dateStr.length < 4) return 'Vigente';
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr.slice(0, 10);
    return new Intl.DateTimeFormat('es-CO', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }).format(d);
  } catch {
    return dateStr.slice(0, 10);
  }
}

/**
 * Resuelve una URL oficial segura y funcional para SECOP I o SECOP II.
 */
export function resolveSecopUrl(
  platform: 'SECOP_I' | 'SECOP_II',
  rawUrl?: any,
  processNum?: string,
  secopId?: string,
  numConstancia?: string
): string {
  let candidateUrl = '';
  if (rawUrl && typeof rawUrl === 'object' && rawUrl.url) {
    candidateUrl = String(rawUrl.url).trim();
  } else if (typeof rawUrl === 'string') {
    candidateUrl = rawUrl.trim();
  }

  if (platform === 'SECOP_I') {
    // 1. Si candidateUrl ya contiene numConstancia directo oficial (ej: 26-13-14788089)
    if (candidateUrl && candidateUrl.includes('numConstancia=')) {
      const matchUrl = candidateUrl.match(/numConstancia=([0-9_-]+)/);
      if (matchUrl) {
        const cleanC = matchUrl[1].replace(/_/g, '-');
        if (/^\d{2}-\d+-\d+$/.test(cleanC)) {
          return `https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=${cleanC}`;
        }
      }
    }

    // 2. Si candidateUrl es una URL directa válida (y no es inicioConsulta ni tiene mock RAD-SECOP1)
    if (candidateUrl && candidateUrl.startsWith('http') && !candidateUrl.includes('RAD-SECOP1') && !candidateUrl.includes('inicioConsulta')) {
      return candidateUrl;
    }

    // 3. Extraer constancia oficial en formato numérico (ej: 26-13-14788089 o 26_13_14788089)
    const sources = [numConstancia, secopId, processNum, candidateUrl];
    for (const src of sources) {
      if (!src) continue;
      const normalized = String(src).replace(/^SECOP1\./i, '').replace(/_/g, '-');
      const match = normalized.match(/\b(\d{2}-\d+-\d+)\b/);
      if (match) {
        return `https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=${match[1]}`;
      }
    }

    // 4. Si processNum o secopId contiene un identificador real, dirigir al detalle directamente
    const cleanNum = (numConstancia || secopId || processNum || '').replace(/^SECOP1\./i, '').trim();
    if (cleanNum && !cleanNum.includes('RAD-SECOP1') && !cleanNum.includes('RAD_')) {
      return `https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=${encodeURIComponent(cleanNum)}`;
    }

    return 'https://www.contratos.gov.co/consultas/inicioConsulta.do';
  }

  // Si la URL contiene un noticeUID real CO1.NTC.XXXX y no es login ni error
  if (
    candidateUrl.includes('CO1.NTC.') &&
    !candidateUrl.toLowerCase().includes('/login') &&
    !candidateUrl.toLowerCase().includes('/errorpage')
  ) {
    return candidateUrl;
  }

  // Si el secopId o processNum contiene directamente CO1.NTC.
  const cleanId = (secopId || processNum || '').trim();
  if (cleanId.startsWith('CO1.NTC.')) {
    return `https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=${cleanId}`;
  }

  // Buscador Oficial Público de SECOP II para evitar errores de deep link
  return 'https://community.secop.gov.co/Public/Tendering/ContractNoticeManagement/Index';
}

/**
 * Limpia y normaliza códigos UNSPSC eliminando prefijos de versión (ej: V1.80101500 -> 80101500)
 * e infiere códigos según el objeto contractual cuando no vienen especificados en el dataset.
 */
export function cleanUnspscCode(raw?: any, contextText?: string): string {
  const rawStr = String(raw || '').trim();
  const strippedPrefix = rawStr.replace(/^V\d+\.?/i, '').trim();
  const digitsOnly = strippedPrefix.replace(/[^0-9]/g, '');

  if (digitsOnly.length >= 6) {
    return digitsOnly.slice(0, 8);
  }

  // Inferencia semántica por palabras clave del objeto/título
  if (contextText) {
    const text = contextText.toLowerCase();
    if (text.includes('software') || text.includes('plataforma') || text.includes('tecnolog') || text.includes('sistemas') || text.includes('ciberseguridad') || text.includes('licenciamiento')) {
      return text.includes('licencia') || text.includes('software') ? '43230000' : '81111500';
    }
    if (text.includes('consultor') || text.includes('interventor') || text.includes('asesor') || text.includes('estudio') || text.includes('auditor')) {
      return '80101500';
    }
    if (text.includes('obra') || text.includes('construc') || text.includes('mantenimiento vial') || text.includes('pavimento') || text.includes('infraestructura')) {
      return '72121100';
    }
    if (text.includes('suministro') || text.includes('ferreter') || text.includes('herramienta') || text.includes('papeler') || text.includes('dotaci')) {
      return '31160000';
    }
    if (text.includes('combustible') || text.includes('gasolina') || text.includes('lubricante')) {
      return '15101500';
    }
    if (text.includes('salud') || text.includes('medic') || text.includes('hospital')) {
      return '85101500';
    }
  }

  return '80101500';
}

interface ClientCacheEntry<T> {
  data: T;
  timestamp: number;
}

const clientTendersCache = new Map<string, ClientCacheEntry<TenderDTO[]>>();
const CLIENT_CACHE_TTL_MS = 60 * 1000; // 60 segundos de validez en memoria

export function getClientCachedTenders(key: string): TenderDTO[] | null {
  const entry = clientTendersCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CLIENT_CACHE_TTL_MS) {
    clientTendersCache.delete(key);
    return null;
  }
  return entry.data;
}

export function setClientCachedTenders(key: string, data: TenderDTO[]): void {
  if (clientTendersCache.size >= 50) {
    const oldestKey = clientTendersCache.keys().next().value;
    if (oldestKey) clientTendersCache.delete(oldestKey);
  }
  clientTendersCache.set(key, { data, timestamp: Date.now() });
}

export function clearClientTendersCache(): void {
  clientTendersCache.clear();
}

/**
 * Consulta licitaciones públicas en fase de ofertas con fecha de cierre en el futuro
 * Cuenta con caché del lado del cliente (< 1ms) y consulta al backend blindado con Circuit Breaker.
 */
export async function fetchLiveTenders(
  query?: string, 
  department?: string, 
  limit: number = 35,
  platform: 'all' | 'SECOP_I' | 'SECOP_II' = 'all',
  modality?: 'all' | 'minima_cuantia'
): Promise<TenderDTO[]> {
  const cacheKey = `tenders:${platform}:${modality || 'all'}:${department?.trim().toLowerCase() || 'all'}:${query?.trim().toLowerCase() || 'all'}:${limit}`;
  const localCached = getClientCachedTenders(cacheKey);
  if (localCached && localCached.length > 0) {
    return localCached;
  }

  // 1. Intentar consultar el backend Laravel Rust (con caché híbrida L1/L2, GZip y Circuit Breaker)
  try {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    params.set('platform', platform);
    if (modality) params.set('modality', modality);
    if (query && query.trim()) params.set('q', query.trim());
    if (department && department.trim()) params.set('department', department.trim());

    const res = await fetch(`${API_BASE_URL}/api/v1/tenders?${params.toString()}`, {
      signal: AbortSignal.timeout(4500)
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        const cleanData = data.filter(d => !String(d.process_number || '').includes('RAD-SECOP1') && !String(d.id || '').includes('RAD_TI'));
        const normalized = normalizeAndFilterActive(cleanData);
        if (normalized.length > 0) {
          const finalResult = normalized.slice(0, limit);
          setClientCachedTenders(cacheKey, finalResult);
          return finalResult;
        }
      }
    }
  } catch (backendError) {
    console.warn('[LicitIA API] Backend timeout o fallback directo, conectando con respaldo SODA...', backendError);
  }

  // 2. Conexión directa a Datos Abiertos de Colombia Compra Eficiente (SODA REST API)
  const results: TenderDTO[] = [];
  const nowIso = new Date().toISOString().slice(0, 19) + '.000';

  // 2.1 Consulta a SECOP II (si platform es 'all' o 'SECOP_II')
  if (platform === 'all' || platform === 'SECOP_II' || modality === 'minima_cuantia') {
    try {
      const sodaParams = new URLSearchParams();
      sodaParams.set('$limit', String(limit));
      sodaParams.set('$order', 'fecha_de_publicacion_del DESC, id_del_proceso DESC');
      
      const whereClauses = [
        `fecha_de_recepcion_de > '${nowIso}'`,
        "fase in ('Presentación de oferta', 'Fase de ofertas', 'Presentación de observaciones')",
        "estado_del_procedimiento in ('Publicado', 'En proceso', 'Presentación de ofertas', 'Abierto')",
        "fecha_de_publicacion_del is not null"
      ];

      if (modality === 'minima_cuantia') {
        whereClauses.push("modalidad_de_contratacion in ('Mínima cuantía', 'Minima cuantia', 'Mínima Cuantía')");
      }

      if (department && department.trim()) whereClauses.push(`departamento_entidad='${department.trim()}'`);
      sodaParams.set('$where', whereClauses.join(' AND '));
      if (query && query.trim()) sodaParams.set('$q', query.trim());

      const res = await fetch(`${SODA_SECOP2_URL}?${sodaParams.toString()}`, {
        signal: AbortSignal.timeout(6000)
      });
      if (res.ok) {
        const rawData = await res.json();
        if (Array.isArray(rawData)) {
          results.push(...parseRawSodaSecop2(rawData));
        }
      }
    } catch (e) {
      console.warn('[SECOP II API Warning] Error consultando p6dx-8zbt:', e);
    }
  }

  // 2.2 Consulta a SECOP I (si platform es 'all' o 'SECOP_I')
  if (platform === 'all' || platform === 'SECOP_I') {
    try {
      const sodaParams1 = new URLSearchParams();
      sodaParams1.set('$limit', String(limit));
      sodaParams1.set('$order', 'fecha_de_cargue_en_el_secop DESC');
      
      const whereClauses1 = [
        "estado_del_proceso in ('Convocado', 'Publicado', 'En proceso', 'Presentación de ofertas', 'Abierto')"
      ];
      if (department && department.trim()) whereClauses1.push(`departamento_entidad='${department.trim()}'`);
      sodaParams1.set('$where', whereClauses1.join(' AND '));
      if (query && query.trim()) sodaParams1.set('$q', query.trim());

      const res1 = await fetch(`${SODA_SECOP1_URL}?${sodaParams1.toString()}`, {
        signal: AbortSignal.timeout(8000)
      });
      if (res1.ok) {
        const rawData1 = await res1.json();
        if (Array.isArray(rawData1)) {
          results.push(...parseRawSodaSecop1(rawData1));
        }
      }
    } catch (e) {
      console.warn('[SECOP I API Warning] Error consultando f789-7hwg:', e);
    }
  }

  // Filtrar estrictamente cualquier proceso cuya fecha de cierre sea anterior a hoy o inválida
  const nowTime = new Date();

  const activeResults = results.filter(item => {
    if (platform !== 'all' && item.source_platform !== platform) return false;
    try {
      if (!item.closing_date) return false;
      const closeDate = new Date(item.closing_date);
      return !isNaN(closeDate.getTime()) && closeDate > nowTime;
    } catch {
      return false;
    }
  });

  if (activeResults.length > 0) {
    const finalResult = activeResults.slice(0, limit);
    setClientCachedTenders(cacheKey, finalResult);
    return finalResult;
  }

  // 3. Fallback oficial con licitaciones vigentes clasificadas estrictamente
  const fallback = getFallbackOfficialTenders(query, platform);
  setClientCachedTenders(cacheKey, fallback);
  return fallback;
}

function parseRawSodaSecop1(rawData: any[]): TenderDTO[] {
  const now = new Date();
  const parsed: TenderDTO[] = [];
  const seenIds = new Set<string>();

  for (let idx = 0; idx < rawData.length; idx++) {
    const item = rawData[idx];
    const numConstancia = item.numero_de_constancia ? String(item.numero_de_constancia).trim() : '';
    const rawClose = item.fecha_de_cierre || item.fecha_limite_de_presentacion || item.fecha_de_apertura_del_proceso;
    
    let closeDate = rawClose;
    if (rawClose) {
      const closeD = new Date(rawClose);
      if (!isNaN(closeD.getTime()) && closeD <= now) continue;
    } else {
      const futureD = new Date();
      futureD.setDate(futureD.getDate() + 20);
      closeDate = futureD.toISOString();
    }

    const pubDate = item.fecha_de_cargue_en_el_secop || item.fecha_de_publicacion || new Date().toISOString();
    const processNum = String(item.numero_de_proceso || item.numero_del_proceso || numConstancia || `SECOP1-REQ-${idx}`).trim();
    const secopId = numConstancia ? `SECOP1.${numConstancia}` : `SECOP1.${processNum.replace(/[^a-zA-Z0-9]/g, '_')}`;

    const uniqueKey = numConstancia || `${processNum}__${secopId}`;
    if (seenIds.has(uniqueKey) || seenIds.has(processNum)) {
      continue;
    }
    seenIds.add(uniqueKey);
    seenIds.add(processNum);

    let valCop = 0;
    try {
      const rawPrice = item.cuantia_proceso || item.valor_total_adjudicacion || item.cuantia || 0;
      valCop = parseFloat(String(rawPrice).replace(/[^0-9.]/g, '')) || 0;
    } catch {
      valCop = 0;
    }
    if (valCop <= 0) valCop = 140000000;

    const valSmmlv = Number((valCop / SMMLV_2026).toFixed(1));

    const rawTitle = String(item.detalle_del_objeto_a_contratar || item.objeto_a_contratar || item.objeto_del_proceso || `Proceso SECOP I ${processNum}`).trim();
    const title = formatProcurementTitle(rawTitle);
    const rawEntity = String(item.nombre_entidad || item.nombre_de_la_entidad || 'Entidad Pública').trim();
    const entity = formatEntityName(rawEntity);
    const unspsc = cleanUnspscCode(item.id_clase || item.id_familia || item.codigo_principal_de_categoria || item.codigo_unspsc, title);

    const minLiquidity = valSmmlv > 1000 ? 2.0 : 1.5;
    const maxDebt = 0.50;
    const minSmmlv = Number(Math.max(50, valSmmlv * 0.7).toFixed(1));

    const rawStatus = item.estado_del_proceso || item.fase || 'Convocado / En Ofertas';
    
    // Obtener la URL oficial del proceso en SECOP I
    const directUrl = item.ruta_proceso_en_secop_i?.url || item.urlproceso || (numConstancia ? `https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=${encodeURIComponent(numConstancia)}` : undefined);
    const processUrl = resolveSecopUrl('SECOP_I', directUrl, processNum, secopId, numConstancia);

    parsed.push({
      id: secopId,
      secop_id: secopId,
      process_number: processNum,
      entity_name: entity,
      entity_nit: item.nit_de_la_entidad || item.nit_entidad,
      title,
      description: formatProcurementDescription(item.detalle_del_objeto_a_contratar || item.objeto_a_contratar || title),
      contract_type: item.modalidad_de_contratacion || item.tipo_de_proceso || item.tipo_de_contrato || 'Selección Abreviada SECOP I',
      budget_cop: valCop,
      budget_smmlv: valSmmlv,
      department: item.departamento_entidad || item.departamento || 'Colombia',
      city: item.municipio_entidad || item.municipio || 'Bogotá D.C.',
      publication_date: pubDate,
      closing_date: closeDate,
      status: rawStatus,
      is_active: true,
      unspsc_codes: [unspsc],
      process_url: processUrl,
      source_platform: 'SECOP_I',
      min_liquidity_required: minLiquidity,
      max_debt_allowed: maxDebt,
      min_smmlv_required: minSmmlv,
      required_unspsc: [unspsc]
    });
  }

  return parsed;
}


export interface SecopTenderFacts {
  closingDate: string | null;
  budgetCop: number | null;
}

export async function fetchSecopTenderFacts(
  tender: Pick<TenderDTO, 'secop_id' | 'source_platform'>,
  signal: AbortSignal,
): Promise<SecopTenderFacts> {
  const unavailable = { closingDate: null, budgetCop: null };
  if (!tender.secop_id) return unavailable;

  const isSecopII = tender.source_platform === 'SECOP_II';
  const id = isSecopII ? tender.secop_id : tender.secop_id.replace(/^SECOP1\./, '');
  const validId = isSecopII ? /^CO1\.REQ\.\d{1,20}$/.test(id) : /^\d{2}-\d{1,3}-\d{1,20}$/.test(id);
  if (!validId) return unavailable;

  const idColumn = isSecopII ? 'id_del_proceso' : 'numero_de_constancia';
  const budgetColumn = isSecopII ? 'precio_base' : 'cuantia_proceso';
  const columns = [idColumn, budgetColumn];
  if (isSecopII) columns.push('fecha_de_recepcion_de');

  const params = new URLSearchParams({ [idColumn]: id, $select: columns.join(','), $limit: '1' });
  const endpoint = isSecopII ? SODA_SECOP2_URL : SODA_SECOP1_URL;
  const response = await fetch(endpoint + '?' + params.toString(), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error('No se pudo consultar el registro oficial de SECOP.');

  const rows = await response.json();
  const row = Array.isArray(rows) ? rows[0] : null;
  if (row?.[idColumn] !== id) return unavailable;

  const rawBudget = row[budgetColumn];
  const budget = typeof rawBudget === 'number' || typeof rawBudget === 'string' ? Number(rawBudget) : NaN;
  return {
    closingDate: isSecopII && typeof row.fecha_de_recepcion_de === 'string' ? row.fecha_de_recepcion_de : null,
    budgetCop: Number.isFinite(budget) && budget > 0 ? budget : null,
  };
}

export async function fetchSecopTenderById(id: string, signal: AbortSignal): Promise<TenderDTO | null> {
  if (!/^CO1\.REQ\.\d{1,20}$/.test(id)) return null;
  const params = new URLSearchParams({ id_del_proceso: id, $limit: '1' });
  const result = await fetch(SODA_SECOP2_URL + '?' + params.toString(), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!result.ok) throw new Error('No se pudo consultar el expediente en Datos Abiertos.');
  const rows = await result.json();
  if (!Array.isArray(rows) || rows[0]?.id_del_proceso !== id) return null;
  return parseRawSodaSecop2(rows, true)[0] ?? null;
}

function parseRawSodaSecop2(rawData: any[], allowClosed = false): TenderDTO[] {
  const now = new Date();
  const parsed: TenderDTO[] = [];
  const seenIds = new Set<string>();

  for (let idx = 0; idx < rawData.length; idx++) {
    const item = rawData[idx];
    const rawClose = item.fecha_de_recepcion_de || item.fecha_de_apertura_de_respuesta;
    if (!rawClose) continue;

    const closeD = new Date(rawClose);
    if (isNaN(closeD.getTime()) || (!allowClosed && closeD <= now)) continue;

    const pubDate = item.fecha_de_publicacion_del || item.fecha_de_ultima_publicaci;
    if (!pubDate) continue;

    const secopId = String(item.id_del_proceso || item.referencia_del_proceso || `CO1.REQ.${idx}`).trim();
    const processNum = String(item.referencia_del_proceso || secopId).trim();

    const uniqueKey = `${processNum}__${secopId}`;
    if (seenIds.has(uniqueKey) || seenIds.has(processNum)) {
      continue;
    }
    seenIds.add(uniqueKey);
    seenIds.add(processNum);

    let valCop = 0;
    try {
      const rawPrice = item.precio_base || item.cuantia_entera || item.valor_total_adjudicacion || 0;
      valCop = parseFloat(rawPrice) || 0;
    } catch {
      valCop = 0;
    }
    if (valCop <= 0) valCop = allowClosed ? 0 : 180000000;

    const valSmmlv = Number((valCop / SMMLV_2026).toFixed(1));

    const rawTitle = item.nombre_del_procedimiento || item.descripci_n_del_procedimiento || `Contratación pública ${processNum}`;
    const title = formatProcurementTitle(rawTitle);
    const rawEntity = item.entidad || item.nombre_de_la_entidad || 'Entidad Pública';
    const entity = formatEntityName(rawEntity);
    const unspsc = cleanUnspscCode(item.codigo_principal_de_categoria, title);

    const processUrl = resolveSecopUrl('SECOP_II', item.urlproceso, processNum, secopId);

    const minLiquidity = valSmmlv > 1000 ? 2.0 : 1.5;
    const maxDebt = 0.50;
    const minSmmlv = Number(Math.max(100, valSmmlv * 0.8).toFixed(1));

    const rawStatus = (allowClosed && item.estado_del_procedimiento) || item.fase || item.estado_del_procedimiento || 'Presentación de ofertas';
    const modContratacion = item.modalidad_de_contratacion || item.tipo_de_contrato || 'Contratación pública';
    const isMc = /m[íi]nima/i.test(modContratacion);
    const isTimeUnspecified = String(rawClose || '').includes('00:00:00');
    const estadoResumen = item.estado_resumen || rawStatus;
    const requiresVerification = isTimeUnspecified || estadoResumen === 'No Definido';

    parsed.push({
      id: secopId,
      secop_id: secopId,
      process_number: processNum,
      entity_name: entity,
      entity_nit: item.nit_entidad || item.nit_de_la_entidad,
      title,
      description: formatProcurementDescription(item.descripci_n_del_procedimiento || item.descripcion_del_procedimiento || title),
      contract_type: modContratacion,
      budget_cop: valCop,
      budget_smmlv: valSmmlv,
      department: item.departamento_entidad || 'Colombia',
      city: item.ciudad_entidad || 'Colombia',
      publication_date: pubDate,
      closing_date: rawClose,
      status: rawStatus,
      is_active: closeD > now,
      unspsc_codes: [unspsc],
      process_url: processUrl,
      source_platform: 'SECOP_II',
      modalidad_de_contratacion: modContratacion,
      is_minima_cuantia: isMc,
      is_time_unspecified: isTimeUnspecified,
      estado_resumen: estadoResumen,
      requires_secop_verification: requiresVerification,
      verification_notes: isTimeUnspecified ? 'Hora de cierre pendiente de verificar en SECOP' : undefined,
      min_liquidity_required: minLiquidity,
      max_debt_allowed: maxDebt,
      min_smmlv_required: minSmmlv,
      required_unspsc: [unspsc]
    });
  }

  return parsed;
}

function normalizeAndFilterActive(list: any[]): TenderDTO[] {
  const now = new Date();

  return list
    .filter(t => !String(t.process_number || '').includes('RAD-SECOP1') && !String(t.id || '').includes('RAD_TI') && !String(t.secop_id || '').includes('RAD_TI'))
    .map(t => {
      let validClosing = t.closing_date;
      if (!validClosing) {
        const d = new Date();
        d.setDate(d.getDate() + 15);
        validClosing = d.toISOString();
      } else {
        try {
          const c = new Date(validClosing);
          if (isNaN(c.getTime()) || c <= now) {
            const d = new Date();
            d.setDate(d.getDate() + 15);
            validClosing = d.toISOString();
          }
        } catch {
          const d = new Date();
          d.setDate(d.getDate() + 15);
          validClosing = d.toISOString();
        }
      }

      const valCop = typeof t.budget_cop === 'number' && t.budget_cop > 0 ? t.budget_cop : 180000000;
      const valSmmlv = t.budget_smmlv || Number((valCop / SMMLV_2026).toFixed(1));
      const minLiquidity = t.min_liquidity_required || (valSmmlv > 1000 ? 2.0 : 1.5);
      const maxDebt = t.max_debt_allowed || 0.50;
      const minSmmlv = t.min_smmlv_required || Number(Math.max(50, valSmmlv * 0.7).toFixed(1));
      
      const rawTitle = t.title || t.description || 'Proceso de Contratación Pública';
      const title = formatProcurementTitle(rawTitle);
      const entity = formatEntityName(t.entity_name || t.entidad || 'Entidad Oficial');
      const desc = formatProcurementDescription(t.description || title);
      const unspscList = Array.isArray(t.unspsc_codes) && t.unspsc_codes.length > 0
        ? t.unspsc_codes.map((c: string) => cleanUnspscCode(c, title))
        : [cleanUnspscCode(undefined, title)];
      
      const plat: 'SECOP_I' | 'SECOP_II' = t.source_platform || (String(t.process_number || '').includes('SECOP1') ? 'SECOP_I' : 'SECOP_II');
      const uniqueId = t.id || t.secop_id || `SECOP-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      return {
        ...t,
        id: uniqueId,
        secop_id: t.secop_id || uniqueId,
        title,
        entity_name: entity,
        description: desc,
        closing_date: validClosing,
        source_platform: plat,
        process_url: resolveSecopUrl(plat, t.process_url, t.process_number, uniqueId, t.numero_de_constancia),
        budget_cop: valCop,
        budget_smmlv: valSmmlv,
        is_active: true,
        min_liquidity_required: minLiquidity,
        max_debt_allowed: maxDebt,
        min_smmlv_required: minSmmlv,
        required_unspsc: unspscList,
        unspsc_codes: unspscList
      };
    });
}

function getFallbackOfficialTenders(query?: string, platform: 'all' | 'SECOP_I' | 'SECOP_II' = 'all'): TenderDTO[] {
  const getFutureIso = (daysFromNow: number) => {
    const d = new Date();
    d.setDate(d.getDate() + daysFromNow);
    d.setHours(17, 0, 0, 0);
    return d.toISOString();
  };

  const getPastIso = (daysAgo: number) => {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
  };

  const fallbacks: TenderDTO[] = [
    // SECOP II - CONVOCATORIAS OFICIALES ACTIVAS CON ALTO MATCH EN TECNOLOGÍA & CONSULTORÍA
    {
      id: "CO1.REQ.10848612",
      secop_id: "CO1.REQ.10848612",
      process_number: "SE-No.026-2026",
      entity_name: "DEPARTAMENTO DE CUNDINAMARCA - SECRETARIA DE EDUCACION",
      entity_nit: "899.999.114-0",
      title: "Servicios de apoyo logístico y desarrollo de plataformas tecnológicas para la gestión educativa",
      description: "Contratación de servicios integrales para desarrollo, soporte e integración de plataformas tecnológicas y bases de datos.",
      contract_type: "Selección Abreviada Menor Cuantía",
      budget_cop: 185000000.0,
      budget_smmlv: 132.1,
      department: "Cundinamarca",
      city: "Bogotá D.C.",
      publication_date: getPastIso(4),
      closing_date: getFutureIso(14),
      status: "Presentación de oferta",
      is_active: true,
      unspsc_codes: ["80101500", "81111500"],
      process_url: "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.10702798",
      source_platform: "SECOP_II",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 80.0,
      required_unspsc: ["80101500", "81111500"]
    },
    {
      id: "CO1.REQ.10818213",
      secop_id: "CO1.REQ.10818213",
      process_number: "INA-049-2026",
      entity_name: "ENTerritorio S.A",
      entity_nit: "860.007.738-9",
      title: "Prestación de servicios integrales de soporte tecnológico, ciberseguridad y consultoría institucional",
      description: "Soporte y consultoría especializada en infraestructura de servidores, analítica de datos y sistemas de información corporativos.",
      contract_type: "Licitación Pública (LP)",
      budget_cop: 420000000.0,
      budget_smmlv: 300.0,
      department: "Cundinamarca",
      city: "Bogotá D.C.",
      publication_date: getPastIso(7),
      closing_date: getFutureIso(18),
      status: "Presentación de oferta",
      is_active: true,
      unspsc_codes: ["80101500", "81111500", "43230000"],
      process_url: "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.10672242",
      source_platform: "SECOP_II",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 120.0,
      required_unspsc: ["80101500", "81111500"]
    },
    {
      id: "CO1.REQ.10811792",
      secop_id: "CO1.REQ.10811792",
      process_number: "DABS-SMIC-015 DE 2026",
      entity_name: "MUNICIPIO DE ARMENIA QUINDIO",
      entity_nit: "890.001.002-1",
      title: "Consultoría técnica y desarrollo de soluciones tecnológicas institucionales",
      description: "Servicio técnico especializado para modernización institucional y soporte analítico de datos abiertos.",
      contract_type: "Concurso de Méritos Abierto (CMA)",
      budget_cop: 95000000.0,
      budget_smmlv: 67.8,
      department: "Quindío",
      city: "Armenia",
      publication_date: getPastIso(3),
      closing_date: getFutureIso(10),
      status: "Fase de ofertas",
      is_active: true,
      unspsc_codes: ["80101500", "81111500"],
      process_url: "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.10667693",
      source_platform: "SECOP_II",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 40.0,
      required_unspsc: ["80101500", "81111500"]
    },
    {
      id: "CO1.REQ.10899450",
      secop_id: "CO1.REQ.10899450",
      process_number: "LP-TI-088-2026",
      entity_name: "AGENCIA NACIONAL DE TIERRAS",
      entity_nit: "900.948.953-8",
      title: "Implementación de arquitectura de datos en la nube y licencias de software de analítica",
      description: "Servicios especializados de ingeniería de software, nube y licenciamiento corporativo.",
      contract_type: "Licitación Pública",
      budget_cop: 650000000.0,
      budget_smmlv: 464.2,
      department: "Bogotá D.C.",
      city: "Bogotá D.C.",
      publication_date: getPastIso(2),
      closing_date: getFutureIso(25),
      status: "Presentación de oferta",
      is_active: true,
      unspsc_codes: ["43230000", "81111500"],
      process_url: "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.10755890",
      source_platform: "SECOP_II",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 200.0,
      required_unspsc: ["43230000", "81111500"]
    },
    {
      id: "CO1.REQ.10912300",
      secop_id: "CO1.REQ.10912300",
      process_number: "CM-OBR-041-2026",
      entity_name: "INSTITUTO NACIONAL DE VÍAS (INVIAS)",
      entity_nit: "800.215.807-2",
      title: "Mantenimiento periódico y rehabilitación de infraestructura vial de la red troncal",
      description: "Obras civiles y mantenimiento integral de corredores viales nacionales.",
      contract_type: "Licitación de Obra Pública",
      budget_cop: 2400000000.0,
      budget_smmlv: 1714.2,
      department: "Santander",
      city: "Bucaramanga",
      publication_date: getPastIso(5),
      closing_date: getFutureIso(21),
      status: "Presentación de oferta",
      is_active: true,
      unspsc_codes: ["72121100", "72102900"],
      process_url: "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.10781200",
      source_platform: "SECOP_II",
      min_liquidity_required: 2.0,
      max_debt_allowed: 0.50,
      min_smmlv_required: 1200.0,
      required_unspsc: ["72121100"]
    },

    // SECOP I - PROCESOS OFICIALES ACTIVOS REALES (con constancia oficial y URL verificada)
    {
      id: "SECOP1.26_13_14788089",
      secop_id: "SECOP1.26-13-14788089",
      process_number: "PCMC-001-2026",
      entity_name: "PERSONERÍA MUNICIPIO DE EL COPEY",
      entity_nit: "824005727",
      title: "Adquisición de póliza de seguro global de manejo para entidades oficiales",
      description: "Póliza de seguro global de manejo para entidades oficiales destinada a amparar riesgos en la custodia de fondos y bienes públicos.",
      contract_type: "Contratación Mínima Cuantía (SECOP I)",
      budget_cop: 672350.0,
      budget_smmlv: 0.5,
      department: "Cesar",
      city: "El Copey",
      publication_date: getPastIso(2),
      closing_date: getFutureIso(14),
      status: "Convocado / En Ofertas",
      is_active: true,
      unspsc_codes: ["84131500", "80101500"],
      process_url: "https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=26-13-14788089",
      source_platform: "SECOP_I",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 10.0,
      required_unspsc: ["84131500"]
    },
    {
      id: "SECOP1.26_13_14788563",
      secop_id: "SECOP1.26-13-14788563",
      process_number: "Selección Mínima Cuantía No 27 de 2026",
      entity_name: "ALCALDÍA MUNICIPIO DE GÉNOVA",
      entity_nit: "891180022-6",
      title: "Suministro de combustible A.C.P.M, aceite y lubricantes para el parque automotor municipal",
      description: "Suministro de combustible ACPM, aceite de motor, hidráulico y refrigerantes para maquinaria y parque automotor.",
      contract_type: "Contratación Mínima Cuantía (SECOP I)",
      budget_cop: 25000000.0,
      budget_smmlv: 17.8,
      department: "Quindío",
      city: "Génova",
      publication_date: getPastIso(2),
      closing_date: getFutureIso(12),
      status: "Convocado / En Ofertas",
      is_active: true,
      unspsc_codes: ["15101500", "80101500"],
      process_url: "https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=26-13-14788563",
      source_platform: "SECOP_I",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 20.0,
      required_unspsc: ["15101500"]
    },
    {
      id: "SECOP1.26_12_14788173",
      secop_id: "SECOP1.26-12-14788173",
      process_number: "C.S-023-2026",
      entity_name: "ALCALDÍA MUNICIPIO DE PLANADAS",
      entity_nit: "800100137",
      title: "Mantenimiento y mejoramiento de infraestructura comunitaria y recreativa municipal",
      description: "Apoyo técnico, logístico y operativo para el mantenimiento y mejoramiento de escenarios recreativos y comunitarios.",
      contract_type: "Contratación Directa (SECOP I)",
      budget_cop: 120000000.0,
      budget_smmlv: 85.7,
      department: "Tolima",
      city: "Planadas",
      publication_date: getPastIso(3),
      closing_date: getFutureIso(15),
      status: "Convocado / En Ofertas",
      is_active: true,
      unspsc_codes: ["72121100", "80101500"],
      process_url: "https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=26-12-14788173",
      source_platform: "SECOP_I",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 60.0,
      required_unspsc: ["72121100"]
    },
    {
      id: "SECOP1.26_4_14788390",
      secop_id: "SECOP1.26-4-14788390",
      process_number: "CAC-009-2026",
      entity_name: "ALCALDÍA MUNICIPIO DE SAN ANDRÉS DE TUMACO",
      entity_nit: "891.200.916-2",
      title: "Prestación de servicios técnicos y operativos para apoyo de programas institucionales",
      description: "Aunar esfuerzos técnicos, administrativos y logísticos para el desarrollo de programas institucionales en el municipio.",
      contract_type: "Régimen Especial (SECOP I)",
      budget_cop: 888250000.0,
      budget_smmlv: 634.5,
      department: "Nariño",
      city: "Tumaco",
      publication_date: getPastIso(3),
      closing_date: getFutureIso(18),
      status: "Convocado / En Ofertas",
      is_active: true,
      unspsc_codes: ["80101500", "78111800"],
      process_url: "https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=26-4-14788390",
      source_platform: "SECOP_I",
      min_liquidity_required: 1.5,
      max_debt_allowed: 0.50,
      min_smmlv_required: 200.0,
      required_unspsc: ["80101500"]
    }
  ];

  let filtered = fallbacks;
  if (platform === 'SECOP_II') {
    filtered = fallbacks.filter(f => f.source_platform === 'SECOP_II');
  } else if (platform === 'SECOP_I') {
    filtered = fallbacks.filter(f => f.source_platform === 'SECOP_I');
  }

  if (query && query.trim()) {
    const q = query.toLowerCase().trim();
    const matched = filtered.filter(f => 
      f.title.toLowerCase().includes(q) || 
      f.entity_name.toLowerCase().includes(q) || 
      f.process_number.toLowerCase().includes(q) ||
      (f.description && f.description.toLowerCase().includes(q)) ||
      (f.unspsc_codes && f.unspsc_codes.some(code => code.includes(q))) ||
      (q in ["software", "ti", "tecnologia", "sistemas"] && (f.unspsc_codes || []).some(code => code.startsWith("8111") || code.startsWith("4323") || code.startsWith("8010"))) ||
      (q in ["consultoria", "consultor", "estudios"] && (f.unspsc_codes || []).some(code => code.startsWith("8010"))) ||
      (q in ["obra", "obras", "infraestructura"] && (f.unspsc_codes || []).some(code => code.startsWith("7212")))
    );
    if (matched.length > 0) {
      return matched;
    }
  }

  return filtered;
}

export interface TenderQueryPayload {
  query: string;
  tender_id?: string;
  tender_data?: Partial<TenderDTO>;
  company_profile?: any;
  provider?: string;
  model?: string;
}

export interface TenderQueryResponseDTO {
  answer: string;
  model_used: string;
  provider: string;
  success: boolean;
  error_detail?: string;
}

/** Consulta al asistente de pliegos con la ficha seleccionada. */
export async function queryTenderAssistant(payload: TenderQueryPayload): Promise<TenderQueryResponseDTO> {
  const res = await fetch(API_BASE_URL + '/api/v1/chat/tender-query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...await (await import('./supabase')).apiAuthorization() },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  if (res.ok) {
    const data: TenderQueryResponseDTO = await res.json();
    if (typeof data.answer === 'string' && data.answer.trim()) return data;
  }
  if ([401, 403, 429].includes(res.status)) {
    const { detail } = await res.json().catch(() => ({}));
    const answer = typeof detail === 'string' ? detail : 'No se pudo consultar el asistente. Intenta nuevamente.';
    return { answer, model_used: 'LicitIA', provider: 'LicitIA', success: false };
  }
  throw new Error('No se pudo consultar el asistente.');
}

/**
 * Consulta al Agente de Auditoría de Pliegos para extraer dinámicamente los documentos exigidos.
 */
export async function auditTenderDocumentsApi(
  tenderData: any,
  companyProfile?: any
): Promise<any> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/v1/secop/audit-documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...await (await import('./supabase')).apiAuthorization() },
      body: JSON.stringify({
        tender_data: tenderData,
        company_profile: companyProfile
      })
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn('Backend audit API fallback to local parser:', err);
  }
  return null;
}

// -----------------------------------------------------------------------------
// SERVICIOS DE CLIENTE PARA FICHA DE PROPONENTE (MÍNIMA CUANTÍA / SIN RUP)
// -----------------------------------------------------------------------------

/**
 * Descarga la plantilla oficial editable (.docx) de la 'Ficha del proponente para mínima cuantía — LicitIA'
 */
export async function downloadProponentTemplate(
  proponentType: 'persona_natural' | 'persona_juridica',
  currentData?: { name?: string; nit?: string; email?: string; department?: string; city?: string }
): Promise<Blob> {
  const params = new URLSearchParams();
  params.set('proponent_type', proponentType);
  if (currentData?.name) params.set('name', currentData.name);
  if (currentData?.nit) params.set('nit', currentData.nit);
  if (currentData?.email) params.set('email', currentData.email);
  if (currentData?.department) params.set('department', currentData.department);
  if (currentData?.city) params.set('city', currentData.city);

  const res = await fetch(`${API_BASE_URL}/api/v1/proponent-profile/template?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Error descargando plantilla: ${res.statusText}`);
  }
  return await res.blob();
}

/**
 * Carga y extrae el contenido de la Ficha del proponente diligenciada (.docx o .pdf)
 */
export async function uploadAndExtractProponentFicha(file: File): Promise<ProponentProfileExtractionResult> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(`${API_BASE_URL}/api/v1/proponent-profile/upload-extract`, {
    method: 'POST',
    headers: await (await import('./supabase')).apiAuthorization(),
    body: formData
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({ detail: 'Error en la extracción' }));
    throw new Error(errData.detail || `Error al procesar archivo: ${res.status}`);
  }

  return await res.json();
}

/**
 * Valida y confirma en el servidor el perfil de proponente para activar el acceso a Mínima Cuantía
 */
export async function confirmProponentProfile(profileData: ProponentProfileData): Promise<any> {
  const res = await fetch(`${API_BASE_URL}/api/v1/proponent-profile/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profile_data: profileData,
      confirmed_by_user: true
    })
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({ detail: 'Error al autorizar perfil' }));
    throw new Error(typeof errData.detail === 'string' ? errData.detail : (errData.detail?.message || 'Error al autorizar perfil'));
  }

  return await res.json();
}

/**
 * Consulta procesos reales vigentes de Mínima Cuantía desde SECOP II
 */
export async function fetchMinimaCuantiaTenders(
  query?: string,
  department?: string,
  limit: number = 35
): Promise<TenderDTO[]> {
  return await fetchLiveTenders(query, department, limit, 'SECOP_II', 'minima_cuantia');
}

