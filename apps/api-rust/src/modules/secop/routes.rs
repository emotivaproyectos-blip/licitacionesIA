use std::collections::BTreeMap;

use laravel::axum::{Json, extract::RawQuery, http::{HeaderName, HeaderValue, StatusCode}, response::{IntoResponse, Response}};
use laravel::{http::layer, prelude::*};
use serde::Serialize;
use serde_json::json;
use tower_http::compression::{CompressionLayer, predicate::SizeAbove};
use url::form_urlencoded;

use crate::core::{operator::RequireOperator, query::parse_limit, rate_limiter::RateLimiter};
use super::feed_cache::{self, Feed};
use super::{FeedSource, SecopSource, SecopTender, TenderModality, TenderQuery};

pub(crate) const SECOP_DATA_SOURCE: HeaderName = HeaderName::from_static("x-secop-data-source");

pub(crate) struct SecopUnavailable;

impl IntoResponse for SecopUnavailable {
    fn into_response(self) -> Response {
        (StatusCode::SERVICE_UNAVAILABLE, Json(json!({
            "code": "SECOP_UNAVAILABLE",
            "detail": "SECOP no está disponible en este momento."
        }))).into_response()
    }
}

pub(crate) fn feed_response<T: Serialize>(data: T, source: FeedSource) -> Response {
    let mut response = Json(data).into_response();
    let value = match source {
        FeedSource::Live => return response,
        FeedSource::Snapshot => "snapshot",
        FeedSource::Partial => "partial",
    };
    response.headers_mut().insert(SECOP_DATA_SOURCE, HeaderValue::from_static(value));
    response
}

pub fn routes(route: &mut Router, source: &SecopSource, use_redis: bool, operator_token: Option<String>) {
    let live_source = source.clone();
    route
        .get("/secop/live", move |RawQuery(query): RawQuery| {
            let source = live_source.clone();
            async move { live_tenders(&source, query.as_deref().unwrap_or_default(), use_redis).await }
        })
        .middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))))
        .middleware(RateLimiter::new("secop_live", use_redis));

    let sync_source = source.clone();
    route
        .post("/secop/sync", move |RawQuery(query): RawQuery| {
            let source = sync_source.clone();
            async move { super::sync::run(&source, query.as_deref().unwrap_or_default(), use_redis).await }
        })
        .middleware(RequireOperator::new(operator_token));

    let tracking_source = source.clone();
    route.get("/secop/tracking/{process_number}", move |process_number| {
        let source = tracking_source.clone();
        async move { super::tracking::status(&source, process_number).await }
    });

    let minima_source = source.clone();
    route
        .get("/secop/minima-cuantia", move |RawQuery(query): RawQuery| {
            let source = minima_source.clone();
            async move { minima_tenders(&source, query.as_deref().unwrap_or_default()).await }
        })
        .middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));

    let competitor_source = source.clone();
    route
        .get("/intelligence/competitors", move |RawQuery(query): RawQuery| {
            let source = competitor_source.clone();
            async move { super::intelligence::competitors(&source, query.as_deref().unwrap_or_default()).await }
        })
        .middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));

    let entity_source = source.clone();
    route
        .get("/intelligence/entities", move |RawQuery(query): RawQuery| {
            let source = entity_source.clone();
            async move { super::intelligence::entities(&source, query.as_deref().unwrap_or_default()).await }
        })
        .middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));

    let paa_source = source.clone();
    route
        .get("/intelligence/paa", move |RawQuery(query): RawQuery| {
            let source = paa_source.clone();
            async move { super::intelligence::paa(&source, query.as_deref().unwrap_or_default()).await }
        })
        .middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));
}

async fn live_tenders(source: &SecopSource, raw_query: &str, use_redis: bool) -> Response {
    let mut query: BTreeMap<_, _> = form_urlencoded::parse(raw_query.as_bytes())
        .filter(|(key, _)| matches!(key.as_ref(), "limit" | "department" | "q" | "platform"))
        .collect();
    query.entry("limit".into()).or_insert("25".into());
    query.entry("platform".into()).or_insert("all".into());
    let limit = match parse_limit(&query["limit"]) {
        Ok(limit) => limit,
        Err(response) => return response,
    };

    let filters = TenderQuery {
        limit,
        department: query.get("department").map(AsRef::as_ref),
        search: query.get("q").map(AsRef::as_ref),
        platform: &query["platform"],
        modality: TenderModality::All,
        offset: None,
    };
    let source_query = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(&query)
        .finish();
    let cache_key = Feed::Live.key(&source_query, use_redis).await;

    if let Some(key) = &cache_key
        && let Some(tenders) = feed_cache::get::<Vec<SecopTender>>(&source.local_cache, key, use_redis).await
    {
        return Json(tenders).into_response();
    }

    let feed = match source.fetch(&filters).await {
        Ok(feed) => feed,
        Err(error) => return error.into_response(),
    };
    if feed.source == FeedSource::Live && let Some(key) = &cache_key {
        feed_cache::put(&source.local_cache, key, &feed.rows, use_redis).await;
    }
    feed_response(feed.rows, feed.source)
}

async fn minima_tenders(source: &SecopSource, raw_query: &str) -> Response {
    let query: BTreeMap<_, _> = form_urlencoded::parse(raw_query.as_bytes())
        .filter(|(key, _)| matches!(key.as_ref(), "limit" | "department" | "q"))
        .collect();
    let limit = match parse_limit(query.get("limit").map_or("35", AsRef::as_ref)) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    match source.fetch_minima(
        limit,
        query.get("department").map(AsRef::as_ref),
        query.get("q").map(AsRef::as_ref),
    ).await {
        Ok(feed) => feed_response(feed.rows, feed.source),
        Err(error) => error.into_response(),
    }
}
