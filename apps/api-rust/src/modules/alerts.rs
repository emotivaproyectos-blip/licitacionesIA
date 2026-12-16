use std::{collections::HashSet, sync::Arc, time::{Duration, Instant}};

use base64::{Engine, engine::general_purpose::{STANDARD, URL_SAFE}};
use futures_util::future::join_all;
use jiff::{Timestamp, ZonedDateTime, tz::TimeZone};
use laravel::{axum::{Json, extract::Request as RawRequest, http::{Method, StatusCode}, response::{IntoResponse, Response}},
    config::Env, http::{Request, client::{Client, Response as ProviderResponse}, middleware::Timeout}, prelude::Router, time::ToSpan};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use url::Url;

use crate::core::{postgrest::{Postgrest, sha256_hex}, request_body::detail};
use super::secop::{SecopSource, invitations::{DATASET, Invitation, SEARCH, normalize, unspsc}};

const RECIPIENTS: &str = "licitia_alert_recipients";
const DELIVERIES: &str = "licitia_alert_deliveries";
const ITEM_LIMIT: usize = 25;

pub(crate) struct Alerts {
    token: Option<String>,
    database: Option<Postgrest>,
    source: SecopSource,
    sender: Option<String>,
    mail: Option<Mail>,
    client: Client,
    resend_url: String,
    oauth_url: String,
    gmail_url: String,
    clock: Option<Timestamp>,
}

enum Mail {
    Resend(String),
    Gmail { client_id: String, client_secret: String, refresh_token: String },
}

#[derive(Deserialize)]
struct Recipient {
    organization_id: String,
    email: String,
    company_name: String,
    departments: Vec<String>,
    unspsc_codes: Vec<String>,
}

#[derive(Deserialize)]
struct Eligibility {
    email: String,
    departments: Vec<String>,
    unspsc_codes: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct Email {
    from: String,
    to: Vec<String>,
    subject: String,
    html: String,
}

fn resend() -> String { "resend".into() }

#[derive(Serialize, Deserialize)]
struct Payload {
    #[serde(default = "resend")]
    provider: String,
    email: Email,
    departments: Vec<String>,
    unspsc_codes: Vec<String>,
    process_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gmail_started: Option<bool>,
}

#[derive(Deserialize)]
struct Run {
    status: String,
    payload: Option<Payload>,
    valid_until: Option<Timestamp>,
}

#[derive(Clone, Copy)]
enum Outcome { Sent, NoMatches, Skipped, Failed }

#[derive(Default, Serialize)]
struct Totals { sent: usize, no_matches: usize, skipped: usize, failed: usize }

struct Digest<'a> {
    config: &'a Alerts,
    database: &'a Postgrest,
    mail: &'a Mail,
    sender: &'a str,
    gmail_token: Mutex<Option<String>>,
    next_send: Mutex<Instant>,
}

impl Alerts {
    pub(crate) fn new(env: &Env, source: SecopSource) -> Self {
        let value = |key| env.get::<String>(key).filter(|value| !value.is_empty());
        let mail = match value("ALERTS_EMAIL_PROVIDER").unwrap_or_else(resend).trim().to_lowercase().as_str() {
            "resend" => value("RESEND_API_KEY").map(Mail::Resend),
            "gmail" => match (value("GMAIL_OAUTH_CLIENT_ID"), value("GMAIL_OAUTH_CLIENT_SECRET"), value("GMAIL_OAUTH_REFRESH_TOKEN")) {
                (Some(client_id), Some(client_secret), Some(refresh_token)) => Some(Mail::Gmail {client_id,client_secret,refresh_token}),
                _ => None,
            },
            _ => None,
        };
        let database = Postgrest::new(env, 12);
        let fixture = value("LICITIA_ALERTS_PROVIDER_ORIGIN").and_then(|origin| Url::parse(&origin).ok())
            .filter(|url| url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.path() == "/"
                && url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none());
        let clock = if fixture.is_some() && source.invitation_fixture() && database.as_ref().is_some_and(Postgrest::is_loopback) {
            value("LICITIA_ALERTS_TEST_NOW").and_then(|now| now.parse().ok())
        } else { None };
        let endpoint = |official: &str, path: &str| fixture.as_ref().map_or_else(|| official.to_owned(), |origin| origin.join(path).unwrap().to_string());
        Self { token:value("LICITIA_ALERTS_TOKEN").filter(|token| token.chars().count() >= 32), database, source,
            sender:value("ALERTS_FROM_EMAIL"), mail, client:Client::for_provider().timeout(12.seconds()),
            resend_url:endpoint("https://api.resend.com/emails", "emails"), oauth_url:endpoint("https://oauth2.googleapis.com/token", "token"),
            gmail_url:endpoint("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", "gmail/v1/users/me/messages/send"), clock }
    }

