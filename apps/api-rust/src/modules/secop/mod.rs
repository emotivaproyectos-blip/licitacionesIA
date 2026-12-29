use std::{
    error::Error,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Instant,
};

use jiff::{ZonedDateTime, tz::Offset};
use jiff::civil::DateTime;
use laravel::{config::Env, http::client::Client, time::ToSpan};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::core::cache::LocalCache;

mod circuit;
mod fallback;
pub(crate) mod feed_cache;
mod intelligence;
pub(crate) mod invitations;
mod normalize;
mod routes;
mod sync;
mod tracking;

use circuit::{CALL_TIMEOUT_MILLIS, Circuit, Outcome};
pub use routes::routes;
pub(crate) use routes::{SECOP_DATA_SOURCE, SecopUnavailable, feed_response};

const SODA_ORIGIN: &str = "https://www.datos.gov.co";
const SECOP_I_DATASET: &str = "/resource/f789-7hwg.json";
const SECOP_II_DATASET: &str = "/resource/p6dx-8zbt.json";
const SECOP_II_CONTRACTS: &str = "/resource/jbjy-vk9h.json";
const SECOP_II_PAA: &str = "/resource/9sue-ezhx.json";

#[derive(Clone, Deserialize, Serialize)]
pub struct Tender {
    pub secop_id: String,
    pub budget_cop: f64,
    process_number: String,
    entity_name: String,
    title: String,
    description: Option<String>,
    contract_type: Option<String>,
    budget_smmlv: f64,
    department: String,
    city: String,
    publication_date: String,
    closing_date: String,
    status: String,
    unspsc_codes: Vec<String>,
    process_url: Option<String>,
    source_platform: String,
    modalidad_de_contratacion: Option<String>,
    #[serde(default)]
    is_minima_cuantia: bool,
    #[serde(default)]
    is_time_unspecified: bool,
    #[serde(default)]
    requires_secop_verification: bool,
}

impl Tender {
    fn is_minima(&self) -> bool {
        self.is_minima_cuantia || [&self.modalidad_de_contratacion, &self.contract_type]
            .into_iter().flatten().any(|value| normalize::is_minima_modality(value))
    }

    fn matches_modality(&self, modality: TenderModality) -> bool {
        let text = self.modalidad_de_contratacion.as_deref().or(self.contract_type.as_deref()).unwrap_or("").to_lowercase();
        match modality {
            TenderModality::All => true,
            TenderModality::Minima => self.is_minima(),
            TenderModality::Menor => text.contains("menor cuantía") || text.contains("menor cuantia"),
            TenderModality::Licitacion => text.starts_with("licitación pública") || text.starts_with("licitacion publica"),
        }
    }

