use std::time::{Instant, SystemTime, UNIX_EPOCH};

use laravel::{axum::{Json, extract::Request as RawRequest, response::{IntoResponse, Response}}, http::Request, prelude::Router};
use serde_json::{Value, json};

use crate::core::{analysis::timed_response, query::query_errors, request_body::{body_object, read_body}};

const TARGET: &str = "emotivaproyectos@gmail.com";

pub(crate) fn routes(router: &mut Router) {
    router.post("/support/send-ticket", |request: RawRequest| async move {
        let started = Instant::now();
        let response = ticket(Request::from_http(request)).await.unwrap_or_else(|response| response);
        timed_response(response, started)
    });
}

async fn ticket(request: Request) -> Result<Response, Response> {
    let body = body_object(read_body(request, 2 * 1024 * 1024).await?)?;
    let mut errors = Vec::new();
    for (field, required) in [("company_name", true), ("company_nit", false), ("sender_email", true), ("phone", false),
                               ("subject", true), ("message", true), ("category", false)] {
        match body.get(field) {
            None if required => errors.push(json!({"type":"missing", "loc":["body", field], "msg":"Field required", "input":body})),
            Some(input) if !input.is_string() && (required || !input.is_null()) => errors.push(json!({
                "type":"string_type", "loc":["body", field], "msg":"Input should be a valid string", "input":input,
            })),
            _ => {},
        }
    }
    if !errors.is_empty() {
        return Err(query_errors(errors));
    }
    let subject = body.get("subject").and_then(Value::as_str).unwrap_or_default();
    let company = body.get("company_name").and_then(Value::as_str).unwrap_or_default();
    eprintln!("[Soporte Emotiva] Solicitud registrada para {TARGET}: {company:?} {subject:?}");
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64();
    Ok(Json(json!({"status":"success", "message":format!("Solicitud de ayuda registrada exitosamente. Canalizada a {TARGET}"),
                   "target_email":TARGET, "timestamp":timestamp})).into_response())
}
