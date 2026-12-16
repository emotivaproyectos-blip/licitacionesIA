use std::{collections::HashMap, error::Error, fmt::Write as _, io::{self, Cursor, Read, Write}, sync::LazyLock};

use indexmap::IndexMap;
use regex::Regex;
use roxmltree::{Document, Node, ParsingOptions};
use serde::{Deserialize, Serialize};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

const DOCUMENT: &str = "word/document.xml";
const TYPES: &str = "[Content_Types].xml";
const WORD: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const ARCHIVE_LIMIT: u64 = 32 * 1024 * 1024;
const LEGAL: &[u8] = include_bytes!("templates/persona_juridica.docx");
const NATURAL: &[u8] = include_bytes!("templates/persona_natural.docx");
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([A-Z0-9_]+)\]").unwrap());
static SLOT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"<w:t>([^<]*__LICITIA_(?:NAME|ID|EMAIL|DEPARTMENT|CITY)__[^<]*)</w:t>").unwrap()
});
static MARKER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"__LICITIA_([A-Z]+)__").unwrap());

#[derive(Deserialize, Serialize)]
pub(super) struct DocxFields {
    pub(super) fields: HashMap<String, String>,
    pub(super) representation: String,
}

pub(super) fn template(legal: bool, values: [(&str, &str); 5]) -> Result<Vec<u8>, Box<dyn Error>> {
    let mut source = ZipArchive::new(Cursor::new(if legal { LEGAL } else { NATURAL }))?;
    let mut target = ZipWriter::new(Cursor::new(Vec::new()));
    for index in 0..source.len() {
        let mut entry = source.by_index(index)?;
        if entry.name() != DOCUMENT {
            target.raw_copy_file(entry)?;
            continue;
        }
        let mut original = String::new();
        entry.read_to_string(&mut original)?;
        let updated = SLOT.replace_all(&original, |slot: &regex::Captures| {
            let contents = MARKER.replace_all(&slot[1], |marker: &regex::Captures| {
                values.iter().find_map(|(key, value)| (*key == &marker[1]).then_some(*value)).unwrap_or("").to_owned()
            });
            word_run_text(&contents)
        });
        target.start_file(DOCUMENT, SimpleFileOptions::default().compression_method(CompressionMethod::Deflated))?;
        target.write_all(updated.as_bytes())?;
    }
    Ok(target.finish()?.into_inner())
}

fn word_run_text(value: &str) -> String {
    let mut result = String::new();
    let mut start = 0;
    for (offset, ch) in value.char_indices().filter(|(_, ch)| matches!(ch, '\t' | '\r' | '\n')) {
        write_text(&mut result, &value[start..offset]);
        result.push_str(if ch == '\t' { "<w:tab/>" } else { "<w:br/>" });
        start = offset + 1;
    }
    write_text(&mut result, &value[start..]);
    result
}

fn write_text(result: &mut String, value: &str) {
    if value.is_empty() { return; }
    if value.trim() == value { result.push_str("<w:t>"); }
    else { result.push_str("<w:t xml:space=\"preserve\">"); }
    for ch in value.chars() {
        match ch {
            '&' => result.push_str("&amp;"),
            '<' => result.push_str("&lt;"),
            '>' => result.push_str("&gt;"),
            '\u{20}'..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..='\u{10ffff}' => result.push(ch),
            _ => result.push('\u{fffd}'),
        }
    }
    result.push_str("</w:t>");
}

