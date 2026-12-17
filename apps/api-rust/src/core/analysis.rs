use std::time::Instant;

use laravel::{
    axum::{http::{HeaderValue, StatusCode}, response::Response},
    config::Env,
};

use super::{access::AccountAccess, gemini::Gemini, rate_limiter::RateLimiter};

pub(crate) struct AnalysisServices {
    pub access: AccountAccess,
    pub gemini: Gemini,
    pub quota: RateLimiter,
    pub document_quota: RateLimiter,
}

pub(crate) fn timed_response(mut response: Response, started: Instant) -> Response {
    if response.status() != StatusCode::INTERNAL_SERVER_ERROR {
        let elapsed = format!("{:.2}ms", started.elapsed().as_secs_f64() * 1000.0);
        if let Ok(value) = HeaderValue::from_str(&elapsed) {
            response.headers_mut().insert("x-response-time", value);
        }
    }
    response
}

pub(crate) fn grouped_integer(value: f64) -> String {
    let rounded = format!("{value:.0}").to_ascii_lowercase();
    let digits = rounded.trim_start_matches('-');
    let mut grouped = if rounded.starts_with('-') { String::from("-") } else { String::new() };
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    grouped
}

impl AnalysisServices {
    pub(crate) fn new(env: &Env, use_redis: bool) -> Self {
        Self {
            access: AccountAccess::from_environment(env),
            gemini: Gemini::from_environment(env),
            quota: RateLimiter::new("account_analysis", use_redis).with_limit(15),
            document_quota: RateLimiter::new("account_document", use_redis).with_limit(8),
        }
    }
}
