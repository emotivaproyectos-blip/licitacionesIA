use std::{sync::Arc, time::Duration};

use jiff::Timestamp;
use laravel::{axum::{Json, extract::{Path, Request as RawRequest}, http::{Method, StatusCode, HeaderValue, header::CACHE_CONTROL}, response::{IntoResponse, Response}},
    config::Env, http::{Request, client::Client}, prelude::Router, time::ToSpan};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;

use crate::core::{access::{AccountAccess, TestPlan}, postgrest::{Postgrest, sha256_hex}, query::query_errors, request_body::{body_object, detail, integer_field, read_body}};

#[derive(Clone, Deserialize, Serialize)]
struct Subscription {
    organization_id: String,
    plan_id: String,
    billing_cycle: String,
    status: String,
    current_period_start: String,
    current_period_end: String,
    payment_method: Option<String>,
    #[serde(default)]
    cancel_at_period_end: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wompi_transaction_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wompi_reference: Option<String>,
}

#[derive(Deserialize)]
struct Transaction {
    id: String,
    reference: String,
    status: String,
    amount_in_cents: i64,
    #[serde(default = "cop")]
    currency: String,
    #[serde(default = "default_method")]
    payment_method_type: Option<String>,
    customer_email: Option<String>,
    finalized_at: Option<String>,
    created_at: Option<String>,
}

fn cop() -> String { "COP".into() }
fn default_method() -> Option<String> { Some("PSE".into()) }

pub(crate) struct Payments {
    environment: String,
    public_key: String,
    private_key: Option<String>,
    integrity: Option<String>,
    events: Option<String>,
    database: Option<Postgrest>,
    gateway: Client,
    gateway_origin: Url,
    access: AccountAccess,
}

impl Payments {
    pub(crate) fn new(env: &Env) -> Self {
        let environment = env.get::<String>("WOMPI_ENVIRONMENT").unwrap_or_else(|| "sandbox".into()).to_ascii_lowercase();
        let sandbox = environment == "sandbox";
        let value = |key| env.get::<String>(key).filter(|value| !value.is_empty());
        let default = if sandbox { "https://sandbox.wompi.co/" } else { "https://production.wompi.co/" };
        let gateway_origin = value("LICITIA_WOMPI_ORIGIN").and_then(|origin| Url::parse(&origin).ok())
            .filter(|url| url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.path() == "/"
                && url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none())
            .unwrap_or_else(|| Url::parse(default).unwrap());
        Self {
            environment, private_key: value("WOMPI_PRIVATE_KEY"),
            public_key: value("WOMPI_PUBLIC_KEY").unwrap_or_default(),
            integrity: value("WOMPI_INTEGRITY_SECRET"),
            events: value("WOMPI_EVENTS_SECRET"), database: Postgrest::new(env, 10),
            gateway: Client::for_provider().timeout(10.seconds()), gateway_origin,
            access: AccountAccess::from_environment(env),
        }
    }