    fn now(&self) -> ZonedDateTime {
        self.clock.unwrap_or_else(Timestamp::now).to_zoned_datetime(TimeZone::get("America/Bogota").expect("zone data for Bogota"))
    }

    async fn send(&self, request: Request) -> Response {
        let authorized = match (&self.token, request.bearer_token()) {
            (Some(token), Some(supplied)) => bool::from(token.as_bytes().ct_eq(supplied.as_bytes())),
            _ => false,
        };
        if !authorized { return detail(StatusCode::FORBIDDEN, "Operación reservada al programador de alertas."); }
        let now = self.now();
        let minutes = i32::from(now.hour()) * 60 + i32::from(now.minute());
        if !(390..480).contains(&minutes) { return Json(json!({"status":"outside_schedule"})).into_response(); }
        let (Some(database), Some(sender), Some(mail)) = (&self.database, &self.sender, &self.mail) else {
            return detail(StatusCode::SERVICE_UNAVAILABLE, "Falta configurar la base de datos o el proveedor de correo.");
        };
        let digest = Digest { config:self, database, mail, sender, gmail_token:Mutex::default(), next_send:Mutex::new(Instant::now()) };
        match digest.dispatch(&now).await {
            Some(totals) if totals.failed > 0 => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"detail":totals}))).into_response(),
            Some(totals) => Json(json!({"status":"completed","sent":totals.sent,"no_matches":totals.no_matches,
                "skipped":totals.skipped,"failed":totals.failed})).into_response(),
            None => detail(StatusCode::SERVICE_UNAVAILABLE, "No se pudo preparar el resumen diario."),
        }
    }
}

