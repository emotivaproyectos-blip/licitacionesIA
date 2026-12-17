use std::{env, error::Error, io::{self, Read, Write}, process::ExitCode};

use pdf_extract::{Document, MediaBox, OutputDev, OutputError, Transform, output_doc};

const FILE_LIMIT: u64 = 15 * 1024 * 1024;
const TEXT_LIMIT: usize = 250_000;

pub(crate) fn run_if_requested() -> Option<ExitCode> {
    let mut args = env::args_os().skip(1);
    if args.next()?.to_str() != Some("--document-worker") {
        return None;
    }
    let operation = args.next();
    let result = match (operation.as_deref().and_then(|value| value.to_str()), args.next()) {
        (Some(operation @ ("pdf" | "docx")), None) => parse_stdin(operation),
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid document worker operation").into()),
    };
    Some(if result.is_ok() { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}

fn parse_stdin(operation: &str) -> Result<(), Box<dyn Error>> {
    #[cfg(unix)]
    {
        // Apply limits before reading untrusted input. This process handles one document.
        for (resource, max) in [(libc::RLIMIT_CPU, 8), (libc::RLIMIT_AS, 768 * 1024 * 1024)] {
            let limit = libc::rlimit { rlim_cur: max, rlim_max: max };
            if unsafe { libc::setrlimit(resource, &limit) } != 0 {
                return Err(io::Error::last_os_error().into());
            }
        }
    }
    let mut data = Vec::new();
    io::stdin().lock().take(FILE_LIMIT + 1).read_to_end(&mut data)?;
    if data.is_empty() || data.len() as u64 > FILE_LIMIT {
        return Err(invalid_pdf().into());
    }
    let mut stdout = io::stdout().lock();
    match operation {
        "pdf" => stdout.write_all(extract_pdf(&data)?.as_bytes())?,
        "docx" => serde_json::to_writer(stdout, &super::docx::extract(&data)?)?,
        _ => unreachable!(),
    }
    Ok(())
}

fn invalid_pdf() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid PDF or document limit exceeded")
}

fn extract_pdf(data: &[u8]) -> Result<String, Box<dyn Error>> {
    let header = &data[..data.len().min(1024)];
    if !header.windows(5).any(|bytes| bytes == b"%PDF-") {
        return Err(invalid_pdf().into());
    }
    let document = Document::load_mem(data)?;
    if document.trailer.get(b"Encrypt").is_ok() || document.get_pages().len() > 100 {
        return Err(invalid_pdf().into());
    }
    let mut output = TextOutput::default();
    output_doc(&document, &mut output)?;
    Ok(output.text)
}

#[derive(Default)]
struct TextOutput {
    text: String,
    characters: usize,
    previous: Option<Glyph>,
}

struct Glyph {
    along: f64,
    across: f64,
    direction: (f64, f64),
    space: f64,
}

impl TextOutput {
    fn push(&mut self, text: &str) -> Result<(), OutputError> {
        self.characters += text.chars().count();
        if self.characters > TEXT_LIMIT {
            return Err(invalid_pdf().into());
        }
        self.text.push_str(text);
        Ok(())
    }
}

impl OutputDev for TextOutput {
    fn begin_page(&mut self, page: u32, _: &MediaBox, _: Option<(f64, f64, f64, f64)>) -> Result<(), OutputError> {
        if page > 1 { self.push("\n")?; }
        self.previous = None;
        Ok(())
    }

    fn end_page(&mut self) -> Result<(), OutputError> {
        if self.previous.is_some() { self.push("\n")?; }
        Ok(())
    }

    fn output_character(&mut self, trm: &Transform, width: f64, _: f64, font_size: f64, text: &str) -> Result<(), OutputError> {
        if text.is_empty() { return Ok(()); }
        let scale = trm.m11.hypot(trm.m12);
        if scale == 0.0 || !scale.is_finite() { return Ok(()); }
        let direction = (trm.m11 / scale, trm.m12 / scale);
        let along = trm.m31 * direction.0 + trm.m32 * direction.1;
        let across = trm.m32 * direction.0 - trm.m31 * direction.1;
        let em = (font_size * scale).abs();
        if let Some(previous) = &self.previous {
            let threshold = em.min(previous.space);
            let same_direction = (direction.0 - previous.direction.0).hypot(direction.1 - previous.direction.1) < 0.05;
            if !same_direction || (across - previous.across).abs() > threshold * 0.35 || along < previous.along - threshold {
                self.push("\n")?;
            } else if along - previous.along > threshold * 0.15 && !self.text.ends_with(char::is_whitespace) && !text.starts_with(char::is_whitespace) {
                self.push(" ")?;
            }
        }
        self.push(text)?;
        self.previous = Some(Glyph { along: along + width * em, across, direction, space: em });
        Ok(())
    }

    fn begin_word(&mut self) -> Result<(), OutputError> { Ok(()) }
    fn end_word(&mut self) -> Result<(), OutputError> { Ok(()) }
    fn end_line(&mut self) -> Result<(), OutputError> { Ok(()) }
}
