use std::{
    collections::{HashMap, VecDeque},
    fmt,
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use laravel::{
    axum::{Json, http::{HeaderMap, HeaderValue, StatusCode, header::RETRY_AFTER}, response::{IntoResponse, Response as AxumResponse}},
    http::{Middleware, Next, Request, Response},
    redis, str::uuid,
};
use serde_json::json;
use tokio::time::timeout;
use uuid::Uuid;

const LIMIT: usize = 120;
const WINDOW: Duration = Duration::from_secs(60);
const REDIS_TIMEOUT: Duration = Duration::from_millis(250);

// Use the same key, window and atomic reservation as FastAPI during the rollout.
const RESERVE_REQUEST: &str = "
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local count = redis.call('ZCARD', KEYS[1])
if count >= tonumber(ARGV[2]) then return -1 end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return count + 1
";

pub struct RateLimiter {
    tag: &'static str,
    limit: usize,
    use_redis: bool,
    local: Mutex<LocalWindows>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Principal {
    Ip(IpAddr),
    Account(Uuid),
}

impl fmt::Display for Principal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ip(ip) => write!(formatter, "ip:{ip}"),
            Self::Account(account) => write!(formatter, "account:{account}"),
        }
    }
}

#[derive(Default)]
struct LocalWindows {
    clients: HashMap<Principal, VecDeque<Instant>>,
    since_cleanup: u16,
}

pub(crate) struct Reservation {
    allowed: bool,
    remaining: usize,
    reset: u64,
}

impl RateLimiter {
    pub fn new(tag: &'static str, use_redis: bool) -> Self {
        Self { tag, limit: LIMIT, use_redis, local: Mutex::default() }
    }

    pub fn with_limit(mut self, limit: usize) -> Self {
        self.limit = limit;
        self
    }

    async fn reserve(&self, principal: Principal) -> Reservation {
        if self.use_redis
            && let Ok(Ok(count)) = timeout(REDIS_TIMEOUT, reserve_in_redis(self.tag, principal, self.limit)).await
        {
            return Reservation {
                allowed: count > 0,
                remaining: if count < 0 { 0 } else { self.limit.saturating_sub(count as usize) },
                reset: WINDOW.as_secs(),
            };
        }

        self.local.lock().unwrap_or_else(|error| error.into_inner()).reserve(principal, self.limit)
    }

    pub(crate) async fn enforce(&self, principal: Principal) -> Result<Reservation, AxumResponse> {
        let reservation = self.reserve(principal).await;
        if reservation.allowed {
            Ok(reservation)
        } else {
            Err(self.rejected(reservation.reset))
        }
    }

    pub(crate) fn write_headers(&self, headers: &mut HeaderMap, reservation: &Reservation) {
        headers.insert("x-ratelimit-limit", HeaderValue::from(self.limit));
        headers.insert("x-ratelimit-remaining", HeaderValue::from(reservation.remaining));
        headers.insert("x-ratelimit-reset", HeaderValue::from(reservation.reset));
    }

    fn rejected(&self, reset: u64) -> AxumResponse {
        let body = json!({"detail": {
            "error": "Demasiadas peticiones (Rate Limit Exceeded)",
            "message": format!("Has alcanzado el límite de {} peticiones por minuto. Por favor espera {reset} segundos antes de reintentar.", self.limit),
            "retry_after_seconds": reset,
        }});
        let mut response = (StatusCode::TOO_MANY_REQUESTS, Json(body)).into_response();
        response.headers_mut().insert(RETRY_AFTER, HeaderValue::from(reset));
        response
    }
}

async fn reserve_in_redis(tag: &str, principal: Principal, limit: usize) -> laravel::Result<i64> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64();
    Ok(redis::default_connection()?
        .eval(RESERVE_REQUEST)
        .key(format!("ratelimit:{tag}:{principal}"))
        .arg(now - WINDOW.as_secs_f64())
        .arg(limit)
        .arg(now)
        .arg(uuid().simple().to_string())
        .arg(WINDOW.as_secs() + 5)
        .await?)
}

impl LocalWindows {
    fn reserve(&mut self, principal: Principal, limit: usize) -> Reservation {
        let now = Instant::now();
        self.since_cleanup += 1;
        if self.since_cleanup >= 512 {
            self.since_cleanup = 0;
            self.clients.retain(|_, requests| {
                requests.back().is_some_and(|last| now.duration_since(*last) < WINDOW)
            });
        }

        let requests = self.clients.entry(principal).or_default();
        while requests.front().is_some_and(|first| now.duration_since(*first) >= WINDOW) {
            requests.pop_front();
        }
        if requests.len() >= limit {
            let reset = requests.front().map_or(WINDOW, |first| WINDOW - now.duration_since(*first));
            return Reservation { allowed: false, remaining: 0, reset: reset.as_secs().max(1) };
        }
        requests.push_back(now);
        Reservation { allowed: true, remaining: limit - requests.len(), reset: WINDOW.as_secs() }
    }
}

impl Middleware for RateLimiter {
    async fn handle(&self, request: Request, next: Next) -> laravel::Result<Response> {
        let reservation = self.reserve(Principal::Ip(request.ip())).await;
        let mut response = if reservation.allowed {
            next.run(request).await
        } else {
            Response::new(self.rejected(reservation.reset))
        };
        self.write_headers(response.headers_mut(), &reservation);
        Ok(response)
    }
}
