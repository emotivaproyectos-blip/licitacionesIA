use laravel::{config::Env, http::client::{Client, Response}, time::ToSpan};
use std::fmt;
use serde_json::{Value, json};
use url::Url;

pub(crate) struct Gemini {
    client: Client,
    key: Option<String>,
    model: String,
    endpoint: Option<Url>,
    rup_endpoint: Option<Url>,
    diagnosis_endpoint: Option<Url>,
}

const LEGACY_MODEL: &str = "gemini-1.5-pro";

pub(crate) enum GenerateError {
    MissingKey,
    Connection,
    Status(u16),
    EmptyContent,
    InvalidResponse,
}

impl fmt::Display for GenerateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingKey => formatter.write_str("GEMINI_API_KEY2 ni GEMINI_API_KEY están configuradas en el servidor."),
            Self::Connection => formatter.write_str("No fue posible conectar con Gemini."),
            Self::Status(status) => write!(formatter, "Error de Gemini ({status}). Verifica la clave GEMINI_API_KEY2, el modelo y la cuota."),
            Self::EmptyContent => formatter.write_str("Gemini no devolvió contenido utilizable."),
            Self::InvalidResponse => formatter.write_str("Gemini devolvió una respuesta inválida."),
        }
    }
}

impl Gemini {
    pub(crate) fn from_environment(env: &Env) -> Self {
        let key = env.get::<String>("GEMINI_API_KEY2").filter(|key| !key.is_empty())
            .or_else(|| env.get::<String>("GEMINI_API_KEY").filter(|key| !key.is_empty()));
        let model = env.get::<String>("GEMINI_MODEL").unwrap_or_else(|| LEGACY_MODEL.into());
        let rup_model = env.get::<String>("GEMINI_RUP_MODEL").filter(|value| !value.is_empty()).unwrap_or_else(|| LEGACY_MODEL.into());
        let base = match env.get::<String>("LICITIA_GEMINI_ORIGIN") {
            None => Url::parse("https://generativelanguage.googleapis.com/").ok(),
            Some(origin) => Url::parse(&origin).ok().filter(|url| {
                url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.path() == "/"
                    && url.username().is_empty() && url.password().is_none()
                    && url.query().is_none() && url.fragment().is_none()
            }),
        };
        let endpoint = base.clone().and_then(|url| generate_content_url(url, &model));
        let rup_endpoint = base.clone().and_then(|url| generate_content_url(url, &rup_model));
        let diagnosis_endpoint = base.and_then(|url| generate_content_url(url, "gemini-flash-lite-latest"));
        Self { client: Client::for_provider().timeout(40.seconds()).connect_timeout(40.seconds()), key, model, endpoint, rup_endpoint, diagnosis_endpoint }
    }

    pub(crate) fn model(&self) -> &str {
        &self.model
    }

    pub(crate) fn rup_available(&self) -> bool {
        self.key.is_some() && self.rup_endpoint.is_some()
    }

    pub(crate) async fn generate(&self, instruction: &str, prompt: &str) -> Result<String, GenerateError> {
        let response = self.post(self.endpoint.as_ref(), json!({
            "contents": [{"parts": [{"text": format!("{instruction}\n\n{prompt}")}]}],
            "generationConfig": {"temperature": 0.2, "maxOutputTokens": 2048},
        }), 30).await?;
        visible_content(response)
    }

    pub(crate) async fn diagnose(&self, instruction: &str, prompt: &str) -> Result<String, GenerateError> {
        let response = self.post(self.diagnosis_endpoint.as_ref(), json!({
            "contents": [{"parts": [{"text": prompt}]}],
            "systemInstruction": {"parts": [{"text": instruction}]},
            "generationConfig": {"temperature":0, "maxOutputTokens":8192, "responseMimeType":"application/json"},
        }), 45).await?;
        visible_content(response)
    }

    pub(crate) async fn rup_json(&self, prompt: &str) -> Option<String> {
        let response = self.post(self.rup_endpoint.as_ref(), json!({
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0.1, "responseMimeType": "application/json"},
        }), 40).await.ok()?;
        if response.status().as_u16() != 200 {
            return None;
        }
        let document: Value = response.json().ok()?;
        let parts = document.pointer("/candidates/0/content/parts")?.as_array()?;
        let mut content = String::new();
        for part in parts {
            if let Some(text) = part.as_object()?.get("text") {
                content.push_str(text.as_str()?);
            }
        }
        Some(content)
    }

    async fn post(&self, endpoint: Option<&Url>, payload: Value, timeout_seconds: i64) -> Result<Response, GenerateError> {
        let key = self.key.as_deref().ok_or(GenerateError::MissingKey)?;
        let endpoint = endpoint.ok_or(GenerateError::Connection)?;
        self.client.post(endpoint.to_string())
            .header("x-goog-api-key", key)
            .timeout(timeout_seconds.seconds())
            .json(payload).await.map_err(|_| GenerateError::Connection)
    }
}

fn visible_content(response: Response) -> Result<String, GenerateError> {
        if !response.status().is_success() {
            return Err(GenerateError::Status(response.status().as_u16()));
        }
        let document: Value = response.json().map_err(|_| GenerateError::InvalidResponse)?;
        let parts = document.get("candidates").and_then(Value::as_array).and_then(|candidates| candidates.first())
            .and_then(|candidate| candidate.get("content")).and_then(|content| content.get("parts"))
            .and_then(Value::as_array).ok_or(GenerateError::EmptyContent)?;
        let text: String = parts.iter().filter(|part| part.get("thought").and_then(Value::as_bool) != Some(true))
            .filter_map(|part| part.get("text").and_then(Value::as_str)).collect();
        let text = text.trim();
        if text.is_empty() { Err(GenerateError::EmptyContent) } else { Ok(text.to_owned()) }
}

fn generate_content_url(mut url: Url, model: &str) -> Option<Url> {
    url.path_segments_mut().ok()?.clear().extend(["v1beta", "models", &format!("{model}:generateContent")]);
    Some(url)
}
