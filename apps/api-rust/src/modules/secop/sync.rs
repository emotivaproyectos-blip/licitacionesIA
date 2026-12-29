use jiff::ZonedDateTime;
use laravel::axum::{Json, http::StatusCode, response::{IntoResponse, Response}};
use serde_json::json;
use url::form_urlencoded;

use crate::core::query::parse_limit;
use super::{FeedSource, SecopSource, SecopUnavailable, TenderModality, TenderQuery, feed_cache};

pub(super) async fn run(source: &SecopSource, raw_query: &str, use_redis: bool) -> Response {
    let limit = match sync_limit(raw_query) {
        Ok(limit) => limit,
        Err(response) => return response,
    };

    if !feed_cache::invalidate(use_redis).await {
        let body = json!({"detail": "No se pudo invalidar la caché de SECOP."});
        return (StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response();
    }

    let feed = source.fetch(&TenderQuery {
        limit,
        department: None,
        search: None,
        platform: "all",
        modality: TenderModality::All,
        offset: None,
    }).await;
    let Ok(feed) = feed else { return SecopUnavailable.into_response() };
    if feed.source != FeedSource::Live {
        return SecopUnavailable.into_response();
    }

    let now = ZonedDateTime::now().datetime();
    let timestamp = now.strftime("%Y-%m-%dT%H:%M:%S%.6f").to_string();
    Json(json!({
        "status": "success",
        "synced_count": feed.rows.len(),
        "platform": "SECOP_II",
        "timestamp": timestamp,
    })).into_response()
}

fn sync_limit(raw_query: &str) -> Result<i64, Response> {
    let input = form_urlencoded::parse(raw_query.as_bytes())
        .filter_map(|(key, value)| (key == "limit").then_some(value))
        .last();
    let Some(input) = input else { return Ok(50) };
    let limit = parse_limit(&input)?;
    let (error, message, context) = match limit {
        ..=0 => ("greater_than_equal", "Input should be greater than or equal to 1", json!({"ge": 1})),
        101.. => ("less_than_equal", "Input should be less than or equal to 100", json!({"le": 100})),
        _ => return Ok(limit),
    };
    let body = json!({"detail": [{
        "type": error,
        "loc": ["query", "limit"],
        "msg": message,
        "input": input,
        "ctx": context,
    }]});
    Err((StatusCode::UNPROCESSABLE_ENTITY, Json(body)).into_response())
}
