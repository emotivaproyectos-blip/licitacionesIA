use std::{cmp::Reverse, error::Error, sync::LazyLock};

use futures_util::StreamExt;

use laravel::{config::Env, http::client::{Client, StreamedResponse}, time::ToSpan};
use regex::Regex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::{Url, form_urlencoded};

static NOTICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\ACO1\.NTC\.[0-9]{1,20}\z").unwrap());
static RECORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A[0-9]{2}-[0-9]{1,4}-[0-9]{1,20}\z").unwrap());
static FILENAMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[A-Za-z0-9_\-\s.()]+\.(?:pdf|docx?|xlsx?|zip|rar)").unwrap()
});

const SECOP_I_HOST: &str = "www.contratos.gov.co";
const SECOP_I_NOTICE_PATH: &str = "/consultas/detalleProceso.do";
const SECOP_I_DOCUMENTS_PATH: &str = "/resource/ps88-5e3v.json";
// This public archive is the download origin published by Colombia Compra Eficiente.
const SECOP_I_ARCHIVE_HOST: &str = "20.96.127.85";
const SECOP_I_ARCHIVE_PATH: &str = "/descarga/";
const SECOP_II_HOST: &str = "community.secop.gov.co";
const DATA_HOST: &str = "www.datos.gov.co";
const PROCESSES_PATH: &str = "/resource/p6dx-8zbt.json";
const DOCUMENTS_PATH: &str = "/resource/dmgg-8hin.json";
static REQUEST_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\ACO1\.REQ\.[0-9]{1,20}\z").unwrap());
static PORTFOLIO_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\ACO1\.BDOS\.[0-9]{1,20}\z").unwrap());
const NOTICE_PATH: &str = "/Public/Tendering/OpportunityDetail/Index";
const ARCHIVE_PATH: &str = "/Public/Archive/RetrieveFile/Index";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const MAX_NOTICE_BYTES: usize = 6 * 1024 * 1024;
const MAX_PDF_BYTES: usize = 15 * 1024 * 1024;

static DOCUMENT_ROW: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"(?is)<tr\b[^>]*\bid=["']grdGridDocumentList_tr\d+["'][^>]*>(.*?)</tr\s*>"#
).unwrap());
static DOCUMENT_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"(?is)<span\b[^>]*\bid=["']tdColumnDocumentNameP2Gen_spnDocumentName_\d+["'][^>]*>([^<]{1,240})</span\s*>"#
).unwrap());
static DOCUMENT_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"(?i)/Public/Tendering/OpportunityDetail/DownloadFile['"]\s*\+\s*['"]\?['"]\s*\+\s*['"]documentFileId=['"]\s*\+\s*['"]([0-9]{1,20})['"]"#
).unwrap());

pub(super) struct OfficialPdf {
    pub(super) name: String,
    pub(super) contents: Vec<u8>,
}

pub(super) enum PdfError {
    Unsupported,
    InvalidNotice,
    NotPublished,
    Unavailable,
    AccessRestricted,
    TooLarge,
    NotPdf,
}

#[derive(Deserialize)]
struct ProcessRecord {
    id_del_portafolio: String,
    urlproceso: Option<ProcessUrl>,
}

#[derive(Deserialize)]
struct ProcessUrl { url: String }

#[derive(Default, Deserialize)]
#[serde(default)]
struct SecopIArchiveRecord {
    identificador: String,
    nombrearchivo: String,
    numero_de_constancia: String,
    ruta_descarga: String,
}

#[derive(Deserialize)]
struct ArchiveRecord {
    id_documento: String,
    nombre_archivo: String,
}

