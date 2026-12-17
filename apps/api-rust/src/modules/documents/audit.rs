use std::{error::Error, sync::Arc, time::Instant};

use jiff::ZonedDateTime;
use laravel::{
    axum::{Json, extract::Request as RawRequest, http::StatusCode, response::{IntoResponse, Response}},
    config::Env,
    http::{Request, layer},
    prelude::Router,
};
use serde_json::{Map, Value, json};
use tower_http::compression::{CompressionLayer, predicate::SizeAbove};

use crate::core::{
    analysis::{AnalysisServices, timed_response},
    query::query_errors,
    rate_limiter::{Principal, RateLimiter},
    request_body::{json_truthy, read_body},
};
use super::{catalog::{self, Source}, dossier_source::DossierSource};

const BODY_LIMIT: usize = 64 * 1024;

pub(crate) struct DocumentAudit {
    services: Arc<AnalysisServices>,
    source: DossierSource,
    ip_quota: RateLimiter,
}

impl DocumentAudit {
    pub(crate) fn new(env: &Env, services: Arc<AnalysisServices>, use_redis: bool) -> Result<Self, Box<dyn Error>> {
        Ok(Self { services, source: DossierSource::new(env)?, ip_quota: RateLimiter::new("audit", use_redis).with_limit(30) })
    }

    async fn run(&self, request: Request) -> Result<Response, Response> {
        let ip = request.ip();
        let bearer = request.bearer_token().map(str::to_owned);
        let body = read_body(request, BODY_LIMIT).await?;
        self.ip_quota.enforce(Principal::Ip(ip)).await?;
        let account = self.services.access.require_account(bearer.as_deref()).await?;
        let body = dictionary(body)?;
        let reservation = self.services.quota.enforce(Principal::Account(account)).await?;
        let tender = match body.get("tender_data").filter(|value| json_truthy(value)) {
            None => &body,
            Some(value) => value.as_object().ok_or_else(internal_error)?,
        };

        let truthy_field = |key| tender.get(key).filter(|value| json_truthy(value));
        let secop_id = text(truthy_field("secop_id"), "");
        let process = text(truthy_field("process_number").or_else(|| truthy_field("secop_id")), "PROCESO");
        let advertised_url = text(truthy_field("process_url"), "");
        let platform = truthy_field("source_platform").cloned().unwrap_or_else(|| Value::from("SECOP_II"));
        let title = lower_field(tender, "title")?;
        lower_field(tender, "description")?;
        let contract_type = lower_field(tender, "contract_type")?;
        let budget = budget(truthy_field("budget_cop")).ok_or_else(internal_error)?;
        let exemption = catalog::rup_exemption(tender);

        let (files, notice) = self.source.files(platform.as_str().unwrap_or_default(), &advertised_url, [&secop_id, &process]).await;
        let documents = catalog::documents(&process, &notice, files, exemption, &title, &contract_type, budget);
        let (mut generated, mut attached, mut references) = (0, 0, 0);
        for document in &documents {
            match document.source {
                Source::AgentGenerated => generated += 1,
                Source::UserAttached => attached += 1,
                Source::PliegoReference => references += 1,
            }
        }
        let total = documents.len();
        let mut summary = format!("Pliego auditado para {process}. Se detectaron {total} documentos específicos ({generated} generables por el Agente + {attached} a adjuntar por el proponente");
        if references > 0 {
            summary.push_str(&format!(" + {references} de referencia del pliego"));
        }
        summary.push_str(").");

        let mut response = Json(json!({
            "tender_id": truthy_field("id").or_else(|| tender.get("secop_id")),
            "process_number": process,
            "entity_name": truthy_field("entity_name").cloned().unwrap_or_else(|| Value::from("Entidad Contratante")),
            "source_platform": platform, "notice_uid": notice,
            "total_documents": total, "agent_generated_count": generated, "user_attached_count": attached,
            "pliego_reference_count": references, "documents": documents, "audit_summary": summary,
            "audited_at": ZonedDateTime::now().strftime("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
        })).into_response();
        self.services.quota.write_headers(response.headers_mut(), &reservation);
        Ok(response)
    }
}

pub(crate) fn routes(router: &mut Router, auditor: Arc<DocumentAudit>) {
    router.post("/secop/audit-documents", move |request: RawRequest| {
        let auditor = auditor.clone();
        async move {
            let started = Instant::now();
            let response = auditor.run(Request::from_http(request)).await.unwrap_or_else(|response| response);
            timed_response(response, started)
        }
    }).middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));
}

fn dictionary(body: Option<Value>) -> Result<Map<String, Value>, Response> {
    match body {
        Some(Value::Object(body)) => Ok(body),
        Some(input) => Err(query_errors(vec![json!({
            "type": "dict_type", "loc": ["body"], "msg": "Input should be a valid dictionary", "input": input,
        })])),
        None => Err(query_errors(vec![json!({
            "type": "missing", "loc": ["body"], "msg": "Field required", "input": null,
        })])),
    }
}

fn text(input: Option<&Value>, default: &str) -> String {
    match input {
        None => default.to_owned(),
        Some(Value::String(value)) => value.clone(),
        Some(Value::Bool(true)) => "True".into(),
        Some(value) => value.to_string(),
    }
}

fn lower_field(tender: &Map<String, Value>, key: &str) -> Result<String, Response> {
    match tender.get(key).filter(|value| json_truthy(value)) {
        None => Ok(String::new()),
        Some(Value::String(value)) => Ok(value.to_lowercase()),
        Some(_) => Err(internal_error()),
    }
}

fn budget(input: Option<&Value>) -> Option<f64> {
    match input {
        None => Some(0.0),
        Some(Value::Bool(value)) => Some(if *value { 1.0 } else { 0.0 }),
        Some(Value::String(value)) => {
            let value = value.trim();
            let bytes = value.as_bytes();
            if bytes.iter().enumerate().any(|(index, byte)| *byte == b'_'
                && (index == 0 || !bytes[index - 1].is_ascii_digit() || !bytes.get(index + 1).is_some_and(u8::is_ascii_digit)))
            {
                return None;
            }
            value.replace('_', "").parse().ok()
        }
        Some(value) => value.as_f64(),
    }
}

fn internal_error() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response()
}