    fn event_environment(&self) -> Option<&'static str> {
        match self.environment.as_str() {
            "sandbox" => Some("test"),
            "production" => Some("prod"),
            _ => None,
        }
    }

    fn checkout_available(&self) -> bool {
        let Some(environment) = self.event_environment() else { return false };
        let valid_key = |key: Option<&str>, prefix: String| {
            key.and_then(|key| key.strip_prefix(&prefix)).is_some_and(|suffix|
                suffix.len() >= 16 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        };
        self.database.is_some()
            && self.public_key != "pub_test_Q5y1F350a49FkEa64k654F65"
            && valid_key(Some(&self.public_key), format!("pub_{environment}_"))
            && valid_key(self.private_key.as_deref(), format!("prv_{environment}_"))
            && valid_key(self.integrity.as_deref(), format!("{environment}_integrity_"))
            && valid_key(self.events.as_deref(), format!("{environment}_events_"))
    }

    async fn signature(&self, request: Request) -> Result<Value, Response> {
        let account = self.access.require_account(request.bearer_token()).await?;
        let body = body_object(read_body(request, 2 * 1024 * 1024).await?)?;
        let mut errors = Vec::new();
        let mut error = |field, kind, msg, input| errors.push(json!({"type":kind,"loc":["body",field],"msg":msg,"input":input}));
        let reference = match body.get("reference") {
            Some(Value::String(value)) => Some(value.as_str()),
            Some(input) => { error("reference", "string_type", "Input should be a valid string", input.clone()); None }
            None => { error("reference", "missing", "Field required", json!(body)); None }
        };
        let amount = match body.get("amount_in_cents") {
            Some(input) => match integer_field(input) {
                Ok(amount) => Some(amount),
                Err((kind, message)) => { error("amount_in_cents", kind, message, input.clone()); None }
            },
            None => { error("amount_in_cents", "missing", "Field required", json!(body)); None }
        };
        for field in ["currency", "plan_id", "billing_cycle", "organization_id"] {
            if let Some(input) = body.get(field) && !input.is_string() && (field == "currency" || !input.is_null()) {
                error(field, "string_type", "Input should be a valid string", input.clone());
            }
        }
        let (Some(reference), Some(amount), true) = (reference, amount, errors.is_empty()) else { return Err(query_errors(errors)); };
        let currency = body.get("currency").and_then(Value::as_str).unwrap_or("COP");
        let invalid = || detail(StatusCode::BAD_REQUEST, "La referencia, el plan o el importe del pago no son válidos.");
        let (plan, org_ref) = parse_reference(reference).ok_or_else(invalid)?;
        let cycle = billing_cycle(plan, amount).filter(|_| currency == "COP").ok_or_else(invalid)?;
        if body.get("billing_cycle").and_then(Value::as_str).is_some_and(|value| value != cycle)
            || body.get("plan_id").and_then(Value::as_str).is_some_and(|value| value != plan) {
            return Err(invalid());
        }
        let database = self.database.as_ref().filter(|_| self.checkout_available())
            .ok_or_else(|| detail(StatusCode::SERVICE_UNAVAILABLE, "El pago con Wompi aún no está habilitado para este entorno."))?;
        let organization = resolve_org(database, org_ref).await?.ok_or_else(invalid)?;
        if body.get("organization_id").and_then(Value::as_str).is_some_and(|value| value != organization) {
            return Err(invalid());
        }
        if !organization_access(database, account, &organization, true).await? {
            return Err(detail(StatusCode::FORBIDDEN, "Solo un administrador de la empresa puede iniciar el pago."));
        }
        let secret = self.integrity.as_deref().ok_or_else(persistence_unavailable)?;
        Ok(json!({"signature":sha256_hex(format!("{reference}{amount}{currency}{secret}")),"reference":reference,"amount_in_cents":amount,
                  "currency":currency,"public_key":self.public_key,"environment":self.environment}))
    }

    fn valid_checksum(&self, body: &Value, header: Option<&str>) -> bool {
        let Some(secret) = self.events.as_deref() else { return false };
        let Some(checksum) = body.pointer("/signature/checksum").and_then(Value::as_str).or(header) else { return false };
        if checksum.len() != 64 { return false; }
        let Some(timestamp) = body.get("timestamp").and_then(Value::as_i64) else { return false };
        let Some(properties) = body.pointer("/signature/properties").and_then(Value::as_array).filter(|properties| !properties.is_empty()) else { return false };
        let Some(data) = body.get("data") else { return false };
        let mut input = String::new();
        for property in properties {
            let Some(property) = property.as_str() else { return false };
            let Some(value) = property.split('.').try_fold(data, |item, name| item.get(name)) else { return false };
            match value {
                Value::String(value) => input.push_str(value),
                Value::Number(value) => input.push_str(&value.to_string()),
                _ => return false,
            }
        }
        input.push_str(&timestamp.to_string());
        input.push_str(secret);
        bool::from(sha256_hex(input).as_bytes().ct_eq(checksum.to_ascii_lowercase().as_bytes()))
    }

    async fn webhook(&self, request: Request) -> Result<Value, Response> {
        let checksum = request.header("x-event-checksum").map(str::to_owned);
        let body = read_body(request, 2 * 1024 * 1024).await.map_err(|response| {
            if response.status() == StatusCode::PAYLOAD_TOO_LARGE { response }
            else { detail(StatusCode::BAD_REQUEST, "Cuerpo de petición JSON inválido.") }
        })?.filter(Value::is_object).ok_or_else(|| detail(StatusCode::BAD_REQUEST, "Cuerpo de petición JSON inválido."))?;
        if !self.valid_checksum(&body, checksum.as_deref()) {
            return Err(detail(StatusCode::FORBIDDEN, "Firma de evento Wompi no autorizada o manipulada."));
        }
        if body["event"] != "transaction.updated" {
            return Ok(json!({"received":true,"result":{"status":"ignored","reason":"unsupported_event"}}));
        }
        if self.event_environment().is_none_or(|expected| body["environment"] != expected) {
            return Err(detail(StatusCode::FORBIDDEN, "El evento no corresponde al entorno de Wompi."));
        }
        if !body.pointer("/signature/properties").and_then(Value::as_array)
            .is_some_and(|properties| properties.iter().any(|value| value == "transaction.id")) {
            return Err(detail(StatusCode::FORBIDDEN, "La firma no identifica la transacción."));
        }
        let Some(id) = body.pointer("/data/transaction/id").and_then(Value::as_str).filter(|id| !id.is_empty()) else {
            return Err(detail(StatusCode::BAD_REQUEST, "Transacción Wompi inválida."));
        };
        let database = self.database.as_ref().ok_or_else(persistence_unavailable)?;
        let key = self.private_key.as_deref().ok_or_else(persistence_unavailable)?;
        // La firma no suele cubrir la referencia ni la moneda. Ambas se comprueban en Wompi.
        let mut url = self.gateway_origin.join("v1/transactions/").unwrap();
        url.path_segments_mut().unwrap().pop_if_empty().push(id);
        let response: Value = self.gateway.get(url.to_string()).header("Authorization", format!("Bearer {key}"))
            .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json())
            .map_err(|_| persistence_unavailable())?;
        let actual: Transaction = serde_json::from_value(response.get("data").cloned().ok_or_else(persistence_unavailable)?)
            .map_err(|_| persistence_unavailable())?;
        if actual.id != id { return Err(persistence_unavailable()); }
        let result = self.process(database, actual, &body).await?;
        Ok(json!({"received":true,"result":result}))
    }

    async fn process(&self, database: &Postgrest, tx: Transaction, event: &Value) -> Result<Value, Response> {
        let Some((plan, org_ref)) = parse_reference(&tx.reference) else {
            return Ok(json!({"status":"ignored","reason":"unrecognized_reference"}));
        };
        let Some(cycle) = billing_cycle(plan, tx.amount_in_cents).filter(|_| tx.currency == "COP") else {
            return Ok(json!({"status":"ignored","reason":"unexpected_amount"}));
        };
        let Some(org) = resolve_org(database, org_ref).await? else {
            return Ok(json!({"status":"ignored","reason":"unknown_organization"}));
        };
        let existing: Vec<Value> = database.request(Method::GET, "payment_transactions")
            .query([("wompi_id", format!("eq.{}", tx.id)), ("reference", format!("eq.{}", tx.reference)),
                ("select", "id,created_at,status".to_owned()), ("order", "created_at.asc".to_owned()), ("limit", "1".to_owned())])
            .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json())
            .map_err(|_| persistence_unavailable())?;
        let id = existing.first().and_then(|row| row["id"].as_str()).map(str::to_owned)
            .unwrap_or_else(|| transaction_uuid(&tx.id, &tx.reference));
        let starts = tx.finalized_at.as_deref().and_then(|value| value.parse::<Timestamp>().ok())
            .or_else(|| existing.first().filter(|row| row["status"] == tx.status)
                .and_then(|row| row["created_at"].as_str()?.parse().ok()))
            .or_else(|| event["timestamp"].as_i64().and_then(|seconds| Timestamp::from_second(seconds).ok()))
            .or_else(|| tx.created_at.as_deref().and_then(|value| value.parse().ok()))
            .ok_or_else(persistence_unavailable)?;
        database.request(Method::POST, "payment_transactions").query([("on_conflict", "id")])
            .header("Prefer", "resolution=merge-duplicates,return=minimal")
            .json(json!({"id":id,"reference":tx.reference,"wompi_id":tx.id,"amount_in_cents":tx.amount_in_cents,
                  "amount_cop":tx.amount_in_cents as f64 / 100.0,"currency":tx.currency,"status":tx.status,
                  "payment_method_type":tx.payment_method_type,"plan_id":plan,"billing_cycle":cycle,
                  "customer_email":tx.customer_email,"organization_id":org,"created_at":iso(starts),"raw_event":event}))
            .await.and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;

        let approved = tx.status == "APPROVED";
        let yearly = cycle == "yearly";
        let ends = starts + Duration::from_secs(if yearly { 365 * 86400 } else { 30 * 86400 });
        let active_until = approved.then(|| iso(ends));
        if approved {
            let subscription = Subscription { organization_id:org.clone(), plan_id:plan.into(), billing_cycle:cycle.into(), status:"active".into(),
                current_period_start:iso(starts),current_period_end:iso(ends),payment_method:tx.payment_method_type,cancel_at_period_end:false,
                wompi_transaction_id:Some(tx.id),wompi_reference:Some(tx.reference.clone()) };
            database.request(Method::POST, "subscriptions").query([("on_conflict", "organization_id")])
                .header("Prefer", "resolution=ignore-duplicates,return=minimal").json(&subscription)
                .await.and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;
            // Reintentar tras una escritura parcial y descartar una aprobación anterior a la vigente.
            database.request(Method::PATCH, "subscriptions").query([("organization_id",format!("eq.{org}")),
                ("current_period_start",format!("lte.{}",iso(starts))) ]).header("Prefer", "return=minimal").json(subscription)
                .await.and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;
        }
        Ok(json!({"status":"processed","transaction_status":tx.status,"plan_id":plan,"reference":tx.reference,"active_until":active_until}))
    }

    async fn subscription(&self, organization: String, request: Request) -> Result<Value, Response> {
        let organization = Uuid::parse_str(&organization).map_err(|_| detail(
            StatusCode::BAD_REQUEST, "organization_id debe ser un identificador válido."))?.to_string();
        let visible_receipt = if let Some(token) = request.bearer_token() {
            let account = self.access.require_account(Some(token)).await?;
            let database = self.database.as_ref().ok_or_else(persistence_unavailable)?;
            if !organization_access(database, account, &organization, false).await? {
                return Err(detail(StatusCode::FORBIDDEN, "No tienes acceso a la suscripción de esta empresa."));
            }
            true
        } else {
            false
        };
        let now = Timestamp::now();
        let saved = if let Some(database) = &self.database {
            let rows: Vec<Subscription> = database.request(Method::GET, "subscriptions")
                .query([("organization_id", format!("eq.{organization}")), ("deleted_at", "is.null".into()),
                    ("select","*".into()), ("limit","1".into())])
                .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json())
                .map_err(|_| persistence_unavailable())?;
            rows.into_iter().next()
        } else { None };
        let (mut row, is_active) = if let Some(mut row) = saved {
            let active = row.status == "active" && row.current_period_end.parse::<Timestamp>().is_ok_and(|end| end > now);
            if !active { row.plan_id = "free".into(); row.status = "expired".into(); }
            (row, active)
        } else {
            (Subscription { organization_id:organization, plan_id:"free".into(), billing_cycle:"monthly".into(), status:"active".into(),
                current_period_start:iso(now), current_period_end:iso(now + Duration::from_secs(3650 * 86400)),
                payment_method:None,cancel_at_period_end:false,wompi_transaction_id:None,wompi_reference:None }, true)
        };
        if !visible_receipt {
            row.wompi_transaction_id = None;
            row.wompi_reference = None;
        }
        let mut result = json!(row);
        result["is_active"] = json!(is_active);
        Ok(result)
    }

    async fn test_plan(&self, request: Request) -> Result<Value, Response> {
        let account = self.access.require_authenticated_account(request.bearer_token()).await?;
        Ok(json!({ "available": account.test_plan_available, "plan_id": account.test_plan }))
    }

    async fn select_test_plan(&self, request: Request) -> Result<Value, Response> {
        let account = self.access.require_authenticated_account(request.bearer_token()).await?;
        if !account.test_plan_available {
            return Err(detail(StatusCode::FORBIDDEN, "Esta cuenta no tiene acceso a los planes de prueba."));
        }
        let body = body_object(read_body(request, 1024).await?)?;
        let plan = body.get("plan_id").and_then(|value| TestPlan::deserialize(value).ok()).ok_or_else(||
            detail(StatusCode::BAD_REQUEST, "Selecciona un plan de prueba válido."))?;
        if account.test_plan != Some(plan) {
            self.access.set_test_plan(&account, plan).await?;
        }
        Ok(json!({ "available": true, "plan_id": plan }))
    }
}