    fn matches_process(&self, reference: &str) -> bool {
        self.process_number.trim().to_lowercase() == reference
            || self.secop_id.eq_ignore_ascii_case(reference)
            || self.secop_id.strip_prefix("SECOP1.").is_some_and(|id| id.eq_ignore_ascii_case(reference))
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct SecopTender {
    id: Option<String>,
    #[serde(flatten)]
    pub tender: Tender,
    entity_nit: Option<String>,
    estado_resumen: Option<String>,
    verification_notes: Option<String>,
}

#[derive(Clone)]
pub struct SecopSource {
    client: Client,
    origin: Url,
    app_token: Option<String>,
    shared_redis: bool,
    pub(crate) local_cache: LocalCache,
    secop_i_circuit: Arc<Mutex<Circuit>>,
    secop_ii_circuit: Arc<Mutex<Circuit>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TenderModality {
    All,
    Minima,
    Menor,
    Licitacion,
}

impl TenderModality {
    pub fn parse(value: Option<&str>) -> Self {
        match value.unwrap_or("").to_ascii_lowercase().as_str() {
            "minima_cuantia" => Self::Minima,
            "menor_cuantia" => Self::Menor,
            "licitacion_publica" => Self::Licitacion,
            value if value.contains("minima") => Self::Minima,
            _ => Self::All,
        }
    }

    fn condition(self, platform: &str) -> Option<&'static str> {
        match self {
            Self::All => None,
            Self::Minima if platform == "SECOP_I" => Some("modalidad_de_contratacion in ('Contratación Mínima Cuantía', 'Contratación mínima cuantía', 'Contratacion Minima Cuantia', 'Mínima Cuantía', 'Mínima cuantía', 'Minima Cuantia', 'Minima cuantia')"),
            Self::Minima => Some("modalidad_de_contratacion in ('Mínima cuantía', 'Minima cuantia', 'Mínima Cuantía')"),
            Self::Menor if platform == "SECOP_I" => Some("id_modalidad = '11'"),
            Self::Menor => Some("modalidad_de_contratacion in ('Selección Abreviada de Menor Cuantía', 'Selección abreviada de menor cuantía', 'Selección Abreviada Menor Cuantía', 'Selección abreviada menor cuantía', 'Seleccion Abreviada de Menor Cuantia', 'Seleccion Abreviada Menor Cuantia', 'Seleccion Abreviada Menor Cuantia Sin Manifestacion Interes', 'Selección Abreviada de Menor Cuantía Sin Manifestación de Interés')"),
            Self::Licitacion if platform == "SECOP_I" => Some("id_modalidad = '1'"),
            Self::Licitacion => Some("modalidad_de_contratacion in ('Licitación Pública', 'Licitación pública', 'Licitacion Publica', 'Licitacion publica', 'Licitación pública Obra Publica', 'Licitación Pública Obra Pública', 'Licitación Pública Acuerdo Marco de Precios')"),
        }
    }
}

pub struct TenderQuery<'a> {
    pub limit: i64,
    pub department: Option<&'a str>,
    pub search: Option<&'a str>,
    pub platform: &'a str,
    pub modality: TenderModality,
    pub offset: Option<i64>,
}

pub(crate) struct TenderFeed {
    pub rows: Vec<SecopTender>,
    pub source: FeedSource,
    pub next_offset: Option<i64>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum FeedSource {
    Live,
    Snapshot,
    Partial,
}

impl SecopSource {
    pub fn from_environment(env: &Env, shared_redis: bool, local_cache: LocalCache) -> Result<Self, Box<dyn Error>> {
        let override_origin = env.get::<String>("LICITIA_SECOP_SODA_ORIGIN");
        let origin = Url::parse(override_origin.as_deref().unwrap_or(SODA_ORIGIN))?;
        if override_origin.is_some() && (origin.scheme() != "http" || origin.host_str() != Some("127.0.0.1")
            || origin.path() != "/" || !origin.username().is_empty() || origin.password().is_some()
            || origin.query().is_some() || origin.fragment().is_some())
        {
            return Err("LICITIA_SECOP_SODA_ORIGIN must be an HTTP origin on 127.0.0.1".into());
        }
        let app_token = if override_origin.is_none() {
            env.get::<String>("SOCRATA_APP_TOKEN").map(|token| token.trim().to_owned()).filter(|token| !token.is_empty())
        } else {
            None
        };
        Ok(Self {
            client: Client::for_provider().timeout(CALL_TIMEOUT_MILLIS.milliseconds()).connect_timeout(25.seconds()),
            origin,
            app_token,
            shared_redis,
            local_cache,
            secop_i_circuit: Arc::new(Mutex::new(Circuit::default())),
            secop_ii_circuit: Arc::new(Mutex::new(Circuit::default())),
        })
    }

    fn circuit(&self, platform: &str) -> MutexGuard<'_, Circuit> {
        let circuit = if platform == "SECOP_I" { &self.secop_i_circuit } else { &self.secop_ii_circuit };
        circuit.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn circuit_telemetry(&self) -> impl Serialize {
        let now = Instant::now();
        let first = self.circuit("SECOP_I").telemetry(now);
        let second = self.circuit("SECOP_II").telemetry(now);
        let severity = |state| match state { "OPEN" => 2, "HALF_OPEN" => 1, _ => 0 };
        let overall = if (severity(first.state), first.failure_count) >= (severity(second.state), second.failure_count) {
            &first
        } else {
            &second
        };
        let mut health = serde_json::to_value(overall).expect("circuit telemetry is serializable");
        health["platforms"] = serde_json::json!({"SECOP_I": first, "SECOP_II": second});
        health
    }

    pub(crate) fn reset_circuit(&self) {
        self.circuit("SECOP_I").reset();
        self.circuit("SECOP_II").reset();
    }

