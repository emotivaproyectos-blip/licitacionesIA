use std::collections::BTreeMap;

use laravel::axum::{
    Json,
    extract::RawQuery,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use laravel::{http::layer, prelude::*};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tower_http::compression::{CompressionLayer, predicate::SizeAbove};
use url::form_urlencoded;

use crate::core::{query::parse_limit, rate_limiter::RateLimiter};
use super::secop::feed_cache::{self, Feed};
use super::secop::{FeedSource, SecopSource, Tender, TenderModality, TenderQuery, feed_response};

mod evaluate;
mod matching;
pub(crate) use evaluate::{Evaluation, evaluation_route};

#[derive(Deserialize, Serialize)]
struct TenderResponse {
    id: String,
    #[serde(flatten)]
    tender: Tender,
    compatibility_score: Option<f64>,
    verdict: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct TenderPage {
    tenders: Vec<TenderResponse>,
    next_offset: Option<i64>,
}

fn respond(page: TenderPage, source: FeedSource, paginated: bool) -> Response {
    if !paginated { return feed_response(page.tenders, source); }
    let source_name = match source { FeedSource::Live => "live", FeedSource::Snapshot => "snapshot", FeedSource::Partial => "partial" };
    feed_response(json!({"tenders": page.tenders, "next_offset": page.next_offset, "source": source_name}), source)
}

pub fn routes(route: &mut Router, source: &SecopSource, use_redis: bool) {
    let source = source.clone();
    route
        .get("/tenders", move |RawQuery(query): RawQuery| {
            let source = source.clone();
            async move { list_tenders(&source, query.as_deref().unwrap_or_default(), use_redis).await }
        })
        .middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))))
        .middleware(RateLimiter::new("tenders", use_redis));
}

async fn list_tenders(source: &SecopSource, raw_query: &str, use_redis: bool) -> Response {
    let mut query: BTreeMap<_, _> = form_urlencoded::parse(raw_query.as_bytes())
        .filter(|(key, _)| {
            matches!(
                key.as_ref(),
                "status" | "min_budget" | "department" | "q" | "platform" | "modality" | "limit" | "offset"
            )
        })
        .collect();
    let budget = match query.remove("min_budget") {
        Some(input) => match input.trim().parse::<f64>() {
            Ok(value) => value,
            Err(_) => {
                let body = json!({"detail": [{
                    "type": "float_parsing",
                    "loc": ["query", "min_budget"],
                    "msg": "Input should be a valid number, unable to parse string as a number",
                    "input": input,
                }]});
                return (StatusCode::UNPROCESSABLE_ENTITY, Json(body)).into_response();
            }
        },
        None => 0.0,
    };
    query.entry("limit".into()).or_insert("30".into());
    query.entry("platform".into()).or_insert("all".into());
    let limit = match parse_limit(&query["limit"]) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let offset = if let Some(value) = query.get("offset") {
        match value.parse::<i64>() {
            Ok(offset) if offset >= 0 && (1..=100).contains(&limit) && matches!(query["platform"].as_ref(), "SECOP_I" | "SECOP_II") => Some(offset),
            _ => return (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"detail": "La paginación requiere una plataforma SECOP I o II, offset no negativo y limit entre 1 y 100."}))).into_response(),
        }
    } else { None };
    let filters = TenderQuery {
        limit,
        department: query.get("department").map(|value| value.as_ref()),
        search: query.get("q").map(|value| value.as_ref()),
        platform: query["platform"].as_ref(),
        modality: TenderModality::parse(query.get("modality").map(AsRef::as_ref)),
        offset,
    };
    let source_query = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(&query)
        .finish();
    let cache_key = Feed::Tenders.key(&format!("{budget}:{source_query}"), use_redis).await;

    if let Some(key) = &cache_key
        && let Some(page) = feed_cache::get::<TenderPage>(&source.local_cache, key, use_redis).await
    {
        return respond(page, FeedSource::Live, offset.is_some());
    }

    let feed = match source.fetch(&filters).await {
        Ok(feed) => feed,
        Err(error) => return error.into_response(),
    };
    let tenders: Vec<TenderResponse> = feed.rows
        .into_iter()
        .map(|record| record.tender)
        .filter(|tender| budget == 0.0 || budget.is_nan() || tender.budget_cop >= budget)
        .map(|tender| TenderResponse {
            id: tender.secop_id.clone(),
            tender,
            compatibility_score: None,
            verdict: None,
        })
        .collect();
    let page = TenderPage { tenders, next_offset: feed.next_offset };
    if feed.source == FeedSource::Live && let Some(key) = &cache_key {
        feed_cache::put(&source.local_cache, key, &page, use_redis).await;
    }
    respond(page, feed.source, offset.is_some())
}
