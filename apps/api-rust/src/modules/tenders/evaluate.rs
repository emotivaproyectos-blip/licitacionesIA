use std::{sync::Arc, time::Instant};

use laravel::{
    axum::{
        Json, extract::Request as RawRequest,
        http::StatusCode,
        response::{IntoResponse, Response},
    },
    http::{Request, layer},
    prelude::Router,
};
use serde_json::{Value, json};
use tower_http::compression::{CompressionLayer, predicate::SizeAbove};

use crate::core::{
    analysis::{AnalysisServices, timed_response}, query::query_errors,
    rate_limiter::{Principal, RateLimiter}, request_body::{body_object, read_body},
};
use super::matching::EvaluationResult;

const BODY_LIMIT: usize = 8 * 1024;

pub(crate) struct Evaluation {
    services: Arc<AnalysisServices>,
    ip_quota: RateLimiter,
}

impl Evaluation {
    pub(crate) fn new(services: Arc<AnalysisServices>, use_redis: bool) -> Self {
        Self {
            services,
            ip_quota: RateLimiter::new("evaluate", use_redis).with_limit(30),
        }
    }

    async fn run(&self, request: Request) -> Result<Response, Response> {
        let ip = request.ip();
        let bearer = request.bearer_token().map(str::to_owned);
        let body = read_body(request, BODY_LIMIT).await?;
        self.ip_quota.enforce(Principal::Ip(ip)).await?;
        let account = self.services.access.require_authenticated_account(bearer.as_deref()).await?;
        validate_body(body)?;
        let reservation = self.services.quota.enforce(Principal::Account(account.id)).await?;

        let mut result = EvaluationResult::reference_profile();
        if self.services.access.has_paid_plan(&account).await {
            let instruction = "Eres un asistente de análisis de contratación pública. Responde en español.";
            let prompt = format!(
                "Redacta un resumen breve, claro y prudente para una empresa colombiana \
                 que evalúa participar en una licitación. No inventes requisitos ni des \
                 asesoría legal definitiva.\n\nVeredicto: {}\nPuntaje: {:.1}/100\nRazones: {}\nRiesgos: {}",
                result.verdict, result.overall_score, result.detailed_reasons.join(" "),
                if result.identified_risks.is_empty() { "Sin riesgos identificados.".into() } else { result.identified_risks.join(" ") },
            );
            result.summary_reason = self.services.gemini.generate(instruction, &prompt).await.map_err(|_| {
                (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response()
            })?;
        }

        let mut response = Json(result).into_response();
        self.services.quota.write_headers(response.headers_mut(), &reservation);
        Ok(response)
    }
}

pub(crate) fn evaluation_route(router: &mut Router, evaluation: Arc<Evaluation>) {
    router.post("/tenders/evaluate", move |request: RawRequest| {
        let evaluation = evaluation.clone();
        async move {
            let started = Instant::now();
            // Load input here so the 8 KiB limit and FastAPI validation errors apply.
            let response = evaluation.run(Request::from_http(request)).await.unwrap_or_else(|response| response);
            timed_response(response, started)
        }
    }).middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));
}

fn validate_body(body: Option<Value>) -> Result<(), Response> {
    let object = body_object(body)?;
    let mut errors = Vec::new();
    for (field, required) in [("organization_id", true), ("tender_id", true), ("model_provider", false), ("model_name", false)] {
        match object.get(field) {
            None if required => errors.push(json!({
                "type": "missing", "loc": ["body", field], "msg": "Field required", "input": object,
            })),
            Some(value) if !(value.is_string() || !required && value.is_null()) => errors.push(json!({
                "type": "string_type", "loc": ["body", field], "msg": "Input should be a valid string", "input": value,
            })),
            _ => {},
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(query_errors(errors)) }
}
