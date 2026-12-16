use std::time::{Duration, Instant};

use laravel::{
    axum::{Json, extract::RawQuery, http::HeaderValue, response::{IntoResponse, Response}},
    cache, prelude::Router, redis,
};
use serde::Serialize;
use serde_json::json;
use tokio::time::timeout;
use url::form_urlencoded;

use crate::core::{cache::{CacheStats, LocalCache}, operator::RequireOperator, query::query_errors};
use super::secop::{SecopSource, feed_cache::{self, ALL_FEEDS, Feed}};

#[derive(Serialize)]
struct CacheHealth {
    #[serde(flatten)]
    stats: CacheStats,
    redis_connected: bool,
}

pub fn routes(route: &mut Router, source: &SecopSource, shared_redis: bool, operator_token: Option<String>) {
    let local_cache = source.local_cache.clone();
    let health_cache = local_cache.clone();
    route.get("/health/cache", move || {
        let local_cache = health_cache.clone();
        async move {
            let started = Instant::now();
            let stats = local_cache.stats();
            let redis_connected = redis_available(shared_redis).await;
            timed_json(CacheHealth { stats, redis_connected }, started)
        }
    });

    route
        .post("/cache/clear", move |RawQuery(query): RawQuery| {
            let local_cache = local_cache.clone();
            async move { clear_cache(&local_cache, query.as_deref().unwrap_or_default(), shared_redis).await }
        })
        .middleware(RequireOperator::new(operator_token.clone()));

    let health_source = source.clone();
    route.get("/health/circuit-breaker", move || {
        let source = health_source.clone();
        async move {
            let started = Instant::now();
            timed_json(source.circuit_telemetry(), started)
        }
    });

    let reset_source = source.clone();
    route
        .post("/health/circuit-breaker/reset", move || {
            let source = reset_source.clone();
            async move {
                let started = Instant::now();
                source.reset_circuit();
                timed_json(json!({
                    "status": "ok",
                    "message": "Circuit breaker reiniciado a CLOSED (Operación normal).",
                }), started)
            }
        })
        .middleware(RequireOperator::new(operator_token));
}

async fn clear_cache(local_cache: &LocalCache, raw_query: &str, shared_redis: bool) -> Response {
    let started = Instant::now();
    let prefix = form_urlencoded::parse(raw_query.as_bytes())
        .filter_map(|(key, value)| (key == "prefix").then_some(value))
        .last();
    let feeds: &[Feed] = match prefix.as_deref() {
        None => &ALL_FEEDS,
        Some("tenders_list") => &[Feed::Tenders],
        Some("secop_live") => &[Feed::Live],
        Some(value) => {
            return query_errors(vec![json!({
                "type": "literal_error",
                "loc": ["query", "prefix"],
                "msg": "Input should be 'tenders_list' or 'secop_live'",
                "input": value,
                "ctx": {"expected": "'tenders_list' or 'secop_live'"},
            })]);
        }
    };
    let cleared_keys = feed_cache::clear(local_cache, feeds, shared_redis).await;
    timed_json(json!({"status": "ok", "cleared_keys": cleared_keys}), started)
}

pub async fn root() -> Response {
    let started = Instant::now();
    let mut response = timed_json(json!({
        "status": "online",
        "service": "Emotiva LicitIA Backend Engine",
        "version": "1.0.0",
        "ingestion_sources": [
            "SECOP II (datos.gov.co - p6dx-8zbt)",
            "SECOP I (datos.gov.co - rpmr-utcd / contratos.gov.co)",
        ],
        "architecture": "Clean FastAPI + Hybrid Redis/RAM Cache + LangGraph + Supabase pgvector",
        "optimization": "GZip Compression, Sliding Window Rate Limiting, Sub-10ms L1/L2 Cache",
    }), started);
    response.headers_mut().insert("x-licitia-runtime", HeaderValue::from_static("laravel-rust"));
    response
}

async fn redis_available(shared_redis: bool) -> bool {
    let connection = if cache::manager().default_store_name() == "redis" {
        redis::connection("cache")
    } else if shared_redis {
        redis::default_connection()
    } else {
        return false;
    };
    let Ok(connection) = connection else { return false };
    let pong = timeout(Duration::from_millis(250), connection.command::<String>("PING")).await;
    matches!(pong, Ok(Ok(response)) if response == "PONG")
}

fn timed_json(value: impl Serialize, started: Instant) -> Response {
    let mut response = Json(value).into_response();
    let elapsed = format!("{:.2}ms", started.elapsed().as_secs_f64() * 1000.0);
    if let Ok(header) = HeaderValue::from_str(&elapsed) {
        response.headers_mut().insert("x-response-time", header);
    }
    response
}
