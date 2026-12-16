use laravel::axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

pub fn parse_limit(raw: &str) -> Result<i64, Response> {
    parse_limit_value(raw).map_err(|error| query_errors(vec![error]))
}

pub fn parse_limit_value(raw: &str) -> Result<i64, Value> {
    parse_integer(raw).ok_or_else(|| json!({
        "type": "int_parsing",
        "loc": ["query", "limit"],
        "msg": "Input should be a valid integer, unable to parse string as an integer",
        "input": raw,
    }))
}

pub fn query_errors(errors: Vec<Value>) -> Response {
    (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"detail": errors}))).into_response()
}

fn parse_integer(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    let integer = match raw.split_once('.') {
        Some((integer, fraction)) if !fraction.is_empty() && fraction.bytes().all(|byte| byte == b'0') => integer,
        Some(_) => return None,
        None => raw,
    };
    if !integer.contains('_') {
        return integer.parse().ok();
    }
    let bytes = integer.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'_' && (index == 0 || !bytes[index - 1].is_ascii_digit()
            || !bytes.get(index + 1).is_some_and(u8::is_ascii_digit))
        {
            return None;
        }
    }
    integer.replace('_', "").parse().ok()
}
