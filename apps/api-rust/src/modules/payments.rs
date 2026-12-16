use std::{collections::HashMap, sync::Arc, time::Duration};

use jiff::Timestamp;
use laravel::{axum::{Json, extract::{Path, RawQuery, Request as RawRequest}, http::{Method, StatusCode}, response::{IntoResponse, Response}},
    config::Env, http::{Request, client::Client}, prelude::Router, time::ToSpan};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

use crate::core::{postgrest::{Postgrest, sha256_hex}, query::query_errors, request_body::{body_object, detail, integer_field, read_body}};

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
}

fn cop() -> String { "COP".into() }
fn pse() -> String { "PSE".into() }
fn default_method() -> Option<String> { Some(pse()) }

#[derive(Default)]
struct PaymentCache {
    subscriptions: HashMap<String, Subscription>,
    processed: HashMap<String, Timestamp>,
}

pub(crate) struct Payments {
    environment: String,
    public_key: String,
    private_key: Option<String>,
    integrity: Option<String>,
    events: Option<String>,
    database: Option<Postgrest>,
    gateway: Client,
    gateway_origin: Url,
    cache: Mutex<PaymentCache>,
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
            environment, private_key: value("WOMPI_PRIVATE_KEY"), public_key: value("WOMPI_PUBLIC_KEY").unwrap_or_else(||
                if sandbox { "pub_test_Q5y1F350a49FkEa64k654F65".into() } else { String::new() }),
            integrity: value("WOMPI_INTEGRITY_SECRET").or_else(|| sandbox.then(|| "test_integrity_2K4M6R8P0T2V4X6Z8B0D2F4H6J8L0N2P".into())),
            events: value("WOMPI_EVENTS_SECRET"), database: Postgrest::new(env, 10),
            gateway: Client::for_provider().timeout(10.seconds()), gateway_origin, cache: Mutex::default(),
        }
    }

    fn signature(&self, body: &Map<String, Value>) -> Result<Value, Response> {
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
        let secret = self.integrity.as_deref().ok_or_else(|| detail(StatusCode::INTERNAL_SERVER_ERROR, "Error interno al generar firma de integridad."))?;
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
        let Some(transaction) = body.pointer("/data/transaction").and_then(Value::as_object).filter(|tx| !tx.is_empty()) else {
            return Ok(json!({"received":true, "result":{"status":"ignored","reason":"no_transaction_data"}}));
        };
        let invalid_transaction = || detail(StatusCode::BAD_REQUEST, "Transacción Wompi inválida.");
        let transaction = if self.environment == "sandbox" && self.database.is_none() {
            serde_json::from_value(json!(transaction)).map_err(|_| invalid_transaction())?
        } else {
            // Wompi's checksum can cover only a subset of the fields. Read the authoritative record.
            let id = transaction.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).ok_or_else(invalid_transaction)?;
            let mut url = self.gateway_origin.join("v1/transactions/").unwrap();
            url.path_segments_mut().unwrap().pop_if_empty().push(id);
            let key = self.private_key.as_deref().ok_or_else(persistence_unavailable)?;
            let response = self.gateway.get(url.to_string()).header("Authorization", format!("Bearer {key}")).await
                .and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;
            let response: Value = response.json().map_err(|_| persistence_unavailable())?;
            let actual: Transaction = serde_json::from_value(response.get("data").cloned().ok_or_else(persistence_unavailable)?)
                .map_err(|_| persistence_unavailable())?;
            if actual.id != id { return Err(persistence_unavailable()); }
            actual
        };
        Ok(json!({"received":true,"result":self.process(transaction, &body, false).await?}))
    }

    async fn process(&self, tx: Transaction, event: &Value, simulated: bool) -> Result<Value, Response> {
        let (plan, org) = parse_reference(&tx.reference);
        let yearly = tx.amount_in_cents > 150_000_000;
        let cycle = if yearly { "yearly" } else { "monthly" };
        let approved = tx.status == "APPROVED";
        if approved && !simulated && self.database.is_some() && (tx.currency != "COP" || !agreed_price(plan, tx.amount_in_cents, yearly)) {
            return Ok(json!({"status":"ignored","reason":"unexpected_amount"}));
        }
        let database = self.database.as_ref().filter(|_| !simulated);
        let org_id = match (self.database.as_ref(), org) {
            (Some(database), Some(org)) => resolve_org(database, org).await?,
            (_, Some(org)) => Some(org.to_owned()),
            _ => None,
        };
        let mut cache = self.cache.lock().await;
        let identity = format!("{}:{}", tx.id, tx.status);
        let mut starts = tx.finalized_at.as_deref().and_then(|value| value.parse::<Timestamp>().ok())
            .or_else(|| cache.processed.get(&identity).copied()).unwrap_or_else(Timestamp::now);
        if let Some(database) = database {
            let existing: Vec<Value> = database.request(Method::GET, "payment_transactions")
                .query([("wompi_id", format!("eq.{}", tx.id)), ("reference", format!("eq.{}", tx.reference)),
                    ("select", "id,created_at,status".to_owned()), ("order", "created_at.asc".to_owned()), ("limit", "1".to_owned())])
                .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json()).map_err(|_| persistence_unavailable())?;
            let id = existing.first().and_then(|row| row["id"].as_str()).map(str::to_owned)
                .unwrap_or_else(|| transaction_uuid(&tx.id, &tx.reference));
            if tx.finalized_at.is_none() && let Some(row) = existing.first().filter(|row| row["status"] == tx.status)
                && let Some(time) = row["created_at"].as_str().and_then(|time| time.parse().ok()) {
                starts = time;
            }
            database.request(Method::POST, "payment_transactions").query([("on_conflict", "id")])
                .header("Prefer", "resolution=merge-duplicates,return=minimal")
                .json(json!({"id":id,"reference":tx.reference,"wompi_id":tx.id,"amount_in_cents":tx.amount_in_cents,
                      "amount_cop":tx.amount_in_cents as f64 / 100.0,"currency":tx.currency,"status":tx.status,
                      "payment_method_type":tx.payment_method_type,"plan_id":plan,"billing_cycle":cycle,
                      "customer_email":tx.customer_email,"organization_id":org_id,"created_at":iso(starts),"raw_event":event}))
                .await.and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;
        }
        let ends = starts + Duration::from_secs(if yearly { 365 * 86400 } else { 30 * 86400 });
        let active_until = approved.then(|| iso(ends));
        if approved && let Some(org) = org_id {
            let subscription = Subscription { organization_id:org.clone(), plan_id:plan.into(), billing_cycle:cycle.into(), status:"active".into(),
                current_period_start:iso(starts),current_period_end:iso(ends),payment_method:tx.payment_method_type,cancel_at_period_end:false };
            if let Some(database) = database {
                let mut record = json!(subscription);
                record["wompi_transaction_id"] = json!(tx.id);
                record["wompi_reference"] = json!(tx.reference);
                database.request(Method::POST, "subscriptions").query([("on_conflict", "organization_id")])
                    .header("Prefer", "resolution=ignore-duplicates,return=minimal").json(&record)
                    .await.and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;
                database.request(Method::PATCH, "subscriptions").query([("organization_id",format!("eq.{org}")),
                    ("current_period_start",format!("lte.{}",iso(starts))) ]).header("Prefer", "return=minimal").json(record)
                    .await.and_then(|response| response.ensure_successful()).map_err(|_| persistence_unavailable())?;
            }
            if cache.subscriptions.get(&org).is_none_or(|row| {
                row.current_period_start.parse::<Timestamp>().map_or(true, |previous| previous <= starts)
            }) {
                cache.subscriptions.insert(org, subscription);
            }
        }
        cache.processed.insert(identity, starts);
        Ok(json!({"status":"processed","transaction_status":tx.status,"plan_id":plan,"reference":tx.reference,"active_until":active_until}))
    }

    async fn subscription(&self, organization: String) -> Result<Value, Response> {
        if organization.trim().is_empty() { return Err(detail(StatusCode::BAD_REQUEST, "organization_id es requerido.")); }
        let now = Timestamp::now();
        let saved = if let Some(database) = &self.database {
            database.request(Method::GET, "subscriptions").query([("organization_id", format!("eq.{organization}")),("select","*".into()),("limit","1".into())])
                .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json::<Vec<Subscription>>())
                .ok().and_then(|rows| rows.into_iter().next()).filter(|row| row.current_period_end.parse::<Timestamp>().is_ok())
        } else { None };
        let saved = match saved {
            Some(row) => Some(row),
            None => {
                let cache = self.cache.lock().await;
                cache.subscriptions.get(&organization).cloned().or_else(|| {
                    if self.environment != "sandbox" || self.database.is_some() { return None; }
                    let compact = Uuid::parse_str(&organization).ok()?.simple().to_string();
                    let mut row = cache.subscriptions.get(&compact[..12])?.clone();
                    row.organization_id.clone_from(&organization);
                    Some(row)
                })
            }
        };
        let (row, is_active) = if let Some(mut row) = saved {
            let active = row.status == "active" && row.current_period_end.parse::<Timestamp>().is_ok_and(|end| end > now);
            if !active { row.plan_id = "free".into(); row.status = "expired".into(); }
            (row, active)
        } else {
            (Subscription { organization_id:organization, plan_id:"free".into(), billing_cycle:"monthly".into(), status:"active".into(),
                current_period_start:iso(now), current_period_end:iso(now + Duration::from_secs(3650 * 86400)),
                payment_method:None,cancel_at_period_end:false }, true)
        };
        let mut result = json!(row);
        result["is_active"] = json!(is_active);
        Ok(result)
    }

    async fn simulate(&self, query: &str) -> Result<Value, Response> {
        let query: HashMap<_,_> = url::form_urlencoded::parse(query.as_bytes()).collect();
        let reference = query.get("reference").ok_or_else(|| query_errors(vec![json!({"type":"missing","loc":["query","reference"],"msg":"Field required","input":null})]))?;
        let amount = query.get("amount_in_cents").map_or(Ok(29_000_000), |value| value.parse::<i64>())
            .map_err(|_| query_errors(vec![json!({"type":"int_parsing","loc":["query","amount_in_cents"],"msg":"Input should be a valid integer, unable to parse string as an integer","input":query.get("amount_in_cents")})]))?;
        if self.environment != "sandbox" { return Err(detail(StatusCode::FORBIDDEN, "La simulación solo está disponible en modo Sandbox.")); }
        let transaction = Transaction { id:format!("SIM-WOMPI-{}", reference.replace("LICITIA-", "")), reference:reference.to_string(),
            status:"APPROVED".into(), amount_in_cents:amount, currency:cop(), payment_method_type:Some(query.get("payment_method").map_or_else(pse, ToString::to_string)),
            customer_email:Some(query.get("customer_email").map_or("empresa.prueba@licitia.co", |value| value.as_ref()).to_owned()), finalized_at:None };
        Ok(json!({"message":"Transacción simulada procesada con éxito","result":self.process(transaction, &Value::Null, true).await?}))
    }
}