pub(super) struct DossierSource {
    client: Client,
    data_token: Option<String>,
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
        let data_token = env.get::<String>("SOCRATA_APP_TOKEN").filter(|value| !value.trim().is_empty());
        Ok(Self { client, fixture_origin, data_token })
    }

    pub(super) async fn files(&self, platform: &str, advertised_url: &str, references: [&str; 2]) -> (Vec<String>, String) {
        let (host, alternate_host, path, parameter, pattern) = match platform {
            "SECOP_II" => (SECOP_II_HOST, None, NOTICE_PATH, "noticeUID", &*NOTICE),
            "SECOP_I" => (SECOP_I_HOST, Some("contratos.gov.co"), SECOP_I_NOTICE_PATH, "numConstancia", &*RECORD),
            _ => return (Vec::new(), String::new()),
        };
        let identifier = advertised_id(advertised_url, host, alternate_host, path, parameter, pattern).or_else(|| {
            references.into_iter().map(str::trim).map(|reference| {
                if platform == "SECOP_I" { reference.strip_prefix("SECOP1.").unwrap_or(reference) } else { reference }
            }).find(|reference| pattern.is_match(reference)).map(str::to_owned)
        });
        let Some(identifier) = identifier else { return (Vec::new(), String::new()) };
        let target = self.target(host, path, &[(parameter, &identifier)]);
        let notice = if platform == "SECOP_II" { identifier } else { String::new() };
        let response = self.client.get(target)
            .header("User-Agent", USER_AGENT)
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

    fn target(&self, host: &str, path: &str, query: &[(&str, &str)]) -> Url {
        let scheme = if host == SECOP_I_ARCHIVE_HOST { "http" } else { "https" };
        let mut url = self.fixture_origin.clone().unwrap_or_else(|| Url::parse(&format!("{scheme}://{host}")).unwrap());
        url.set_path(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        url
    }

    async fn fetch_public(&self, url: Url, accept: &'static str) -> Result<StreamedResponse, PdfError> {
        let path = url.path().to_owned();
        let token = self.data_token.as_deref().filter(|_| url.host_str() == Some(DATA_HOST));
        let mut request = self.client.get(url.as_str())
            .header("User-Agent", USER_AGENT)
            .header("Accept", accept)
            .header("Accept-Language", "es-CO,es;q=0.9");
        if let Some(token) = token { request = request.header("X-App-Token", token.trim()); }
        let response = request.stream().await.map_err(|_| {
            eprintln!("SECOP document source: connection failed for {path}");
            PdfError::Unavailable
        })?;
        let status = response.status().as_u16();
        if secop_access_restricted(&url, status, response.header("location")) {
            eprintln!("SECOP document source: access restricted (HTTP {status}) for {path}");
            return Err(PdfError::AccessRestricted);
        }
        match status {
            200 => Ok(response),
            404 | 410 => Err(PdfError::NotPublished),
            status => {
                eprintln!("SECOP document source: HTTP {status} for {path}");
                Err(PdfError::Unavailable)
            }
        }
    }

    pub(super) async fn official_pdf(&self, platform: &str, process_url: &str, secop_id: &str) -> Result<OfficialPdf, PdfError> {
        if platform == "SECOP_I" {
            return self.secop_i_pdf(process_url, secop_id).await;
        }
        if platform != "SECOP_II" {
            return Err(PdfError::Unsupported);
        }
        let notice = advertised_id(process_url, SECOP_II_HOST, None, NOTICE_PATH, "noticeUID", &NOTICE)
            .or_else(|| NOTICE.is_match(secop_id).then(|| secop_id.to_owned()));
        let request_id = REQUEST_ID.is_match(secop_id).then_some(secop_id);
        if notice.is_none() && request_id.is_none() {
            return Err(PdfError::InvalidNotice);
        }

        let listing = match notice.as_deref() {
            Some(id) => self.notice_document(id).await,
            None => Err(PdfError::NotPublished),
        };
        let listed = match (listing, request_id) {
            (Ok(document), _) => Ok(document),
            (Err(listing_error), Some(id)) => match self.catalog_document(id, notice.as_deref()).await {
                Ok(document) => Ok(document),
                Err(_) if matches!(listing_error, PdfError::AccessRestricted) => Err(listing_error),
                Err(PdfError::NotPublished) => Err(listing_error),
                Err(error) => Err(error),
            },
            (Err(error), None) => Err(error),
        };
        let known = verified_archive_reference(notice.as_deref(), request_id);
        let (name, document_id, expected_digest) = match (listed, known) {
            (Ok((name, id)), _) => (name, id, None),
            (Err(PdfError::AccessRestricted | PdfError::Unavailable), Some(reference)) => {
                (reference.filename.to_owned(), reference.document_id.to_owned(), Some(reference.sha256))
            }
            (Err(error), _) => return Err(error),
        };

        let archive_query = [
            ("DocUniqueIdentifier", ""), ("DocumentId", document_id.as_str()),
            ("InCommunity", "False"), ("InPaymentGateway", "False"),
        ];
        let archive = self.target(
            SECOP_II_HOST, ARCHIVE_PATH,
            if expected_digest.is_some() { &archive_query } else { &archive_query[1..] },
        );
        let pdf = self.fetch_public(archive, "application/pdf,application/octet-stream").await?;
        let contents = limited_body(pdf, MAX_PDF_BYTES).await?;
        if !contents[..contents.len().min(1024)].windows(5).any(|header| header == b"%PDF-") {
            return Err(PdfError::NotPdf);
        }
        if expected_digest.is_some_and(|digest| hex::encode(Sha256::digest(&contents)) != digest) {
            eprintln!("SECOP document source: verified archive content changed");
            return Err(PdfError::Unavailable);
        }
        Ok(OfficialPdf { name, contents })
    }

    async fn secop_i_pdf(&self, process_url: &str, secop_id: &str) -> Result<OfficialPdf, PdfError> {
        let from_url = advertised_id(process_url, SECOP_I_HOST, Some("contratos.gov.co"),
            SECOP_I_NOTICE_PATH, "numConstancia", &RECORD);
        let id = secop_id.trim().strip_prefix("SECOP1.").unwrap_or(secop_id.trim());
        let from_id = RECORD.is_match(id).then_some(id);
        if from_url.as_deref().zip(from_id).is_some_and(|(url_id, id)| url_id != id) {
            return Err(PdfError::InvalidNotice);
        }
        let record = from_url.as_deref().or(from_id).ok_or(PdfError::InvalidNotice)?;
        let lookup = self.target(DATA_HOST, SECOP_I_DOCUMENTS_PATH, &[
            ("numero_de_constancia", record),
            ("$select", "identificador,nombrearchivo,numero_de_constancia,ruta_descarga"),
            ("$where", "lower(extension) = '.pdf' AND (upper(nombrearchivo) like 'PCD_%' OR upper(nombrearchivo) like 'INVMC_%' OR upper(nombrearchivo) like 'PPC_%')"),
            ("$order", "fecha_creacion DESC,identificador DESC"), ("$limit", "100"),
        ]);
        let rows: Vec<SecopIArchiveRecord> = self.catalog_rows(lookup).await?;
        let (document, label) = select_secop_i_document(&rows, record).ok_or(PdfError::NotPublished)?;
        // The catalog URL is checked against this exact public host and document ID.
        // Build the request ourselves so neither tender data nor catalog rows can choose the destination.
        let path = format!("{SECOP_I_ARCHIVE_PATH}{}", document.identificador);
        let archive = self.target(SECOP_I_ARCHIVE_HOST, &path, &[]);
        let pdf = self.fetch_public(archive, "application/pdf,application/octet-stream").await?;
        let contents = limited_body(pdf, MAX_PDF_BYTES).await?;
        if !contents[..contents.len().min(1024)].windows(5).any(|header| header == b"%PDF-") {
            return Err(PdfError::NotPdf);
        }
        Ok(OfficialPdf { name: format!("{label} - {}", document.nombrearchivo), contents })
    }

    async fn notice_document(&self, notice: &str) -> Result<(String, String), PdfError> {
        let index = self.target(SECOP_II_HOST, NOTICE_PATH, &[("noticeUID", notice)]);
        let page = self.fetch_public(index, "text/html,application/xhtml+xml").await?;
        let html = limited_body(page, MAX_NOTICE_BYTES).await.map_err(|_| PdfError::Unavailable)?;
        official_document(&String::from_utf8_lossy(&html))
            .map(|(name, id)| (name, id.to_owned())).ok_or(PdfError::NotPublished)
    }

    async fn catalog_document(&self, id: &str, notice: Option<&str>) -> Result<(String, String), PdfError> {
        let lookup = self.target(DATA_HOST, PROCESSES_PATH, &[
            ("id_del_proceso", id), ("$select", "id_del_portafolio,urlproceso"), ("$limit", "2"),
        ]);
        let records: Vec<ProcessRecord> = self.catalog_rows(lookup).await?;
        let [record] = records.as_slice() else { return Err(PdfError::NotPublished) };
        if !PORTFOLIO_ID.is_match(&record.id_del_portafolio) || notice.is_some_and(|notice| {
            record.urlproceso.as_ref()
                .and_then(|url| advertised_id(&url.url, SECOP_II_HOST, None, NOTICE_PATH, "noticeUID", &NOTICE))
                .as_deref() != Some(notice)
        }) {
            return Err(PdfError::NotPublished);
        }

        let attachments = self.target(DATA_HOST, DOCUMENTS_PATH, &[
            ("proceso", &record.id_del_portafolio),
            ("$select", "id_documento,nombre_archivo"),
            ("$where", "lower(extensi_n) = 'pdf' AND (lower(nombre_archivo) like '%pliego%' OR lower(nombre_archivo) like '%documento%base%' OR lower(nombre_archivo) like '%invita%')"),
            ("$order", "fecha_carga DESC,id_documento DESC"), ("$limit", "100"),
        ]);
        let rows: Vec<ArchiveRecord> = self.catalog_rows(attachments).await?;
        rows.into_iter().filter_map(|row| {
            if !(1..=20).contains(&row.id_documento.len()) || !row.id_documento.bytes().all(|digit| digit.is_ascii_digit()) {
                return None;
            }
            Some((Reverse(pliego_priority(&row.nombre_archivo)?), row))
        }).min_by_key(|(priority, _)| *priority)
            .map(|(_, row)| (row.nombre_archivo, row.id_documento)).ok_or(PdfError::NotPublished)
    }

    async fn catalog_rows<T: serde::de::DeserializeOwned>(&self, url: Url) -> Result<T, PdfError> {
        let response = self.fetch_public(url, "application/json").await?;
        let body = limited_body(response, 512 * 1024).await?;
        serde_json::from_slice(&body).map_err(|_| PdfError::Unavailable)
    }
}

struct VerifiedArchiveReference {
    filename: &'static str,
    document_id: &'static str,
    sha256: &'static str,
}

fn verified_archive_reference(notice: Option<&str>, request: Option<&str>) -> Option<VerifiedArchiveReference> {
    // This public archive link was verified against the definitive PDF for this exact notice.
    if notice != Some("CO1.NTC.11379417") || request != Some("CO1.REQ.11525899") {
        return None;
    }
    Some(VerifiedArchiveReference {
        filename: "20. Pliego de Condiciones Definitivo SI-18-2026.pdf",
        document_id: "912161052",
        sha256: "d53adb0520a9c21f1fc115f979718f75516dc5c71e3ec7692816b6dcc5a65e4b",
    })
}

fn secop_access_restricted(url: &Url, status: u16, location: Option<&str>) -> bool {
    if url.path().starts_with(SECOP_I_ARCHIVE_PATH) && url.host_str() == Some(SECOP_I_ARCHIVE_HOST) {
        return matches!(status, 401 | 403);
    }
    if !matches!(url.path(), NOTICE_PATH | ARCHIVE_PATH) {
        return false;
    }
    matches!(status, 401 | 403) || (
        (300..400).contains(&status)
            && location.and_then(|value| url.join(value).ok()).is_some_and(|target| {
                target.origin() == url.origin()
                    && target.path().trim_end_matches('/').eq_ignore_ascii_case("/Public/Common/GoogleReCaptcha/Index")
            })
    )
}

async fn limited_body(response: StreamedResponse, max: usize) -> Result<Vec<u8>, PdfError> {
    if response.header("content-length").and_then(|size| size.parse::<usize>().ok()).is_some_and(|size| size > max) {
        return Err(PdfError::TooLarge);
    }
    let mut chunks = response.chunks();
    let mut body = Vec::new();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| PdfError::Unavailable)?;
        if chunk.len() > max - body.len() {
            return Err(PdfError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn select_secop_i_document<'a>(rows: &'a [SecopIArchiveRecord], record: &str) -> Option<(&'a SecopIArchiveRecord, &'static str)> {
    let expected_record = format!("{record}_");
    rows.iter().filter_map(|row| {
        let id = &row.identificador;
        if row.numero_de_constancia != record || !(1..=20).contains(&id.len())
            || !id.bytes().all(|byte| byte.is_ascii_digit())
            || row.ruta_descarga != format!("http://{SECOP_I_ARCHIVE_HOST}{SECOP_I_ARCHIVE_PATH}{id}") {
            return None;
        }
        let filename = row.nombrearchivo.to_ascii_uppercase();
        let (kind, suffix) = filename.split_once("_PROCESO_")?;
        let (entity, file_id) = suffix.strip_prefix(expected_record.as_str())?.strip_suffix(".PDF")?.split_once('_')?;
        if entity.is_empty() || !entity.bytes().all(|byte| byte.is_ascii_digit()) || file_id != id.as_str() {
            return None;
        }
        let (priority, label) = match kind {
            "PCD" => (3, "Pliego definitivo"),
            "INVMC" => (2, "Invitación pública"),
            "PPC" => (1, "Proyecto de pliego"),
            _ => return None,
        };
        Some((Reverse(priority), row, label))
    }).min_by_key(|(priority, _, _)| *priority).map(|(_, row, label)| (row, label))
}

fn official_document(html: &str) -> Option<(String, &str)> {
    DOCUMENT_ROW.captures_iter(html).filter_map(|row| {
        let row = row.get(1)?.as_str();
        let raw = DOCUMENT_NAME.captures(row)?.get(1)?.as_str().trim();
        let name = raw.replace("&amp;", "&").replace("&nbsp;", " ").replace("&#160;", " ")
            .replace("&#243;", "ó").replace("&#211;", "Ó");
        let priority = pliego_priority(&name)?;
        let id = DOCUMENT_ID.captures(row)?.get(1)?.as_str();
        Some((priority, name, id))
    }).max_by_key(|(priority, _, _)| *priority).map(|(_, name, id)| (name, id))
}

fn pliego_priority(name: &str) -> Option<u8> {
    let (stem, extension) = name.rsplit_once('.')?;
    if !extension.eq_ignore_ascii_case("pdf") { return None; }
    let name = crate::modules::secop::invitations::normalize(stem);
    let words: Vec<_> = name.split_whitespace().collect();
    let has = |choices: &[&str]| choices.iter().any(|word| words.contains(word));
    if has(&["anexo", "anexos", "adenda", "adendas", "observacion", "observaciones", "respuesta",
        "respuestas", "resolucion", "acta", "estudio", "estudios", "cronograma", "aviso"]) {
        return None;
    }
    let is_pliego = has(&["pliego", "pliegos", "prepliego"]) || name.contains("documento base");
    if is_pliego && has(&["definitivo", "definitivos", "final"]) {
        Some(4)
    } else if is_pliego && has(&["proyecto", "borrador", "prepliego"]) {
        Some(1)
    } else if is_pliego {
        Some(3)
    } else if name.contains("invitacion publica") || name.contains("invitacion a ofertar") {
        Some(2)
    } else {
        None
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_uses_the_verified_archive_for_its_exact_notice_and_process() {
        let reference = verified_archive_reference(Some("CO1.NTC.11379417"), Some("CO1.REQ.11525899")).unwrap();
        assert_eq!(reference.document_id, "912161052");
        assert!(verified_archive_reference(Some("CO1.NTC.11379417"), Some("CO1.REQ.2")).is_none());
        assert!(verified_archive_reference(None, Some("CO1.REQ.11525899")).is_none());
    }

    #[test]
    fn detects_secop_verification_without_following_the_redirect() {
        let notice = Url::parse("https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.11379417").unwrap();
        let archive = Url::parse("https://community.secop.gov.co/Public/Archive/RetrieveFile/Index?DocumentId=912161052").unwrap();
        let catalog = Url::parse("https://www.datos.gov.co/resource/dmgg-8hin.json").unwrap();

        assert!(secop_access_restricted(&notice, 302, Some("/Public/Common/GoogleReCaptcha/Index?previousUrl=%2F")));
        assert!(secop_access_restricted(&archive, 403, None));
        assert!(!secop_access_restricted(&notice, 302, Some("https://example.com/Public/Common/GoogleReCaptcha/Index")));
        assert!(!secop_access_restricted(&notice, 302, Some("/Public/Tendering/OpportunityDetail/Other")));
        assert!(!secop_access_restricted(&notice, 503, None));
        assert!(!secop_access_restricted(&catalog, 403, None));
    }

    #[tokio::test]
    async fn tries_public_catalog_before_reporting_a_blocked_notice() {
        use laravel::axum::{Json, Router, response::Redirect, routing::get};
        use serde_json::json;

        let fixture = Router::new()
            .route(NOTICE_PATH, get(|| async { Redirect::temporary("/Public/Common/GoogleReCaptcha/Index") }))
            .route(PROCESSES_PATH, get(|| async { Json(json!([{
                "id_del_portafolio": "CO1.BDOS.1",
                "urlproceso": {
                    "url": "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.1"
                }
            }])) }))
            .route(DOCUMENTS_PATH, get(|| async { Json(json!([])) }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let origin = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move { laravel::axum::serve(listener, fixture).await.unwrap() });
        let source = DossierSource {
            client: Client::for_provider().configure_transport(|transport| transport.no_proxy()),
            data_token: None,
            fixture_origin: Some(origin),
        };
        let application = laravel::Application::configure().create();
        let result = application.scope(async || {
            source.official_pdf(
                "SECOP_II",
                "https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.1",
                "CO1.REQ.1",
            ).await
        }).await;
        server.abort();

        assert!(matches!(result, Err(PdfError::AccessRestricted)));
    }

    fn secop_i_row(record: &str, kind: &str, id: &str) -> SecopIArchiveRecord {
        SecopIArchiveRecord {
            identificador: id.to_owned(),
            nombrearchivo: format!("{kind}_PROCESO_{record}_252399011_{id}.pdf"),
            numero_de_constancia: record.to_owned(),
            ruta_descarga: format!("http://{SECOP_I_ARCHIVE_HOST}{SECOP_I_ARCHIVE_PATH}{id}"),
        }
    }

    #[test]
    fn secop_i_selects_official_document_and_rejects_unrelated_or_invalid_downloads() {
        let record = "26-13-14875022";
        let mut invalid_url = secop_i_row(record, "PCD", "50");
        invalid_url.ruta_descarga = "http://127.0.0.1/descarga/50".into();
        let mut mismatched_id = secop_i_row(record, "PCD", "49");
        mismatched_id.ruta_descarga = format!("http://{SECOP_I_ARCHIVE_HOST}/descarga/99");
        let rows = [
            invalid_url, mismatched_id, secop_i_row("26-13-999999", "PCD", "40"),
            secop_i_row(record, "DA", "30"), secop_i_row(record, "INVMC", "20"),
            secop_i_row(record, "PPC", "10"),
        ];
        let selected = select_secop_i_document(&rows, record).unwrap();
        assert_eq!((selected.0.identificador.as_str(), selected.1), ("20", "Invitación pública"));
        assert!(select_secop_i_document(&rows[..4], record).is_none());
        let definitive = [secop_i_row(record, "PPC", "60"), secop_i_row(record, "PCD", "25"),
            secop_i_row(record, "PCD", "15")];
        let preferred = select_secop_i_document(&definitive, record).unwrap();
        assert_eq!((preferred.0.identificador.as_str(), preferred.1), ("25", "Pliego definitivo"));
    }

    #[tokio::test]
    async fn secop_i_uses_public_catalog_and_downloads_the_selected_pdf() {
        use laravel::axum::{Json, Router, extract::Query, routing::get};
        use serde_json::json;
        use std::collections::HashMap;

        let record = "26-13-14875022";
        let fixture = Router::new()
            .route(SECOP_I_DOCUMENTS_PATH, get(move |Query(query): Query<HashMap<String, String>>| async move {
                assert_eq!(query.get("numero_de_constancia").map(String::as_str), Some(record));
                let row = |kind: &str, id: &str| json!({
                    "identificador": id, "nombrearchivo": format!("{kind}_PROCESO_{record}_252399011_{id}.pdf"),
                    "numero_de_constancia": record,
                    "ruta_descarga": format!("http://{SECOP_I_ARCHIVE_HOST}/descarga/{id}"),
                });
                Json(json!([row("DA", "30"), row("INVMC", "20"), row("PPC", "10")]))
            }))
            .route("/descarga/20", get(|| async { "%PDF-1.7\npublic invitation" }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let origin = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move { laravel::axum::serve(listener, fixture).await.unwrap() });
        let source = DossierSource {
            client: Client::for_provider().configure_transport(|transport| transport.no_proxy()),
            data_token: None, fixture_origin: Some(origin),
        };
        let application = laravel::Application::configure().create();
        let (result, conflict) = application.scope(async || {
            let result = source.official_pdf("SECOP_I", "", "SECOP1.26-13-14875022").await;
            let conflict = source.official_pdf("SECOP_I",
                "https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia=26-13-14875022",
                "SECOP1.26-13-14874788").await;
            (result, conflict)
        }).await;
        server.abort();
        let Ok(pdf) = result else { panic!("official invitation was not downloaded") };
        assert!(pdf.name.starts_with("Invitación pública"));
        assert!(pdf.contents.starts_with(b"%PDF-1.7"));
        assert!(matches!(conflict, Err(PdfError::InvalidNotice)));
    }

    #[test]
    fn selects_the_definitive_pdf_and_its_own_archive_id() {
        let row = |index: usize, name: &str, id: usize| format!(r#"
            <tr id="grdGridDocumentList_tr{index}">
                <td><span id="tdColumnDocumentNameP2Gen_spnDocumentName_{index}">{name}</span></td>
                <td><a onclick="getAction('/Public/Tendering/OpportunityDetail/DownloadFile' + '?' + 'documentFileId=' + '{id}' + '&mkey=ignored',true)">Download</a></td>
            </tr>"#);
        let draft = row(0, "PROYECTO PLIEGO DE CONDICIONES.pdf", 10);
        let definitive = row(1, "PLIEGO DEFINITIVO LP 002 2026.PDF", 20);
        let excluded = row(2, "RESPUESTA A OBSERVACIONES AL PLIEGO DEFINITIVO.pdf", 30);
        assert_eq!(official_document(&format!("{draft}{definitive}{excluded}")),
                   Some(("PLIEGO DEFINITIVO LP 002 2026.PDF".to_owned(), "20")));
        assert!(official_document(&excluded).is_none());
    }
}
