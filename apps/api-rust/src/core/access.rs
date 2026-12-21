use jiff::Timestamp;
use laravel::{
    axum::{Json, http::{HeaderValue, StatusCode, header::WWW_AUTHENTICATE}, response::{IntoResponse, Response}},
    config::Env,
    http::client::{Client, PendingRequest},
    time::ToSpan,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;
use uuid::Uuid;

const TEST_ACCOUNT_EMAIL: &str = "emotivaproyectos@gmail.com";
const TEST_PLAN_METADATA: &str = "licitia_test_plan";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TestPlan {
    Free,
    Pyme,
    Enterprise,
}

pub(crate) struct AuthenticatedAccount {
    pub(crate) id: Uuid,
    pub(crate) test_plan_available: bool,
    pub(crate) test_plan: Option<TestPlan>,
}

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
        Ok(self.require_authenticated_account(bearer).await?.id)
    }

    pub(crate) async fn require_authenticated_account(&self, bearer: Option<&str>) -> Result<AuthenticatedAccount, Response> {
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
        let id = user.get("id").and_then(Value::as_str).and_then(|id| Uuid::parse_str(id).ok())
            .ok_or_else(session_unavailable)?;
        let test_plan_available = can_select_test_plan(user);
        let test_plan = if test_plan_available {
            user.get("app_metadata").and_then(|metadata| metadata.get(TEST_PLAN_METADATA))
                .and_then(|value| TestPlan::deserialize(value).ok())
        } else {
            None
        };
        Ok(AuthenticatedAccount { id, test_plan_available, test_plan })
    }

    pub(crate) async fn set_test_plan(&self, account: &AuthenticatedAccount, plan: TestPlan) -> Result<(), Response> {
        if !account.test_plan_available {
            return Err(detail(StatusCode::FORBIDDEN, "Esta cuenta no tiene acceso a los planes de prueba."));
        }
        let unavailable = || detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo guardar el plan de prueba.");
        let base = self.base_url.as_ref().ok_or_else(unavailable)?;
        let key = self.service_key.as_deref().ok_or_else(unavailable)?;
        let url = base.join(&format!("auth/v1/admin/users/{}", account.id)).map_err(|_| unavailable())?;
        self.client.put(url.to_string())
            .header("apikey", key)
            .header("Authorization", format!("Bearer {key}"))
            .accept_json()
            .json(json!({ "app_metadata": { (TEST_PLAN_METADATA): plan } }))
            .await.and_then(|response| response.ensure_successful()).map_err(|_| unavailable())?;
        Ok(())
    }

    pub(crate) async fn has_paid_plan(&self, account: &AuthenticatedAccount) -> bool {
        self.effective_paid_plan(account).await.unwrap_or(false)
    }

    pub(crate) async fn require_paid_account(&self, bearer: Option<&str>) -> Result<Uuid, Response> {
        let account = self.require_authenticated_account(bearer).await?;
        if account.test_plan.is_none() && self.service_key.is_none() {
            return Err(detail(StatusCode::SERVICE_UNAVAILABLE, "El plan de la cuenta está temporalmente indisponible."));
        }
        match self.effective_paid_plan(&account).await {
            Some(true) => Ok(account.id),
            Some(false) => Err(detail(StatusCode::FORBIDDEN, "Esta función requiere un plan Pyme o Enterprise activo.")),
            None => Err(detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo verificar el plan de la cuenta.")),
        }
    }

    async fn effective_paid_plan(&self, account: &AuthenticatedAccount) -> Option<bool> {
        if let Some(plan) = account.test_plan {
            return Some(matches!(plan, TestPlan::Pyme | TestPlan::Enterprise));
        }
        self.lookup_paid_plan(account.id).await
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

fn can_select_test_plan(user: &Map<String, Value>) -> bool {
    user.get("email").and_then(Value::as_str).is_some_and(|email| email.eq_ignore_ascii_case(TEST_ACCOUNT_EMAIL))
        && user.get("email_confirmed_at").and_then(Value::as_str).is_some_and(|value| value.parse::<Timestamp>().is_ok())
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