fn iso(time: Timestamp) -> String { time.strftime("%Y-%m-%dT%H:%M:%S%.6f+00:00").to_string() }
fn persistence_unavailable() -> Response { detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo procesar la transacción de Wompi. Intenta de nuevo.") }

fn agreed_price(plan: &str, cents: i64, yearly: bool) -> bool {
    matches!((plan, yearly, cents), ("pyme", false, 29_000_000) | ("pyme", true, 278_400_000) |
        ("enterprise", false, 69_000_000) | ("enterprise", true, 662_400_000) | ("free", false, 0))
}

fn parse_reference(reference: &str) -> (&'static str, Option<&str>) {
    let mut parts = reference.splitn(3, '-');
    parts.next();
    let plan = match parts.next().unwrap_or_default().to_ascii_lowercase().as_str() { "free" => "free", "enterprise" => "enterprise", _ => "pyme" };
    let org = parts.next().and_then(|tail| tail.rsplit_once('-')).map(|(org, _)| org)
        .filter(|org| !matches!(*org, "" | "GUEST" | "UNDEFINED"));
    (plan, org)
}

fn transaction_uuid(id: &str, reference: &str) -> String {
    let digest = sha256_hex(format!("licitia:wompi:{id}:{reference}"));
    format!("{}-{}-8{}-8{}-{}", &digest[..8], &digest[8..12], &digest[13..16], &digest[17..20], &digest[20..32])
}

async fn resolve_org(database: &Postgrest, org: &str) -> Result<Option<String>, Response> {
    if let Ok(id) = Uuid::parse_str(org) { return Ok(Some(id.to_string())); }
    if org.len() != 12 || !org.bytes().all(|byte| byte.is_ascii_hexdigit()) { return Ok(None); }
    let lower = format!("gte.{}-{}-0000-0000-000000000000", &org[..8], &org[8..]);
    let upper = format!("lte.{}-{}-ffff-ffff-ffffffffffff", &org[..8], &org[8..]);
    let rows: Vec<Value> = database.request(Method::GET, "organizations").query([("id",lower.as_str()),("id",upper.as_str()),("select","id"),("limit","2")])
        .await.and_then(|response| response.ensure_successful()).and_then(|response| response.json()).map_err(|_| persistence_unavailable())?;
    Ok(if let [row] = rows.as_slice() { row["id"].as_str().map(str::to_owned) } else { None })
}

fn respond(result: Result<Value, Response>) -> Response {
    result.map(|value| Json(value).into_response()).unwrap_or_else(|response| response)
}

pub(crate) fn routes(router: &mut Router, state: Arc<Payments>) {
    let config = state.clone();
    router.get("/payments/wompi/config", move || {
        let state = config.clone();
        async move { Json(json!({"public_key":state.public_key,"environment":state.environment,"currency":"COP"})) }
    });
    let signature = state.clone();
    router.post("/payments/wompi/integrity-signature", move |request: RawRequest| {
        let state = signature.clone();
        async move { respond(read_body(Request::from_http(request), 2 * 1024 * 1024).await.and_then(body_object).and_then(|body| state.signature(&body))) }
    });
    let webhook = state.clone();
    router.post("/payments/wompi/webhook", move |request: RawRequest| {
        let state = webhook.clone();
        async move { respond(state.webhook(Request::from_http(request)).await) }
    }).middleware(laravel::http::middleware::Timeout::none());
    let subscription = state.clone();
    router.get("/payments/subscription/{organization_id}", move |Path(organization): Path<String>| {
        let state = subscription.clone();
        async move { respond(state.subscription(organization).await) }
    });
    router.post("/payments/wompi/test-simulate-approval", move |RawQuery(query): RawQuery| {
        let state = state.clone();
        async move { respond(state.simulate(query.as_deref().unwrap_or_default()).await) }
    });
}
