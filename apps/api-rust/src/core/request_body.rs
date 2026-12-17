use std::error::Error;

use laravel::{
    axum::{
        Json, body::to_bytes,
        http::{HeaderMap, StatusCode, header::{CONTENT_LENGTH, CONTENT_TYPE}},
        response::{IntoResponse, Response},
    },
    http::Request,
};
use serde_json::{Map, Value, json};

use super::query::query_errors;

const TOO_LARGE: &str = "La solicitud supera el tamaño permitido.";

pub(crate) async fn read_body(request: Request, limit: usize) -> Result<Option<Value>, Response> {
    let request = request.into_http();
    check_content_length(request.headers(), limit)?;
    let is_json = request.headers().get(CONTENT_TYPE).is_none_or(|value| {
        value.to_str().ok().is_some_and(|value| {
            let media_type = value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
            value.is_empty() || media_type.strip_prefix("application/")
                .is_some_and(|subtype| subtype == "json" || subtype.ends_with("+json"))
        })
    });
    let body = to_bytes(request.into_body(), limit).await.map_err(|error| {
        if error.source().is_some_and(|cause| cause.is::<http_body_util::LengthLimitError>()) {
            body_too_large()
        } else {
            detail(StatusCode::BAD_REQUEST, "There was an error parsing the body")
        }
    })?;
    if body.is_empty() {
        return Ok(None);
    }
    let body = std::str::from_utf8(&body)
        .map_err(|_| detail(StatusCode::BAD_REQUEST, "There was an error parsing the body"))?;
    if !is_json {
        return Ok(Some(Value::String(body.into())));
    }
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    serde_json::from_str(body).map(Some).map_err(|error| invalid_json(body, &error))
}

pub(crate) fn check_content_length(headers: &HeaderMap, limit: usize) -> Result<(), Response> {
    if let Some(length) = headers.get(CONTENT_LENGTH) {
        let length = length.to_str().ok().filter(|length| {
            length.len() <= 12 && length.bytes().all(|byte| byte.is_ascii_digit())
        }).and_then(|length| length.parse::<u64>().ok()).ok_or_else(|| {
            detail(StatusCode::BAD_REQUEST, "Tamaño de solicitud inválido.")
        })?;
        if length > limit as u64 {
            return Err(body_too_large());
        }
    }
    Ok(())
}

pub(crate) fn body_too_large() -> Response {
    detail(StatusCode::PAYLOAD_TOO_LARGE, TOO_LARGE)
}

fn invalid_json(body: &str, error: &serde_json::Error) -> Response {
    let error_text = error.to_string();
    let byte_offset = body.split_inclusive('\n').take(error.line().saturating_sub(1)).map(str::len).sum::<usize>();
    let byte_offset = if error.is_eof() { body.len() } else { byte_offset + error.column().saturating_sub(1) };
    let offset = body.char_indices().take_while(|(index, _)| *index < byte_offset).count();
    let reason = if error_text.starts_with("key must be a string")
        || (error.is_eof() && error_text.starts_with("EOF while parsing an object") && body.trim_end().ends_with(['{', ',']))
    {
        "Expecting property name enclosed in double quotes"
    } else if error_text.starts_with("trailing characters") {
        "Extra data"
    } else if error_text.starts_with("expected `:`") {
        "Expecting ':' delimiter"
    } else if error_text.starts_with("expected `,`") {
        "Expecting ',' delimiter"
    } else {
        "Expecting value"
    };
    query_errors(vec![json!({
        "type": "json_invalid", "loc": ["body", offset], "msg": "JSON decode error",
        "input": {}, "ctx": {"error": reason},
    })])
}

pub(crate) fn body_object(body: Option<Value>) -> Result<Map<String, Value>, Response> {
    match body {
        Some(Value::Object(object)) => Ok(object),
        Some(input) => Err(query_errors(vec![json!({
            "type": "model_attributes_type", "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from", "input": input,
        })])),
        None => Err(query_errors(vec![json!({
            "type": "missing", "loc": ["body"], "msg": "Field required", "input": null,
        })])),
    }
}

pub(crate) fn detail(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"detail": message}))).into_response()
}

pub(crate) fn integer_field(value: &Value) -> Result<i64, (&'static str, &'static str)> {
    if let Some(value) = value.as_i64() {
        return Ok(value);
    }
    if let Some(value) = value.as_bool() {
        return Ok(i64::from(value));
    }
    if let Some(value) = value.as_f64() {
        return if value.fract() == 0.0 {
            Ok(value as i64)
        } else {
            Err(("int_from_float", "Input should be a valid integer, got a number with a fractional part"))
        };
    }
    if let Some(value) = value.as_str() {
        let value = value.trim();
        return value.parse().or_else(|_| {
            value.split_once('.').filter(|(_, fraction)| !fraction.is_empty() && fraction.bytes().all(|byte| byte == b'0'))
                .and_then(|(whole, _)| whole.parse().ok()).ok_or(())
        }).map_err(|_| ("int_parsing", "Input should be a valid integer, unable to parse string as an integer"));
    }
    Err(("int_type", "Input should be a valid integer"))
}

pub(crate) fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}
