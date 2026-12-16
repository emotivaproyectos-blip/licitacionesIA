use std::{borrow::Cow, collections::BTreeMap};

use laravel::axum::{
    Json,
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::{Value, json};
use url::{Url, form_urlencoded};

use crate::core::query::{parse_limit, parse_limit_value, query_errors};
use super::{SECOP_II_CONTRACTS, SECOP_II_PAA, SecopSource, normalize::Row};

#[derive(Serialize)]
struct CompetitorContracts<'a> {
    query: &'a str,
    #[serde(flatten)]
    summary: ContractsSummary,
}

#[derive(Serialize)]
struct EntityContracts<'a> {
    entity_name: &'a str,
    #[serde(flatten)]
    summary: ContractsSummary,
}

#[derive(Serialize)]
struct ContractsSummary {
    contracts_count: usize,
    total_awarded_cop: f64,
    contracts: Vec<Row>,
}

pub(super) async fn competitors(source: &SecopSource, raw_query: &str) -> Response {
    let (search, limit) = match contract_query(raw_query, "q") {
        Ok(query) => query,
        Err(response) => return response,
    };
    let search = search.trim();
    let digits = search.replace(['-', '.'], "");
    let is_nit = !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit());
    let (column, pattern) = if is_nit {
        ("documento_proveedor", Cow::Borrowed(search))
    } else {
        ("lower(proveedor_adjudicado)", Cow::Owned(search.to_lowercase()))
    };
    let summary = source.contracts_summary(column, &pattern, limit).await;
    Json(CompetitorContracts { query: search, summary }).into_response()
}

pub(super) async fn entities(source: &SecopSource, raw_query: &str) -> Response {
    let (name, limit) = match contract_query(raw_query, "name") {
        Ok(query) => query,
        Err(response) => return response,
    };
    let pattern = name.trim().to_lowercase();
    let summary = source.contracts_summary("lower(nombre_entidad)", &pattern, limit).await;
    Json(EntityContracts { entity_name: &name, summary }).into_response()
}

pub(super) async fn paa(source: &SecopSource, raw_query: &str) -> Response {
    let query: BTreeMap<_, _> = form_urlencoded::parse(raw_query.as_bytes())
        .filter(|(key, _)| matches!(key.as_ref(), "keyword" | "limit"))
        .collect();
    let limit = match parse_limit(query.get("limit").map_or("30", AsRef::as_ref)) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let keyword = query.get("keyword").map(AsRef::as_ref);
    Json(source.paa_items(keyword, limit).await).into_response()
}

fn contract_query<'a>(raw_query: &'a str, search_key: &str) -> Result<(Cow<'a, str>, i64), Response> {
    let mut query: BTreeMap<_, _> = form_urlencoded::parse(raw_query.as_bytes())
        .filter(|(key, _)| key == search_key || key == "limit")
        .collect();
    let limit = parse_limit_value(query.get("limit").map_or("50", AsRef::as_ref));
    match (query.remove(search_key), limit) {
        (Some(search), Ok(limit)) => Ok((search, limit)),
        (search, limit) => {
            let mut errors = Vec::new();
            if search.is_none() {
                errors.push(json!({"type": "missing", "loc": ["query", search_key], "msg": "Field required", "input": null}));
            }
            errors.extend(limit.err());
            Err(query_errors(errors))
        }
    }
}

impl SecopSource {
    async fn contracts_summary(&self, column: &str, pattern: &str, limit: i64) -> ContractsSummary {
        let condition = contains_filter(column, pattern);
        let url = self.intelligence_url(SECOP_II_CONTRACTS, &condition, "fecha_de_firma DESC", limit);
        let (contracts, total_awarded_cop) = self.soda_rows(url).await
            .and_then(|rows| contract_total(&rows).map(|total| (rows, total)))
            .unwrap_or_default();
        ContractsSummary {
            contracts_count: contracts.len(),
            total_awarded_cop,
            contracts,
        }
    }

    async fn paa_items(&self, keyword: Option<&str>, limit: i64) -> Vec<Row> {
        let mut conditions = String::from("valor_total_esperado is not null");
        if let Some(keyword) = keyword.map(str::trim).filter(|keyword| !keyword.is_empty()) {
            conditions.push_str(" AND ");
            conditions.push_str(&contains_filter("lower(descripcion)", &keyword.to_lowercase()));
        }
        let mut url = self.intelligence_url(SECOP_II_PAA, &conditions, "valor_total_esperado DESC", limit);
        url.query_pairs_mut().append_pair("$select", "*,valor_total_esperado AS valor_estimado");
        self.soda_rows(url).await.unwrap_or_default()
    }

    fn intelligence_url(&self, dataset: &str, conditions: &str, order: &str, limit: i64) -> Url {
        let mut url = self.origin.clone();
        url.set_path(dataset);
        url.query_pairs_mut()
            .append_pair("$where", conditions)
            .append_pair("$order", order)
            .append_pair("$limit", &limit.to_string());
        url
    }
}

fn contains_filter(column: &str, pattern: &str) -> String {
    format!("{column} like '%{}%'", pattern.replace('\'', "''"))
}

fn contract_total(rows: &[Row]) -> Option<f64> {
    let mut total = 0.0_f64;
    let mut rounding_error = 0.0;
    for row in rows {
        let amount = contract_amount(row)?;
        let next = total + amount;
        // Match Python's compensated sum for fractional amounts.
        rounding_error += if total.abs() >= amount.abs() {
            (total - next) + amount
        } else {
            (amount - next) + total
        };
        total = next;
    }
    let total = total + rounding_error;
    total.is_finite().then_some(total)
}

fn contract_amount(row: &Row) -> Option<f64> {
    match row.get("valor_del_contrato") {
        None | Some(Value::Null) => Some(0.0),
        Some(Value::Number(amount)) => amount.as_f64(),
        Some(Value::String(amount)) if amount.is_empty() => Some(0.0),
        Some(Value::String(amount)) => amount.trim().parse().ok(),
        _ => None,
    }
}
