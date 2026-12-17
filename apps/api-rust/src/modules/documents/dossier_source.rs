use std::{error::Error, sync::LazyLock};

use laravel::{config::Env, http::client::Client, time::ToSpan};
use regex::Regex;
use url::{Url, form_urlencoded};

static NOTICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\ACO1\.NTC\.[0-9]{1,20}\z").unwrap());
static RECORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A[0-9]{2}-[0-9]{1,4}-[0-9]{1,20}\z").unwrap());
static FILENAMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[A-Za-z0-9_\-\s.()]+\.(?:pdf|docx?|xlsx?|zip|rar)").unwrap()
});

pub(super) struct DossierSource {
    client: Client,
    fixture_origin: Option<Url>,
}

impl DossierSource {
    pub(super) fn new(env: &Env) -> Result<Self, Box<dyn Error>> {
        let fixture_origin = env.get::<String>("LICITIA_SECOP_DOSSIER_ORIGIN")
            .map(|origin| Url::parse(&origin)).transpose()?;
        if fixture_origin.as_ref().is_some_and(|url| {
            url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.path() != "/"
                || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
        }) {
            return Err("LICITIA_SECOP_DOSSIER_ORIGIN must be an HTTP origin on 127.0.0.1".into());
        }
        let client = Client::for_provider().configure_transport(|transport| transport.no_proxy())
            .timeout(8.seconds()).connect_timeout(8.seconds());
        Ok(Self { client, fixture_origin })
    }

    pub(super) async fn files(&self, platform: &str, advertised_url: &str, references: [&str; 2]) -> (Vec<String>, String) {
        let (host, alternate_host, path, parameter, pattern) = match platform {
            "SECOP_II" => ("community.secop.gov.co", None, "/Public/Tendering/OpportunityDetail/Index", "noticeUID", &*NOTICE),
            "SECOP_I" => ("www.contratos.gov.co", Some("contratos.gov.co"), "/consultas/detalleProceso.do", "numConstancia", &*RECORD),
            _ => return (Vec::new(), String::new()),
        };
        let identifier = advertised_id(advertised_url, host, alternate_host, path, parameter, pattern).or_else(|| {
            references.into_iter().map(str::trim).map(|reference| {
                if platform == "SECOP_I" { reference.strip_prefix("SECOP1.").unwrap_or(reference) } else { reference }
            }).find(|reference| pattern.is_match(reference)).map(str::to_owned)
        });
        let Some(identifier) = identifier else { return (Vec::new(), String::new()) };
        let target = if let Some(origin) = &self.fixture_origin {
            format!("{}{path}?{parameter}={identifier}", origin.as_str().trim_end_matches('/'))
        } else {
            format!("https://{host}{path}?{parameter}={identifier}")
        };
        let notice = if platform == "SECOP_II" { identifier } else { String::new() };
        let response = self.client.get(target)
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
            .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            .header("Accept-Language", "es-ES,es;q=0.9,en;q=0.8")
            .await;
        let Ok(response) = response else { return (Vec::new(), notice) };
        if response.status().as_u16() != 200 {
            return (Vec::new(), notice);
        }

        let html = response.text();
        let mut seen = std::collections::HashSet::new();
        let files = FILENAMES.find_iter(&html).map(|item| item.as_str().trim()).filter(|filename| {
            let lowercase = filename.to_lowercase();
            filename.chars().count() > 4 && !["bundle", "script", "style", "jquery", "logo", "icon", "favicon", "vortal", "secop_logo"]
                .iter().any(|asset| lowercase.contains(asset)) && seen.insert(*filename)
        }).map(str::to_owned).collect();
        (files, notice)
    }
}

fn advertised_id(url: &str, host: &str, alternate_host: Option<&str>, path: &str, parameter: &str, pattern: &Regex) -> Option<String> {
    // The supplied URL contributes only its validated public identifier.
    let cleaned = url.trim().replace(['\r', '\n', '\t'], "");
    let (scheme, remainder) = cleaned.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return None;
    }
    let boundary = remainder.find(['/', '?', '#'])?;
    let (authority, tail) = remainder.split_at(boundary);
    let authority = authority.strip_suffix(":443").unwrap_or(authority);
    if !authority.eq_ignore_ascii_case(host) && !alternate_host.is_some_and(|alternate| authority.eq_ignore_ascii_case(alternate)) {
        return None;
    }
    let (actual_path, query) = tail.split('#').next()?.split_once('?')?;
    if !actual_path.trim_end_matches('/').eq_ignore_ascii_case(path) || query.split('&').take(21).count() > 20 {
        return None;
    }
    let mut ids = form_urlencoded::parse(query.as_bytes()).filter(|(key, _)| key == parameter);
    let (_, id) = ids.next()?;
    if ids.next().is_some() || !pattern.is_match(&id) {
        return None;
    }
    Some(id.into_owned())
}