pub(super) fn extract(data: &[u8]) -> Result<DocxFields, Box<dyn Error>> {
    let mut archive = ZipArchive::new(Cursor::new(data))?;
    validate_entries(data, archive.central_directory_start() as usize, archive.len())?;
    let mut size = 0_u64;
    for index in 0..archive.len() {
        let file = archive.by_index_raw(index)?;
        size = size.saturating_add(file.size());
        if size > ARCHIVE_LIMIT || file.encrypted() || !matches!(file.compression(), CompressionMethod::Stored | CompressionMethod::Deflated) {
            return Err(invalid_docx().into());
        }
    }
    archive.by_name(TYPES)?;
    let mut bytes = Vec::new();
    archive.by_name(DOCUMENT)?.take(ARCHIVE_LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > ARCHIVE_LIMIT { return Err(invalid_docx().into()); }
    let xml = match bytes.as_slice() {
        [0xff, 0xfe, rest @ ..] | [0xfe, 0xff, rest @ ..] if rest.len() % 2 == 0 => {
            let convert = if bytes[0] == 0xff { u16::from_le_bytes } else { u16::from_be_bytes };
            char::decode_utf16(rest.chunks_exact(2).map(|pair| convert([pair[0], pair[1]]))).collect::<Result<String, _>>()?
        }
        _ => String::from_utf8(bytes)?,
    };
    let document = Document::parse_with_options(&xml, ParsingOptions { nodes_limit: 500_000, ..ParsingOptions::default() })?;
    let body = document.root_element().children().find(|node| node.has_tag_name((WORD, "body"))).ok_or_else(invalid_docx)?;
    let mut fields = IndexMap::new();
    for table in body.children().filter(|node| node.has_tag_name((WORD, "tbl"))) {
        for row in table.children().filter(|node| node.has_tag_name((WORD, "tr"))) {
            let mut cells = row.children().filter(|node| node.has_tag_name((WORD, "tc")));
            if let (Some(key), Some(value)) = (cells.next(), cells.next()) {
                let key = paragraphs(key);
                let field = TAG.captures(&key).map_or(key.trim(), |item| item.get(1).unwrap().as_str());
                fields.insert(field.to_owned(), paragraphs(value).trim().to_owned());
            }
        }
    }
    let text = paragraphs(body);
    if text.contains("[CONFIRMACION_VERACIDAD]") || text.contains("Declaro bajo la gravedad de juramento") {
        fields.insert("CONFIRMACION_VERACIDAD".into(), "SI".into());
    }
    if text.contains("[X]") {
        for code in ["RUT", "CAMARA", "CEDULA", "PARAFISCALES", "EXPERIENCIA", "TECNICO"] {
            let field = format!("SOPORTE_{code}");
            if text.contains(&format!("[{field}]")) { fields.insert(field, "SI".into()); }
        }
    }
    // Existing clients use the hash of the ordered representation as file provenance.
    let pairs = fields.iter().map(|(key, value)| format!("{}: {}", quote(key), quote(value))).collect::<Vec<_>>().join(", ");
    Ok(DocxFields { fields: fields.into_iter().collect(), representation: format!("{{{pairs}}}") })
}

fn validate_entries(data: &[u8], start: usize, expected: usize) -> io::Result<()> {
    if expected > 500 { return Err(invalid_docx()); }
    // ZipArchive indexes by name. Check the original directory for entries hidden by duplicate names.
    let mut directory = data.get(start..).ok_or_else(invalid_docx)?;
    for _ in 0..expected {
        if !directory.starts_with(b"PK\x01\x02") || directory.len() < 46 { return Err(invalid_docx()); }
        let variable_length = directory[28..34].chunks_exact(2)
            .map(|pair| usize::from(u16::from_le_bytes([pair[0], pair[1]]))).sum::<usize>();
        directory = directory.get(46 + variable_length..).ok_or_else(invalid_docx)?;
    }
    if directory.starts_with(b"PK\x01\x02") { return Err(invalid_docx()); }
    Ok(())
}

fn paragraphs(node: Node<'_, '_>) -> String {
    node.children().filter(|node| node.has_tag_name((WORD, "p"))).map(|paragraph| {
        let mut text = String::new();
        for node in paragraph.descendants().filter(|node| node.parent().is_some_and(|parent| parent.has_tag_name((WORD, "r")))) {
            if node.has_tag_name((WORD, "t")) { text.push_str(node.text().unwrap_or_default()); }
            if node.has_tag_name((WORD, "tab")) { text.push('\t'); }
            if node.has_tag_name((WORD, "cr")) || (node.has_tag_name((WORD, "br")) && node.attribute((WORD, "type")).is_none_or(|kind| kind == "textWrapping")) {
                text.push('\n');
            }
        }
        text
    }).collect::<Vec<_>>().join("\n")
}

fn quote(value: &str) -> String {
    let delimiter = if value.contains('\'') && !value.contains('"') { '"' } else { '\'' };
    let mut result = String::from(delimiter);
    for ch in value.chars() {
        match ch {
            '\t' => result.push_str("\\t"),
            '\r' => result.push_str("\\r"),
            '\n' => result.push_str("\\n"),
            ch if ch == delimiter || ch == '\\' => { result.push('\\'); result.push(ch); }
            ch if ch.is_control() || (ch.is_whitespace() && ch != ' ') => {
                let code = u32::from(ch);
                if code <= 0xff { let _ = write!(result, "\\x{code:02x}"); }
                else { let _ = write!(result, "\\u{code:04x}"); }
            }
            _ => result.push(ch),
        }
    }
    result.push(delimiter);
    result
}

fn invalid_docx() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid DOCX or document limit exceeded")
}
