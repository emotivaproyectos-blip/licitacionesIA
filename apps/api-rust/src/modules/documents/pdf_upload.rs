use std::{env, error::Error, path::Path, process::Stdio, time::Duration};

use http_body_util::{BodyDataStream, BodyExt, LengthLimitError, Limited};
use laravel::{
    axum::{body::{Bytes, HttpBody}, http::{StatusCode, header::{CONTENT_LENGTH, CONTENT_TYPE}}, response::Response},
    http::Request,
};
use multer::{Field, Multipart};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command, sync::Semaphore, time::timeout};

use crate::core::request_body::{body_too_large, detail};

const FILE_LIMIT: usize = 15 * 1024 * 1024;
pub(super) const UPLOAD_BODY_LIMIT: usize = FILE_LIMIT + 64 * 1024;
const TEXT_LIMIT: usize = 250_000;
const WORKER_ENV: &[&str] = &["SYSTEMROOT", "WINDIR", "TEMP", "TMP"];

pub(super) struct PdfUpload {
    slots: Semaphore,
}

impl PdfUpload {
    pub(super) fn new() -> Self {
        Self { slots: Semaphore::new(2) }
    }

    pub(super) async fn extract(&self, request: Request) -> Result<(String, String), Response> {
        let _slot = self.slot(&request)?;
        let (pdf, filename, _) = self.read_upload(request, false).await?;
        let text = self.extract_pdf(&pdf).await?;
        Ok((text, filename))
    }

    pub(super) fn slot(&self, request: &Request) -> Result<tokio::sync::SemaphorePermit<'_>, Response> {
        let content_type = request.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
        if !content_type.to_ascii_lowercase().starts_with("multipart/form-data;") {
            return Err(detail(StatusCode::BAD_REQUEST, "Adjunta el documento como archivo."));
        }
        self.slots.try_acquire().map_err(|_| {
            detail(StatusCode::TOO_MANY_REQUESTS, "Hay documentos en procesamiento. Vuelve a intentar en unos segundos.")
        })
    }

    pub(super) async fn read_upload(&self, request: Request, allow_docx: bool) -> Result<(Bytes, String, bool), Response> {
        let content_type = request.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
        let boundary = multer::parse_boundary(content_type).map_err(|_| {
            detail(StatusCode::BAD_REQUEST, "Missing boundary in multipart.")
        })?;
        timeout(Duration::from_secs(30), read_pdf_form(request, boundary, allow_docx)).await.map_err(|_| {
            detail(StatusCode::REQUEST_TIMEOUT, "El documento tardó demasiado en llegar.")
        })?
    }

    pub(super) async fn extract_pdf(&self, pdf: &[u8]) -> Result<String, Response> {
        let data = self.run_worker(pdf, "pdf", TEXT_LIMIT * 4).await?;
        let text = String::from_utf8(data).map_err(|_| invalid_pdf())?;
        if text.chars().count() > TEXT_LIMIT {
            return Err(invalid_pdf());
        }
        Ok(text)
    }

    pub(super) async fn extract_docx(&self, data: &[u8]) -> Result<super::docx::DocxFields, Response> {
        let result = self.run_worker(data, "docx", FILE_LIMIT).await?;
        serde_json::from_slice(&result).map_err(|_| invalid_pdf())
    }

    async fn run_worker(&self, data: &[u8], operation: &str, output_limit: usize) -> Result<Vec<u8>, Response> {
        let mut command = Command::new(env::current_exe().map_err(|_| invalid_pdf())?);
        command.args(["--document-worker", operation])
            .env_clear().envs(WORKER_ENV.iter().filter_map(|key| env::var_os(key).map(|value| (key, value))))
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        let mut child = command.spawn().map_err(|_| invalid_pdf())?;
        let mut stdin = child.stdin.take().ok_or_else(invalid_pdf)?;
        let mut stdout = child.stdout.take().ok_or_else(invalid_pdf)?.take((output_limit + 1) as u64);
        let mut output = Vec::new();
        let transfer = async {
            tokio::try_join!(child.wait(), async move {
                stdin.write_all(data).await?;
                stdin.shutdown().await
            }, stdout.read_to_end(&mut output))
        };
        match timeout(Duration::from_secs(12), transfer).await {
            Ok(Ok((status, _, _))) if status.success() && output.len() <= output_limit => Ok(output),
            Err(_) => {
                let _ = child.kill().await;
                Err(detail(StatusCode::UNPROCESSABLE_ENTITY, "El documento excedió el tiempo de procesamiento."))
            }
            _ => {
                let _ = child.kill().await;
                Err(invalid_pdf())
            }
        }
    }
}