fn iso(time: Timestamp) -> String { time.strftime("%Y-%m-%dT%H:%M:%S%.6f+00:00").to_string() }
fn persistence_unavailable() -> Response { detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo procesar la transacción de Wompi. Intenta de nuevo.") }

fn billing_cycle(plan: &str, cents: i64) -> Option<&'static str> {
    match (plan, cents) {
        ("pyme", 29_000_000) | ("enterprise", 69_000_000) => Some("monthly"),
        ("pyme", 278_400_000) | ("enterprise", 662_400_000) => Some("yearly"),
        _ => None,
    }
}

fn parse_reference(reference: &str) -> Option<(&'static str, &str)> {
    let (plan, rest) = reference.strip_prefix("LICITIA-")?.split_once('-')?;
    let plan = match plan { "PYME" => "pyme", "ENTERPRISE" => "enterprise", _ => return None };
    let (organization, nonce) = rest.rsplit_once('-')?;
    if nonce.is_empty() || nonce.len() > 40 || !nonce.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return None;
    }
    Some((plan, organization))
}

fn transaction_uuid(id: &str, reference: &str) -> String {
    let digest = sha256_hex(format!("licitia:wompi:{id}:{reference}"));
    format!("{}-{}-8{}-8{}-{}", &digest[..8], &digest[8..12], &digest[13..16], &digest[17..20], &digest[20..32])
}

