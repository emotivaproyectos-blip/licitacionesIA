use std::{sync::Arc, time::Instant};

use laravel::{
    axum::{Json, extract::Request as RawRequest, http::StatusCode, response::{IntoResponse, Response}},
    http::{Request, layer},
    prelude::Router,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tower_http::compression::{CompressionLayer, predicate::SizeAbove};

use crate::core::{
    analysis::{AnalysisServices, timed_response},
    query::query_errors,
    rate_limiter::{Principal, RateLimiter},
    request_body::{body_object, detail, read_body},
};
use super::tender_context::{INSTRUCTION, TenderContext, answer_from_tender};

const BODY_LIMIT: usize = 64 * 1024;
const QUERY_LIMIT: usize = 4_000;

pub(crate) struct TenderChat {
    services: Arc<AnalysisServices>,
    ip_quota: RateLimiter,
}

#[derive(Serialize)]
struct TenderQueryResponse<'a> {
    answer: String,
    model_used: &'a str,
    provider: &'static str,
    success: bool,
    error_detail: Option<String>,
}

impl TenderChat {
    pub(crate) fn new(services: Arc<AnalysisServices>, use_redis: bool) -> Self {
        Self { services, ip_quota: RateLimiter::new("chat", use_redis).with_limit(30) }
    }

    async fn run(&self, request: Request) -> Result<Response, Response> {
        let ip = request.ip();
        let bearer = request.bearer_token().map(str::to_owned);
        let body = read_body(request, BODY_LIMIT).await?;
        self.ip_quota.enforce(Principal::Ip(ip)).await?;
        let account = self.services.access.require_paid_account(bearer.as_deref()).await?;
        let body = body_object(body)?;
        let query = validate(&body)?;
        let reservation = self.services.quota.enforce(Principal::Account(account)).await?;

        let tender = body.get("tender_data").and_then(Value::as_object);
        let result = if let Some(answer) = answer_from_tender(query, tender) {
            TenderQueryResponse {
                answer, model_used: "licitia-tender-data", provider: "licitia", success: true, error_detail: None,
            }
        } else {
            self.analyze_tender(query, tender, body.get("company_profile").and_then(Value::as_object)).await?
        };
        let mut response = Json(result).into_response();
        self.services.quota.write_headers(response.headers_mut(), &reservation);
        Ok(response)
    }

    async fn analyze_tender(
        &self, query: &str, tender: Option<&Map<String, Value>>, company: Option<&Map<String, Value>>,
    ) -> Result<TenderQueryResponse<'_>, Response> {
        let context = TenderContext::new(tender, company).ok_or_else(|| {
            (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response()
        })?;
        let prompt = context.prompt(query);
        let gemini = &self.services.gemini;
        Ok(match gemini.generate(INSTRUCTION, &prompt).await {
            Ok(answer) => TenderQueryResponse {
                answer, model_used: gemini.model(), provider: "google", success: true, error_detail: None,
            },
            Err(error) => TenderQueryResponse {
                answer: context.fallback(query), model_used: "expert-legal-fallback-rules",
                provider: "licitia-legal-engine", success: true, error_detail: Some(error.to_string()),
            },
        })
    }
}

pub(crate) fn routes(router: &mut Router, chat: Arc<TenderChat>) {
    router.post("/chat/tender-query", move |request: RawRequest| {
        let chat = chat.clone();
        async move {
            let started = Instant::now();
            let response = chat.run(Request::from_http(request)).await.unwrap_or_else(|response| response);
            timed_response(response, started)
        }
    }).middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));
}

fn validate(body: &Map<String, Value>) -> Result<&str, Response> {
    let mut errors = Vec::new();
    match body.get("query") {
        None => errors.push(json!({
            "type": "missing", "loc": ["body", "query"], "msg": "Field required", "input": body,
        })),
        Some(Value::String(query)) if query.chars().count() > QUERY_LIMIT => errors.push(json!({
            "type": "string_too_long", "loc": ["body", "query"],
            "msg": format!("String should have at most {QUERY_LIMIT} characters"), "input": query,
            "ctx": {"max_length": QUERY_LIMIT},
        })),
        Some(input) if !input.is_string() => errors.push(json!({
            "type": "string_type", "loc": ["body", "query"], "msg": "Input should be a valid string", "input": input,
        })),
        _ => {},
    }
    for (field, object) in [("tender_id", false), ("tender_data", true), ("company_profile", true), ("provider", false), ("model", false)] {
        if let Some(input) = body.get(field).filter(|input| !input.is_null()) {
            let error = match object {
                true if !input.is_object() => Some(("dict_type", "Input should be a valid dictionary")),
                false if !input.is_string() => Some(("string_type", "Input should be a valid string")),
                _ => None,
            };
            if let Some((kind, message)) = error {
                errors.push(json!({"type": kind, "loc": ["body", field], "msg": message, "input": input}));
            }
        }
    }
    if !errors.is_empty() {
        return Err(query_errors(errors));
    }
    let query = body["query"].as_str().unwrap_or_default()
        .trim_matches(|ch: char| ch.is_whitespace() || ('\u{001c}'..='\u{001f}').contains(&ch));
    if query.is_empty() {
        return Err(detail(StatusCode::BAD_REQUEST, "La consulta no puede estar vacía."));
    }
    Ok(query)
}
