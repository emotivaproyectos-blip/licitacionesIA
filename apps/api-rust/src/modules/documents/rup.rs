use std::{sync::Arc, time::Instant};

use laravel::{
    axum::{Json, extract::Request as RawRequest, http::StatusCode, response::{IntoResponse, Response}},
    http::{Middleware, MiddlewareConfig, Next, Request, Response as LaravelResponse, layer,
           middleware::{ConvertEmptyStringsToNull, LimitBody, LimitUploads, SpoofMethods, Timeout, TrimStrings}},
    prelude::Router,
};
use serde_json::{Map, Value, json};
use tower_http::compression::{CompressionLayer, predicate::SizeAbove};

use crate::core::{
    analysis::{AnalysisServices, timed_response},
    query::query_errors,
    rate_limiter::{Principal, RateLimiter, Reservation},
    request_body::{body_object, check_content_length, detail, read_body},
};
use super::{pdf_upload::{PdfUpload, UPLOAD_BODY_LIMIT}, rup_parser::ExtractedRupData, rup_prompt::rup_prompt};

const BODY_LIMIT: usize = 1024 * 1024;
const TEXT_LIMIT: usize = 250_000;
const FILENAME_LIMIT: usize = 255;
const PROVIDER_TEXT_LIMIT: usize = 25_000;
const DEFAULT_FILENAME: &str = "Certificado_RUP.pdf";

pub(crate) struct RupExtraction {
    pub(super) services: Arc<AnalysisServices>,
    text_ip_quota: RateLimiter,
    file_ip_quota: RateLimiter,
    pub(super) pdf: PdfUpload,
    pub(super) profile_ip_quota: RateLimiter,
}

struct Certificate<'a> {
    text: &'a str,
    filename: Option<&'a str>,
    characters: usize,
}

impl RupExtraction {
    pub(crate) fn new(services: Arc<AnalysisServices>, use_redis: bool) -> Self {
        Self {
            services,
            text_ip_quota: RateLimiter::new("rup_text", use_redis).with_limit(20),
            file_ip_quota: RateLimiter::new("rup_file", use_redis).with_limit(15),
            profile_ip_quota: RateLimiter::new("profile_file", use_redis).with_limit(15),
            pdf: PdfUpload::new(),
        }
    }

    async fn run_text(&self, request: Request) -> Result<Response, Response> {
        let ip = request.ip();
        let bearer = request.bearer_token().map(str::to_owned);
        let body = read_body(request, BODY_LIMIT).await?;
        self.text_ip_quota.enforce(Principal::Ip(ip)).await?;
        let account = self.services.access.require_account(bearer.as_deref()).await?;
        let body = body_object(body)?;
        let certificate = Certificate::validate(&body)?;
        if certificate.trimmed_length() < 10 {
            return Err(detail(StatusCode::BAD_REQUEST, "El texto del documento RUP es insuficiente."));
        }
        let reservation = self.services.document_quota.enforce(Principal::Account(account)).await?;
        Ok(self.extracted_response(certificate, &reservation).await)
    }

    async fn run_pdf(&self, request: Request) -> Result<Response, Response> {
        check_content_length(request.headers(), UPLOAD_BODY_LIMIT)?;
        self.file_ip_quota.enforce(Principal::Ip(request.ip())).await?;
        let account = self.services.access.require_account(request.bearer_token()).await?;
        let reservation = self.services.document_quota.enforce(Principal::Account(account)).await?;
        let (text, filename) = self.pdf.extract(request).await?;
        let certificate = Certificate { text: &text, filename: Some(&filename), characters: text.chars().count() };
        Ok(self.extracted_response(certificate, &reservation).await)
    }

    async fn extracted_response(&self, certificate: Certificate<'_>, reservation: &Reservation) -> Response {
        let gemini = &self.services.gemini;
        let extracted = if certificate.trimmed_length() >= 50 && gemini.rup_available() {
            let end = certificate.text.char_indices().nth(PROVIDER_TEXT_LIMIT).map_or(certificate.text.len(), |(index, _)| index);
            let filename = certificate.filename.filter(|name| !name.is_empty()).unwrap_or(DEFAULT_FILENAME);
            let prompt = rup_prompt(&certificate.text[..end], filename);
            gemini.rup_json(&prompt).await.and_then(|raw| ExtractedRupData::from_provider(&raw, certificate.characters))
        } else {
            None
        };
        let data = extracted.unwrap_or_else(|| ExtractedRupData::from_text(certificate.text, certificate.filename, certificate.characters));
        let mut response = Json(data).into_response();
        self.services.document_quota.write_headers(response.headers_mut(), reservation);
        response
    }
}

