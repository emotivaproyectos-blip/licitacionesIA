use laravel::{axum::http::Method, config::Env, http::client::{Client, PendingRequest}, time::ToSpan};
use sha2::{Digest, Sha256};
use url::Url;

pub(crate) struct Postgrest {
    url: Url,
    key: String,
    client: Client,
}

impl Postgrest {
    pub(crate) fn is_loopback(&self) -> bool {
        self.url.scheme() == "http" && self.url.host_str() == Some("127.0.0.1")
    }
    pub(crate) fn new(env: &Env, seconds: i64) -> Option<Self> {
        let url = env.get::<String>("SUPABASE_URL")?;
        let origin = url.trim_end_matches('/');
        let origin = origin.strip_suffix("/rest/v1").unwrap_or(origin);
        let url = Url::parse(&format!("{origin}/rest/v1/")).ok()?;
        let key = env.get::<String>("SUPABASE_SERVICE_ROLE_KEY").filter(|value| !value.is_empty())?;
        Some(Self { url, key, client: Client::for_provider().timeout(seconds.seconds()) })
    }

    pub(crate) fn request(&self, method: Method, table: &'static str) -> PendingRequest {
        self.client.request(method, format!("{}{table}", self.url))
            .header("apikey", &self.key).header("Authorization", format!("Bearer {}", self.key)).accept_json()
    }
}

pub(crate) fn sha256_hex(value: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(value))
}