impl Digest<'_> {
    async fn db<T: DeserializeOwned>(&self, method: Method, table: &'static str, filters: &[(&str, String)], body: Option<Value>, prefer: Option<&str>) -> Option<Vec<T>> {
        let mut request = self.database.request(method, table).query(filters);
        if let Some(body) = body { request = request.json(body); }
        if let Some(prefer) = prefer { request = request.header("Prefer", prefer); }
        let response = request.await.ok()?.ensure_successful().ok()?;
        if response.text().is_empty() { Some(Vec::new()) } else { response.json().ok() }
    }

    async fn dispatch(&self, now: &ZonedDateTime) -> Option<Totals> {
        let today = now.date().to_string();
        let mut totals = Totals::default();
        let mut invitations = None;
        let mut filters = vec![("order", "organization_id.asc".into()), ("limit", "50".into())];
        loop {
            let rows: Vec<Recipient> = self.db(Method::GET, RECIPIENTS, &filters, None, None).await?;
            if rows.is_empty() { return Some(totals); }
            if invitations.is_none() { invitations = Some(self.config.source.open_invitations(now).await?); }
            let invitations = invitations.as_deref()?;
            for batch in rows.chunks(8) {
                let mut tasks = Vec::with_capacity(batch.len());
                for recipient in batch { tasks.push(self.process(recipient, invitations, &today)); }
                for result in join_all(tasks).await {
                    match result.unwrap_or(Outcome::Failed) { Outcome::Sent => totals.sent += 1, Outcome::NoMatches => totals.no_matches += 1,
                        Outcome::Skipped => totals.skipped += 1, Outcome::Failed => totals.failed += 1 }
                }
            }
            if rows.len() < 50 { return Some(totals); }
            filters.truncate(2);
            filters.push(("organization_id", format!("gt.{}", rows.last()?.organization_id)));
        }
    }

    async fn process(&self, recipient: &Recipient, invitations: &[Invitation], today: &str) -> Option<Outcome> {
        let key = [("organization_id",format!("eq.{}",recipient.organization_id)),("digest_date",format!("eq.{today}"))];
        let now = self.config.now();
        let matches = matches_for(recipient, invitations, now.timestamp());
        let provider = match self.mail { Mail::Gmail { .. } => "gmail", Mail::Resend(_) => "resend" };
        let mut rows: Vec<Run> = self.db(Method::GET, DELIVERIES, &key, None, None).await?;
        if rows.is_empty() {
            let payload = (!matches.is_empty()).then(|| Payload {
                provider:provider.into(), email:email(recipient, &matches, self.sender), departments:recipient.departments.clone(),
                unspsc_codes:recipient.unspsc_codes.clone(), process_ids:matches.iter().take(ITEM_LIMIT).map(|item| item.process_id.clone()).collect(),
                gmail_started:None,
            });
            let run = json!({"organization_id":recipient.organization_id,"digest_date":today,"match_count":matches.len(),
                "status":if payload.is_some(){"pending"}else{"no_matches"},"payload":payload,
                "valid_until":matches.first().map(|item| item.closes_at.strftime("%Y-%m-%dT%H:%M:%S%:z").to_string())});
            rows = self.db(Method::POST, DELIVERIES, &[], Some(run), Some("resolution=ignore-duplicates,return=representation")).await?;
        }
        let Some(run) = rows.into_iter().next() else { return Some(Outcome::Skipped) };
        if run.status == "no_matches" { return Some(Outcome::NoMatches); }
        if run.status != "pending" { return Some(Outcome::Skipped); }
        let payload = run.payload?;
        if payload.gmail_started == Some(true) || payload.provider != provider { return Some(Outcome::Skipped); }
        let mut pending = key.to_vec();
        pending.push(("status", "eq.pending".into()));
        let eligible: Vec<Eligibility> = self.db(Method::GET, RECIPIENTS,
            &[key[0].clone(), ("select", "email,departments,unspsc_codes".into())], None, None).await?;
        let valid = eligible.first().is_some_and(|row| payload.email.to.first() == Some(&row.email)
            && row.departments == payload.departments && row.unspsc_codes == payload.unspsc_codes)
            && run.valid_until.is_some_and(|end| end > self.config.now().timestamp())
            && payload.process_ids.iter().all(|id| matches.iter().any(|item| &item.process_id == id));
        if !valid {
            self.db::<Value>(Method::PATCH, DELIVERIES, &pending, Some(json!({"status":"failed","payload":null})), None).await?;
            return Some(Outcome::Failed);
        }
        let turn = {
            let mut next = self.next_send.lock().await;
            let turn = Instant::now().max(*next);
            *next = turn + Duration::from_millis(250);
            turn
        };
        tokio::time::sleep_until(turn.into()).await;
        let digest_key = format!("licitia-digest/{}/{today}", recipient.organization_id);
        let response = match self.mail {
            Mail::Resend(key) => self.config.client.post(&self.config.resend_url).header("Authorization",format!("Bearer {key}"))
                .header("Idempotency-Key", &digest_key).json(&payload.email).await.ok()?,
            Mail::Gmail { client_id, client_secret, refresh_token } => {
                let token = self.access_token(client_id, client_secret, refresh_token).await?;
                let message = encode_message(&payload.email, &digest_key)?;
                let mut claimed_filters = pending.clone();
                claimed_filters.push(("payload->>gmail_started", "is.null".into()));
                let mut claimed_payload = json!(payload);
                claimed_payload["gmail_started"] = json!(true);
                let claimed: Vec<Value> = self.db(Method::PATCH, DELIVERIES, &claimed_filters, Some(json!({"payload":claimed_payload})),
                    Some("return=representation")).await?;
                if claimed.is_empty() { return Some(Outcome::Skipped); }
                let response = self.config.client.post(&self.config.gmail_url).header("Authorization", format!("Bearer {token}"))
                    .json(json!({"raw":message})).await.ok()?;
                if matches!(response.status().as_u16(), 401 | 403 | 429) {
                    self.db::<Value>(Method::PATCH, DELIVERIES, &pending, Some(json!({"payload":payload})), None).await?;
                }
                response
            }
        };
        let id = provider_message_id(response)?;
        self.db::<Value>(Method::PATCH, DELIVERIES, &pending, Some(json!({"status":"sent","provider_id":id,
            "sent_at":self.config.now().strftime("%Y-%m-%dT%H:%M:%S%.6f%:z").to_string(),"payload":null})), None).await?;
        Some(Outcome::Sent)
    }

    async fn access_token(&self, client: &str, secret: &str, refresh: &str) -> Option<String> {
        let mut cached = self.gmail_token.lock().await;
        if cached.is_none() {
            let response: Value = self.config.client.post(&self.config.oauth_url).form([
                ("client_id",client),("client_secret",secret),("refresh_token",refresh),("grant_type","refresh_token"),
            ]).await.ok()?.ensure_successful().ok()?.json().ok()?;
            *cached = Some(response["access_token"].as_str().filter(|value| !value.is_empty())?.to_owned());
        }
        cached.clone()
    }
}