impl<'a> Certificate<'a> {
    fn trimmed_length(&self) -> usize {
        self.text.trim_matches(|ch: char| ch.is_whitespace() || ('\u{001c}'..='\u{001f}').contains(&ch))
            .chars().take(50).count()
    }

    fn validate(body: &'a Map<String, Value>) -> Result<Self, Response> {
        let mut errors = Vec::new();
        let text = body.get("text").and_then(Value::as_str);
        let characters = text.map_or(0, |text| text.chars().count());
        match body.get("text") {
            None => errors.push(json!({"type": "missing", "loc": ["body", "text"], "msg": "Field required", "input": body})),
            Some(Value::String(value)) if characters > TEXT_LIMIT => errors.push(too_long("text", TEXT_LIMIT, value)),
            Some(input) if !input.is_string() => errors.push(wrong_type("text", input)),
            _ => {},
        }

        let filename = match body.get("filename") {
            None => Some(DEFAULT_FILENAME),
            Some(Value::Null) => None,
            Some(Value::String(filename)) => {
                if filename.chars().count() > FILENAME_LIMIT {
                    errors.push(too_long("filename", FILENAME_LIMIT, filename));
                }
                Some(filename.as_str())
            }
            Some(input) => {
                errors.push(wrong_type("filename", input));
                None
            }
        };
        if !errors.is_empty() {
            return Err(query_errors(errors));
        }
        Ok(Self { text: text.unwrap_or_default(), filename, characters })
    }
}

fn too_long(field: &str, limit: usize, input: &str) -> Value {
    json!({"type": "string_too_long", "loc": ["body", field], "input": input,
           "msg": format!("String should have at most {limit} characters"), "ctx": {"max_length": limit}})
}

fn wrong_type(field: &str, input: &Value) -> Value {
    json!({"type": "string_type", "loc": ["body", field], "msg": "Input should be a valid string", "input": input})
}

struct SpoofMethodsExceptRupUpload;

impl Middleware for SpoofMethodsExceptRupUpload {
    async fn handle(&self, request: Request, next: Next) -> laravel::Result<LaravelResponse> {
        if matches!(request.uri().path(), "/api/v1/rup/upload-extract" | "/api/v1/proponent-profile/upload-extract") {
            // Authentication, quotas and upload deadlines apply before reading the multipart body.
            return Ok(next.run(request).await);
        }
        SpoofMethods.handle(request, next).await
    }
}

pub(crate) fn configure_rup_upload(middleware: &mut MiddlewareConfig) {
    middleware.remove::<SpoofMethods>().remove::<TrimStrings>().remove::<ConvertEmptyStringsToNull>()
        .append((SpoofMethodsExceptRupUpload, TrimStrings::default(), ConvertEmptyStringsToNull::default()));
}

pub(crate) fn rup_routes(router: &mut Router, rup: Arc<RupExtraction>) {
    super::profile::routes(router, rup.clone());
    let text = rup.clone();
    router.post("/rup/extract", move |request: RawRequest| {
        let rup = text.clone();
        async move {
            let started = Instant::now();
            let response = rup.run_text(Request::from_http(request)).await.unwrap_or_else(|response| response);
            timed_response(response, started)
        }
    }).middleware(layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))));
    router.post("/rup/upload-extract", move |request: RawRequest| {
        let rup = rup.clone();
        async move {
            let started = Instant::now();
            let response = rup.run_pdf(Request::from_http(request)).await.unwrap_or_else(|response| response);
            timed_response(response, started)
        }
    }).middleware((
        // Preserve the upload's size errors and its separate receive, parser and provider deadlines.
        LimitBody::none(), LimitUploads::none(), Timeout::none(),
        layer(CompressionLayer::new().compress_when(SizeAbove::new(1000))),
    ));
}
