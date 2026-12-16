use laravel::{
    axum::{Json, http::{StatusCode, header::AUTHORIZATION}},
    http::{Middleware, Next, Request, Response},
};
use serde_json::json;
use subtle::ConstantTimeEq;

pub struct RequireOperator(Option<String>);

impl RequireOperator {
    pub fn new(token: Option<String>) -> Self {
        Self(token.filter(|token| token.chars().count() >= 32))
    }
}

impl Middleware for RequireOperator {
    async fn handle(&self, request: Request, next: Next) -> laravel::Result<Response> {
        if let Some(expected) = &self.0
            && let Some(header) = request.headers().get(AUTHORIZATION)
        {
            // Starlette decodes HTTP header bytes as Latin-1.
            let header: String = header.as_bytes().iter().copied().map(char::from).collect();
            if let Some((scheme, token)) = header.split_once(' ')
                && scheme.eq_ignore_ascii_case("bearer")
                && bool::from(token.trim().as_bytes().ct_eq(expected.as_bytes()))
            {
                return Ok(next.run(request).await);
            }
        }

        let body = json!({"detail": "Operación de mantenimiento reservada."});
        Ok(Response::new((StatusCode::FORBIDDEN, Json(body))))
    }
}