    pub(crate) async fn fetch(&self, query: &TenderQuery<'_>) -> Result<TenderFeed, SecopUnavailable> {
        if query.limit == 0 {
            return Ok(TenderFeed { rows: Vec::new(), source: FeedSource::Live, next_offset: None });
        }
        if query.platform == "SECOP_II" {
            return self.fetch_platform(query, "SECOP_II").await.ok_or(SecopUnavailable);
        }
        if query.platform == "SECOP_I" {
            return self.fetch_platform(query, "SECOP_I").await.ok_or(SecopUnavailable);
        }

        let (second, first) = tokio::join!(self.fetch_platform(query, "SECOP_II"), self.fetch_platform(query, "SECOP_I"));
        if second.is_none() && first.is_none() {
            return Err(SecopUnavailable);
        }
        let live_count = [&first, &second].iter()
            .filter(|feed| feed.as_ref().is_some_and(|feed| feed.source == FeedSource::Live)).count();
        let source = match live_count {
            2 => FeedSource::Live,
            1 => FeedSource::Partial,
            _ => FeedSource::Snapshot,
        };
        let second = second.map_or_else(Vec::new, |feed| feed.rows);
        let first = first.map_or_else(Vec::new, |feed| feed.rows);
        let mut rows = interleave(second, first);
        apply_limit(&mut rows, query.limit);
        if source == FeedSource::Live && !rows.is_empty() && query.modality == TenderModality::All
            && query.search.is_none_or(|value| value.trim().is_empty())
            && query.department.is_none_or(|value| value.trim().is_empty()) {
            fallback::remember_combined(&self.local_cache, &rows, self.shared_redis).await;
        }
        Ok(TenderFeed { rows, source, next_offset: None })
    }

    async fn fetch_minima(&self, limit: i64, department: Option<&str>, search: Option<&str>) -> Result<TenderFeed, SecopUnavailable> {
        let query = TenderQuery {
            limit,
            department,
            search,
            platform: "SECOP_II",
            modality: TenderModality::Minima,
            offset: None,
        };
        self.fetch(&query).await
    }

    async fn find_process(&self, process_number: &str) -> Result<(Option<Tender>, FeedSource), SecopUnavailable> {
        let search = process_number.trim();
        if search.is_empty() {
            return Ok((None, FeedSource::Live));
        }
        let reference = search.to_lowercase();
        let lookup = TenderQuery {
            limit: 5,
            department: None,
            search: Some(search),
            platform: "all",
            modality: TenderModality::All,
            offset: None,
        };

        // SODA searches all text columns. A mention in another process is insufficient.
        let feed = self.fetch(&lookup).await?;
        let record = feed.rows.into_iter().find(|row| row.tender.matches_process(&reference)).map(|row| row.tender);
        Ok((record, feed.source))
    }

    async fn fetch_platform(&self, query: &TenderQuery<'_>, platform: &str) -> Option<TenderFeed> {
        let query = TenderQuery { platform, ..*query };
        let now = ZonedDateTime::now().with_time_zone(Offset::constant(-5).to_time_zone()).datetime();
        let attempt = self.circuit(platform).begin(Instant::now());
        if let Some(attempt) = attempt {
            let live = if platform == "SECOP_I" {
                self.secop_i(&query, now, query.limit).await
            } else {
                self.secop_ii(&query, now).await
            };
            let outcome = if live.is_some() { Outcome::Live } else { Outcome::Failed };
            self.circuit(platform).finish(attempt, outcome, Instant::now());
            if let Some((mut rows, raw_count)) = live {
                rows.retain(|row| row.tender.matches_modality(query.modality));
                apply_limit(&mut rows, query.limit);
                if !rows.is_empty() && query.offset.unwrap_or(0) == 0 {
                    fallback::remember(&self.local_cache, &rows, self.shared_redis, &query).await;
                }
                let next_offset = query.offset.and_then(|offset| {
                    (raw_count as i64 >= query.limit).then(|| offset.saturating_add(raw_count as i64))
                });
                return Some(TenderFeed { rows, source: FeedSource::Live, next_offset });
            }
        };
        if query.offset.unwrap_or(0) > 0 { return None; }
        let rows = fallback::recover(&self.local_cache, &query, self.shared_redis).await?;
        Some(TenderFeed { rows, source: FeedSource::Snapshot, next_offset: None })
    }