async fn read_pdf_form(request: Request, boundary: String, allow_docx: bool) -> Result<(Bytes, String, bool), Response> {
    let declared_length = request.headers().get(CONTENT_LENGTH)
        .and_then(|length| length.to_str().ok()).and_then(|length| length.parse::<usize>().ok());
    let body = request.into_http().into_body();
    if declared_length == Some(0) || body.is_end_stream() {
        return Err(missing_file());
    }
    let mut body = Limited::new(body, UPLOAD_BODY_LIMIT);
    let mut multipart = Multipart::new(BodyDataStream::new(&mut body), boundary);
    let file = multipart.next_field().await.map_err(multipart_error)?.ok_or_else(missing_file)?;
    let (filename, is_file) = (file_name(&file)?.to_owned(), file.name() == Some("file"));
    let data = file.bytes().await.map_err(multipart_error)?;
    if let Some(extra) = multipart.next_field().await.map_err(multipart_error)? {
        file_name(&extra)?;
        return Err(detail(StatusCode::BAD_REQUEST, "Too many files. Maximum number of files is 1."));
    }
    drop(multipart);
    // Count trailing multipart bytes against the request limit as FastAPI does.
    while let Some(frame) = body.frame().await {
        frame.map_err(|error| body_stream_error(error.as_ref()))?;
    }

    if !is_file || filename.is_empty() {
        return Err(missing_file());
    }
    let filename = filename.rsplit(['/', '\\']).next().unwrap_or_default();
    let extension = Path::new(filename).extension().and_then(|extension| extension.to_str()).unwrap_or_default();
    let is_docx = allow_docx && extension.eq_ignore_ascii_case("docx");
    if !is_docx && !extension.eq_ignore_ascii_case("pdf") {
        return Err(detail(StatusCode::BAD_REQUEST, "Formato de documento no admitido."));
    }
    if data.len() > FILE_LIMIT {
        return Err(detail(StatusCode::PAYLOAD_TOO_LARGE, "El documento supera el límite de 15 MB."));
    }
    if data.is_empty() {
        return Err(detail(StatusCode::BAD_REQUEST, "El documento está vacío."));
    }
    Ok((data, filename.chars().take(255).collect(), is_docx))
}

fn file_name<'a>(field: &'a Field<'_>) -> Result<&'a str, Response> {
    if field.name().is_none() {
        return Err(detail(StatusCode::BAD_REQUEST, "The Content-Disposition header field \"name\" must be provided."));
    }
    field.file_name().ok_or_else(|| detail(StatusCode::BAD_REQUEST, "Too many fields. Maximum number of fields is 0."))
}

fn multipart_error(error: multer::Error) -> Response {
    match error {
        multer::Error::StreamReadFailed(cause) => body_stream_error(cause.as_ref().as_ref()),
        multer::Error::IncompleteFieldData { .. } => missing_file(),
        _ => detail(StatusCode::BAD_REQUEST, "Invalid multipart data."),
    }
}

fn body_stream_error(error: &(dyn Error + 'static)) -> Response {
    if std::iter::successors(Some(error), |&error| error.source()).any(|cause| cause.is::<LengthLimitError>()) {
        body_too_large()
    } else {
        detail(StatusCode::BAD_REQUEST, "There was an error parsing the body")
    }
}

fn missing_file() -> Response {
    detail(StatusCode::BAD_REQUEST, "Adjunta un documento válido.")
}

fn invalid_pdf() -> Response {
    detail(StatusCode::UNPROCESSABLE_ENTITY, "El documento es inválido o supera los límites de procesamiento.")
}