async fn resolve_org(database: &Postgrest, org: &str) -> Result<Option<String>, Response> {
    let mut filters = vec![("select", "id".to_owned()), ("limit", "2".into()),
        ("is_active", "eq.true".into()), ("deleted_at", "is.null".into())];
    if let Ok(id) = Uuid::parse_str(org) {
        filters.push(("id", format!("eq.{id}")));
    } else if org.len() == 12 && org.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        filters.push(("id",format!("gte.{}-{}-0000-0000-000000000000",&org[..8],&org[8..])));
        filters.push(("id",format!("lte.{}-{}-ffff-ffff-ffffffffffff",&org[..8],&org[8..])));
    } else {
        return Ok(None);
    }
    let rows: Vec<Value> = database.request(Method::GET, "organizations").query(filters)
        .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json()).map_err(|_| persistence_unavailable())?;
    Ok(if let [row] = rows.as_slice() { row["id"].as_str().map(str::to_owned) } else { None })
}

async fn organization_access(database: &Postgrest, account: Uuid, organization: &str, manage: bool) -> Result<bool, Response> {
    let mut filters = vec![
        ("auth_user_id", format!("eq.{account}")), ("organization_id", format!("eq.{organization}")),
        ("deleted_at", "is.null".into()), ("membership_verified_at", "not.is.null".into()),
        ("organizations.is_active", "eq.true".into()), ("organizations.deleted_at", "is.null".into()),
        ("select", "organization_id,organizations!inner(id)".into()), ("limit", "1".into()),
    ];
    if manage {
        filters.push(("role", "in.(owner,admin)".into()));
    }
    let profiles: Vec<Value> = database.request(Method::GET, "users").query(filters)
        .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json())
        .map_err(|_| persistence_unavailable())?;
    Ok(!profiles.is_empty())
}