    async fn secop_i(&self, query: &TenderQuery<'_>, now: DateTime, limit: i64) -> Option<(Vec<SecopTender>, usize)> {
        let conditions = "estado_del_proceso in ('Convocado', 'Publicado', 'En proceso', 'Presentación de ofertas', 'Abierto')".to_owned();
        let order = if query.offset.is_some() { "fecha_de_cargue_en_el_secop DESC, numero_de_constancia DESC, uid DESC" } else { "fecha_de_cargue_en_el_secop DESC" };
        let rows = self.request_rows(
            SECOP_I_DATASET, query, limit, order,
            conditions,
        ).await?;
        Some((normalize::secop_i(&rows, now), rows.len()))
    }

    async fn secop_ii(&self, query: &TenderQuery<'_>, now: DateTime) -> Option<(Vec<SecopTender>, usize)> {
        let cutoff = now.strftime("%Y-%m-%dT%H:%M:%S.000");
        let conditions = format!(concat!(
            "fecha_de_recepcion_de > '{}'",
            " AND fase in ('Presentación de oferta', 'Fase de ofertas', 'Presentación de observaciones')",
            " AND estado_del_procedimiento in ('Publicado', 'En proceso', 'Presentación de ofertas', 'Abierto')",
            " AND fecha_de_publicacion_del is not null",
        ), cutoff);
        let order = if query.offset.is_some() { "fecha_de_publicacion_del DESC, id_del_proceso DESC, :id DESC" } else { "fecha_de_publicacion_del DESC, id_del_proceso DESC" };
        let rows = self.request_rows(
            SECOP_II_DATASET, query, query.limit, order, conditions,
        ).await?;
        Some((normalize::secop_ii(&rows, now), rows.len()))
    }

    async fn request_rows(&self, dataset: &str, query: &TenderQuery<'_>, limit: i64, order: &str,
                          mut conditions: String) -> Option<Vec<normalize::Row>> {
        if let Some(condition) = query.modality.condition(query.platform) {
            conditions.push_str(" AND ");
            conditions.push_str(condition);
        }
        if let Some(department) = query.department.map(str::trim).filter(|department| !department.is_empty()) {
            conditions.push_str(" AND departamento_entidad='");
            conditions.push_str(&department.replace('\'', "''"));
            conditions.push('\'');
        }
        let mut url = self.origin.clone();
        url.set_path(dataset);
        url.query_pairs_mut().append_pair("$limit", &limit.to_string())
            .append_pair("$where", &conditions).append_pair("$order", order);
        if let Some(offset) = query.offset {
            url.query_pairs_mut().append_pair("$offset", &offset.to_string());
        }
        if let Some(search) = query.search.map(str::trim).filter(|search| !search.is_empty()) {
            url.query_pairs_mut().append_pair("$q", search);
        }
        self.soda_rows(url).await
    }

    async fn soda_rows(&self, url: Url) -> Option<Vec<normalize::Row>> {
        let dataset = url.path();
        let mut request = self.client.get(url.to_string()).accept_json();
        if matches!(dataset, SECOP_II_CONTRACTS | SECOP_II_PAA) {
            request = request.timeout(15.seconds());
        }
        if matches!(dataset, SECOP_I_DATASET | SECOP_II_DATASET) && let Some(token) = &self.app_token {
            request = request.header("X-App-Token", token);
        }
        match request.await.and_then(|response| response.ensure_successful()).and_then(|response| response.json()) {
            Ok(rows) => Some(rows),
            Err(error) => {
                eprintln!("SECOP request failed for {dataset}: {error}");
                None
            }
        }
    }
}

fn interleave(second: Vec<SecopTender>, first: Vec<SecopTender>) -> Vec<SecopTender> {
    let mut second = second.into_iter();
    let mut first = first.into_iter();
    let mut rows = Vec::with_capacity(second.len() + first.len());
    while second.len() != 0 || first.len() != 0 {
        rows.extend(second.next());
        rows.extend(first.next());
    }
    rows
}

fn apply_limit(rows: &mut Vec<SecopTender>, limit: i64) {
    let length = if limit < 0 {
        rows.len().saturating_sub(limit.unsigned_abs() as usize)
    } else {
        limit as usize
    };
    rows.truncate(length);
}