fn provider_message_id(response: ProviderResponse) -> Option<String> {
    let body: Value = response.ensure_successful().ok()?.json().ok()?;
    body["id"].as_str().filter(|id| !id.is_empty()).map(str::to_owned)
}

fn department(value: &str) -> String {
    let name = normalize(value);
    if name == "bogota" || ["bogota d c", "bogota dc", "distrito capital de bogota"].iter().any(|prefix| name.starts_with(prefix)) {
        "bogota".into()
    } else if name.contains("san andres") { "san andres".into() } else { name }
}

fn matches_for<'a>(recipient: &Recipient, invitations: &'a [Invitation], now: Timestamp) -> Vec<&'a Invitation> {
    let departments: HashSet<_> = recipient.departments.iter().map(|item| department(item)).collect();
    let codes: HashSet<_> = recipient.unspsc_codes.iter().filter_map(|code| unspsc(code)).collect();
    invitations.iter().filter(|item| item.closes_at.timestamp() > now && departments.contains(&department(&item.department)) &&
        codes.iter().any(|prefix| item.code.starts_with(prefix) || item.code.len() == 6 && prefix.starts_with(&item.code))).collect()
}

fn escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#x27;")
}

fn email(recipient: &Recipient, invitations: &[&Invitation], sender: &str) -> Email {
    let total = invitations.len();
    let details: String = invitations.iter().take(ITEM_LIMIT).map(|item| {
        let date = item.closes_at.strftime("%d/%m/%Y %H:%M");
        let link = match &item.url { Some(url) => format!("<a href=\"{}\">Abrir en SECOP II</a>", escape(url)),
            None => format!("<a href=\"{SEARCH}\">Buscar en SECOP II</a>") };
        let id: String = url::form_urlencoded::byte_serialize(item.process_id.as_bytes()).collect();
        format!("<li><strong>{}</strong><br>{} · {} · UNSPSC {}<br>{} · {}<br>Cierre: {date} (Colombia)<br>{link} · <a href=\"{DATASET}?id_del_proceso={id}\">Ver registro en Datos Abiertos</a></li>",
            escape(&item.title), escape(&item.entity), escape(&item.department), escape(&item.code), escape(&item.process_number), escape(&item.budget))
    }).collect();
    let note = if total > ITEM_LIMIT { format!("<p>Se muestran las {ITEM_LIMIT} invitaciones con cierre más próximo.</p>") } else { String::new() };
    let company = escape(&recipient.company_name);
    let html = format!("<h1>Mínima cuantía</h1><p>Invitaciones para {company} según los departamentos y rubros configurados.</p>{note}<ul>{details}</ul><p>SECOP II puede pedirte marcar «No soy un robot». Confirma el cronograma en SECOP II antes de presentar una oferta. Puedes pausar el resumen desde Alertas en LicitIA.</p>");
    Email { from:sender.into(), to:vec![recipient.email.clone()], subject:format!("LicitIA · Mínima cuantía · {total} {}",
        if total == 1 {"invitación abierta"} else {"invitaciones abiertas"}), html }
}

fn encode_message(email: &Email, digest_key: &str) -> Option<String> {
    let recipient = email.to.first()?;
    if [&email.from, recipient].iter().any(|header| header.contains(['\r','\n']) || !header.is_ascii()) { return None; }
    let domain = email.from.rsplit_once('@')?.1.trim_end_matches('>').trim();
    if domain.is_empty() || !domain.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-') { return None; }
    let message_id = sha256_hex(digest_key);
    let subject = STANDARD.encode(email.subject.as_bytes());
    let mut mime = format!("From: {}\r\nTo: {recipient}\r\nSubject: =?UTF-8?B?{subject}?=\r\nMessage-ID: <licitia-{message_id}@{domain}>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n",email.from);
    let body = STANDARD.encode(email.html.as_bytes());
    for line in body.as_bytes().chunks(76) { mime.push_str(std::str::from_utf8(line).ok()?); mime.push_str("\r\n"); }
    Some(URL_SAFE.encode(mime.as_bytes()))
}

pub(crate) fn routes(router: &mut Router, alerts: Arc<Alerts>) {
    router.post("/alerts/send-digest", move |request: RawRequest| {
        let alerts = alerts.clone();
        async move { alerts.send(Request::from_http(request)).await }
    }).middleware(Timeout::none());
}