fn respond(result: Result<Value, Response>) -> Response {
    result.map(|value| Json(value).into_response()).unwrap_or_else(|response| response)
}

fn private_response(result: Result<Value, Response>) -> Response {
    let mut response = respond(result);
    response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

pub(crate) fn routes(router: &mut Router, state: Arc<Payments>) {
    let config = state.clone();
    router.get("/payments/wompi/config", move || {
        let state = config.clone();
        async move { Json(json!({"public_key":state.public_key,"environment":state.environment,"currency":"COP",
            "checkout_available":state.checkout_available()})) }
    });
    let signature = state.clone();
    router.post("/payments/wompi/integrity-signature", move |request: RawRequest| {
        let state = signature.clone();
        async move { respond(state.signature(Request::from_http(request)).await) }
    });
    let webhook = state.clone();
    router.post("/payments/wompi/webhook", move |request: RawRequest| {
        let state = webhook.clone();
        async move { respond(state.webhook(Request::from_http(request)).await) }
    }).middleware(laravel::http::middleware::Timeout::none());
    let subscription = state.clone();
    router.get("/payments/subscription/{organization_id}", move |Path(organization): Path<String>, request: RawRequest| {
        let state = subscription.clone();
        async move { private_response(state.subscription(organization, Request::from_http(request)).await) }
    });
    let test_plan = state.clone();
    router.get("/payments/test-plan", move |request: RawRequest| {
        let state = test_plan.clone();
        async move { private_response(state.test_plan(Request::from_http(request)).await) }
    });
    router.post("/payments/test-plan", move |request: RawRequest| {
        let state = state.clone();
        async move { private_response(state.select_test_plan(Request::from_http(request)).await) }
    });
    router.post("/payments/wompi/test-simulate-approval", || async {
        detail(StatusCode::GONE, "La activación requiere una transacción confirmada por Wompi.")
    });
}
