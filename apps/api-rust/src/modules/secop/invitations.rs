use std::sync::LazyLock;

use icu_normalizer::DecomposingNormalizer;
use indexmap::IndexMap;
use jiff::{Timestamp, ZonedDateTime, civil::DateTime};
use laravel::time::ToSpan;
use regex::Regex;
use serde_json::Value;
use url::Url;

use super::{SECOP_II_DATASET, SecopSource};
use crate::core::analysis::grouped_integer;

pub(crate) const SEARCH: &str = "https://community.secop.gov.co/Public/Tendering/ContractNoticeManagement/Index?currentLanguage=es-CO";
pub(crate) const DATASET: &str = "https://www.datos.gov.co/resource/p6dx-8zbt.json";
static NOTICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\ACO1\.NTC\.[0-9]+\z").unwrap());
const FIELDS: &str = "id_del_proceso,referencia_del_proceso,entidad,nombre_del_procedimiento,departamento_entidad,urlproceso,precio_base,fecha_de_recepcion_de,codigo_principal_de_categoria,adjudicado,modalidad_de_contratacion,fase,estado_del_procedimiento";

pub(crate) struct Invitation {
    pub process_id: String,
    pub process_number: String,
    pub title: String,
    pub entity: String,
    pub department: String,
    pub code: String,
    pub budget: String,
    pub closes_at: ZonedDateTime,
    pub url: Option<String>,
}

impl SecopSource {
    pub(crate) fn invitation_fixture(&self) -> bool {
        self.origin.scheme() == "http" && self.origin.host_str() == Some("127.0.0.1")
    }

    pub(crate) async fn open_invitations(&self, now: &ZonedDateTime) -> Option<Vec<Invitation>> {
        let where_clause = format!("lower(modalidad_de_contratacion) in ('mínima cuantía', 'minima cuantia') AND fecha_de_recepcion_de > '{}'",
                                   now.strftime("%Y-%m-%dT%H:%M:%S"));
        let mut invitations = IndexMap::new();
        for offset in (0..10_000).step_by(500) {
            let mut url = self.origin.clone();
            url.set_path(SECOP_II_DATASET);
            let mut request = self.client.get(url.to_string()).timeout(12.seconds()).query([
                ("$where", where_clause.as_str()), ("$order", "id_del_proceso ASC"), ("$limit", "500"),
                ("$offset", &offset.to_string()), ("$select", FIELDS),
            ]);
            if let Some(token) = &self.app_token { request = request.header("X-App-Token", token); }
            let rows: Vec<Value> = request.await.ok()?.ensure_successful().ok()?.json().ok()?;
            for row in &rows {
                if let Some(invitation) = read(row, now) { invitations.insert(invitation.process_id.clone(), invitation); }
            }
            if rows.len() < 500 {
                let mut result: Vec<_> = invitations.into_values().collect();
                result.sort_by_key(|invitation| invitation.closes_at.timestamp());
                return Some(result);
            }
        }
        None
    }
}

pub(crate) fn normalize(value: &str) -> String {
    let text = DecomposingNormalizer::new_nfkd().normalize(value);
    text.chars().filter(char::is_ascii).collect::<String>().to_ascii_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric()).filter(|term| !term.is_empty()).collect::<Vec<_>>().join(" ")
}

pub(crate) fn unspsc(value: &str) -> Option<&str> {
    let value = value.trim();
    let code = if value.get(..3).is_some_and(|prefix| prefix.eq_ignore_ascii_case("V1.")) { &value[3..] } else { value };
    if !(2..=8).contains(&code.len()) || code.len() % 2 != 0 || !code.bytes().all(|byte| byte.is_ascii_digit()) { return None; }
    let code = code.trim_end_matches("00");
    (!code.is_empty()).then_some(code)
}

fn read(row: &Value, now: &ZonedDateTime) -> Option<Invitation> {
    let field = |key| row[key].as_str().unwrap_or_default();
    if normalize(field("modalidad_de_contratacion")) != "minima cuantia" ||
        !matches!(normalize(field("fase")).as_str(), "presentacion de oferta" | "presentacion de ofertas" | "fase de ofertas") ||
        !matches!(normalize(field("estado_del_procedimiento")).as_str(), "publicado" | "en proceso" | "presentacion de oferta" | "presentacion de ofertas" | "abierto") ||
        normalize(field("adjudicado")) == "si" { return None; }
    let process_id = field("id_del_proceso");
    let department = field("departamento_entidad");
    let code = unspsc(field("codigo_principal_de_categoria"))?;
    if process_id.is_empty() || department.is_empty() { return None; }
    let close = field("fecha_de_recepcion_de");
    let closes_at = match close.parse::<Timestamp>() {
        Ok(time) => time.to_zoned_datetime(now.time_zone().clone()),
        Err(_) => close.parse::<DateTime>().ok()?.to_zoned_datetime(now.time_zone().clone()).ok()?,
    };
    if closes_at.timestamp() <= now.timestamp() || closes_at.time() == jiff::civil::Time::MIN { return None; }
    let raw_url = row["urlproceso"].as_str().or_else(|| row["urlproceso"]["url"].as_str()).unwrap_or_default();
    let notice = Url::parse(raw_url).ok().filter(|url| url.host_str() == Some("community.secop.gov.co"))
        .and_then(|url| url.query_pairs().find(|(key, _)| key == "noticeUID").map(|(_, value)| value.into_owned()));
    let notice = notice.as_deref().filter(|notice| NOTICE.is_match(notice)).unwrap_or(process_id);
    let url = NOTICE.is_match(notice).then(|| format!("https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID={notice}&isFromPublicArea=True&isModal=False"));
    let price = row["precio_base"].as_f64().or_else(|| field("precio_base").parse().ok()).filter(|price| price.is_finite() && *price > 0.0);
    let budget = price.map_or_else(|| "Presupuesto por consultar".into(), |price| format!("${} COP",grouped_integer(price).replace(',', ".")));
    let fallback = |key, default: &str| { let value = field(key); if value.is_empty() {default.to_owned()} else {value.to_owned()} };
    Some(Invitation { process_id:process_id.into(), process_number:fallback("referencia_del_proceso",process_id), title:fallback("nombre_del_procedimiento",process_id),
        entity:fallback("entidad","Entidad contratante"), department:department.into(), code:code.into(), budget, closes_at, url })
}
