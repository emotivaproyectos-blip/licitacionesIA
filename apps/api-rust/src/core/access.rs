use jiff::Timestamp;
use laravel::{
    axum::{Json, http::{HeaderValue, StatusCode, header::WWW_AUTHENTICATE}, response::{IntoResponse, Response}},
    config::Env,
    http::client::{Client, PendingRequest},
    time::ToSpan,
};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

pub(crate) struct AccountAccess {
    client: Client,
    base_url: Option<Url>,
    auth_key: Option<String>,
    service_key: Option<String>,
}

impl AccountAccess {
    pub(crate) fn from_environment(env: &Env) -> Self {
        let base_url = env.get::<String>("SUPABASE_URL").and_then(|value| {
            let url = value.trim_end_matches('/');
            let url = url.strip_suffix("/rest/v1").unwrap_or(url);
            Url::parse(&format!("{url}/")).ok()
        });
        let service_key = env.get::<String>("SUPABASE_SERVICE_ROLE_KEY").filter(|key| !key.is_empty());
        let auth_key = env.get::<String>("SUPABASE_ANON_KEY").filter(|key| !key.is_empty())
            .or_else(|| service_key.clone());
        Self {
            client: Client::for_provider().timeout(5.seconds()).connect_timeout(5.seconds()),
            base_url,
            auth_key,
            service_key,
        }
    }

    pub(crate) async fn require_account(&self, bearer: Option<&str>) -> Result<Uuid, Response> {
        let Some(token) = bearer.map(str::trim).filter(|token| !token.is_empty() && token.len() <= 16_384) else {
            return Err(unauthorized("Inicia sesión para continuar."));
        };
        let (Some(base), Some(key)) = (&self.base_url, &self.auth_key) else {
            return Err(detail(StatusCode::SERVICE_UNAVAILABLE, "La verificación de cuenta está temporalmente indisponible."));
        };
        let url = base.join("auth/v1/user").map_err(|_| session_unavailable())?;
        let response = self.client.get(url.to_string())
            .header("apikey", key)
            .header("Authorization", format!("Bearer {token}"))
            .accept_json().await.map_err(|_| session_unavailable())?;
        if matches!(response.status().as_u16(), 401 | 403) {
            return Err(detail(StatusCode::UNAUTHORIZED, "La sesión expiró. Vuelve a iniciar sesión."));
        }
        let user: Value = response.ensure_successful().and_then(|response| response.json())
            .map_err(|_| session_unavailable())?;
        let user = user.as_object().ok_or_else(session_unavailable)?;
        let registered = matches!(user.get("is_anonymous"), None | Some(Value::Null | Value::Bool(false)));
        if !registered || user.get("role").and_then(Value::as_str) != Some("authenticated") {
            return Err(detail(StatusCode::FORBIDDEN, "Se requiere una cuenta autenticada."));
        }
        user.get("id").and_then(Value::as_str).and_then(|id| Uuid::parse_str(id).ok()).ok_or_else(session_unavailable)
    }

    pub(crate) async fn has_paid_plan(&self, account: Uuid) -> bool {
        self.lookup_paid_plan(account).await.unwrap_or(false)
    }

    pub(crate) async fn require_paid_account(&self, bearer: Option<&str>) -> Result<Uuid, Response> {
        let account = self.require_account(bearer).await?;
        if self.service_key.is_none() {
            return Err(detail(StatusCode::SERVICE_UNAVAILABLE, "El plan de la cuenta está temporalmente indisponible."));
        }
        match self.lookup_paid_plan(account).await {
            Some(true) => Ok(account),
            Some(false) => Err(detail(StatusCode::FORBIDDEN, "Esta función requiere un plan Pyme o Enterprise activo.")),
            None => Err(detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo verificar el plan de la cuenta.")),
        }
    }

    async fn lookup_paid_plan(&self, account: Uuid) -> Option<bool> {
        let account_filter = format!("eq.{account}");
        let profiles: Vec<Value> = self.rest_request("users")?.query([
            ("auth_user_id", account_filter.as_str()),
            ("deleted_at", "is.null"),
            ("membership_verified_at", "not.is.null"),
            ("select", "organization_id,organizations!inner(is_active,deleted_at)"),
            ("organizations.is_active", "eq.true"),
            ("organizations.deleted_at", "is.null"),
            ("limit", "1"),
        ]).await.ok()?.ensure_successful().ok()?.json().ok()?;
        let Some(profile) = profiles.first() else { return Some(false) };
        let organization = Uuid::parse_str(profile.get("organization_id")?.as_str()?).ok()?;
        let organization_filter = format!("eq.{organization}");
        let later_than = format!("gt.{}", Timestamp::now());
        let subscriptions: Vec<Value> = self.rest_request("subscriptions")?.query([
            ("organization_id", organization_filter.as_str()),
            ("status", "eq.active"),
            ("current_period_end", later_than.as_str()),
            ("deleted_at", "is.null"),
            ("select", "plan_id"),
            ("limit", "1"),
        ]).await.ok()?.ensure_successful().ok()?.json().ok()?;
        let Some(subscription) = subscriptions.first() else { return Some(false) };
        let plan = subscription.get("plan_id")?.as_str();
        Some(matches!(plan, Some("pyme" | "enterprise")))
    }

    fn rest_request(&self, table: &str) -> Option<PendingRequest> {
        let key = self.service_key.as_deref()?;
        let url = self.base_url.as_ref()?.join(&format!("rest/v1/{table}")).ok()?;
        Some(self.client.get(url.to_string()).accept_json()
            .header("apikey", key).header("Authorization", format!("Bearer {key}")))
    }
}

fn session_unavailable() -> Response {
    detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo verificar la sesión.")
}

fn unauthorized(message: &str) -> Response {
    let mut response = detail(StatusCode::UNAUTHORIZED, message);
    response.headers_mut().insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    response
}

fn detail(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"detail": message}))).into_response()
}
