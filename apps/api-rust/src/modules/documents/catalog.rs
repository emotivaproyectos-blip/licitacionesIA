use std::sync::LazyLock;

use icu_normalizer::DecomposingNormalizer;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::core::{analysis::grouped_integer, request_body::json_truthy};

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("audit_catalog.json")).expect("valid document audit catalog")
});
static TERMS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z0-9]+").unwrap());
static DIRECT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bcontratacion directa\b").unwrap());
static MINIMUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bminima cuantia\b").unwrap());
static RUP_CERTIFICATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
    r"\brup cert(?:ificado)?\b",
    r"|^(?:(?:anexo|formato)?\s*\d+\s+)?(?:certificad[oa]|certificacion|copia)\b.*\b(?:rup|registro unico de proponentes)\b",
    r"|^(?:\d+\s+)?(?:rup|registro unico de proponentes)(?:\s|$)",
)).unwrap());

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Source {
    AgentGenerated,
    UserAttached,
    PliegoReference,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Document {
    id: String,
    title: String,
    category: String,
    mandatory: bool,
    pub source: Source,
    // Catalog references omit this field. Live references serialize it as null.
    #[serde(skip_serializing_if = "Option::is_none")]
    template_type: Option<Value>,
    filename: String,
    legal_basis: String,
    description: String,
}

#[derive(Deserialize)]
struct Catalog {
    known_process: Vec<Document>,
    minimum: Vec<Document>,
    standard: Vec<Document>,
    works: Document,
    consulting: Document,
    signed_formats: Document,
}

#[derive(PartialEq, Eq)]
pub(super) enum RupExemption {
    Direct,
    Minimum,
}

pub(super) fn rup_exemption(tender: &Map<String, Value>) -> Option<RupExemption> {
    let official = normalized_field(tender.get("modalidad_de_contratacion"));
    let modality = if official.is_empty() { normalized_field(tender.get("contract_type")) } else { official.clone() };
    if DIRECT.is_match(&modality) {
        Some(RupExemption::Direct)
    } else if MINIMUM.is_match(&modality) || official.is_empty() && tender.get("is_minima_cuantia").is_some_and(json_truthy) {
        Some(RupExemption::Minimum)
    } else {
        None
    }
}

fn normalized_field(value: Option<&Value>) -> String {
    match value.filter(|value| json_truthy(value)) {
        None => String::new(),
        Some(Value::String(text)) => normalize(text),
        Some(value) => normalize(&value.to_string()),
    }
}

fn normalize(text: &str) -> String {
    let lowercase = text.to_lowercase();
    let decomposed = DecomposingNormalizer::new_nfd().normalize(&lowercase);
    let stripped: String = decomposed.chars().filter(|ch| !('\u{0300}'..='\u{036f}').contains(ch)).collect();
    TERMS.replace_all(&stripped, " ").trim().to_owned()
}

pub(super) fn documents(
    process: &str,
    notice: &str,
    files: Vec<String>,
    exemption: Option<RupExemption>,
    title: &str,
    contract_type: &str,
    budget: f64,
) -> Vec<Document> {
    let mut documents = if notice == "CO1.NTC.10667693" {
        CATALOG.known_process.clone()
    } else if files.len() >= 3 {
        let has_formats = files.iter().any(|name| name.to_lowercase().contains("formato"));
        let mut documents: Vec<_> = files.into_iter().map(Document::from_filename).collect();
        if has_formats {
            documents.insert(1, CATALOG.signed_formats.clone());
        }
        documents
    } else {
        let mut documents = if exemption == Some(RupExemption::Minimum) {
            CATALOG.minimum.clone()
        } else {
            let mut documents = CATALOG.standard.clone();
            if contract_type.contains("obra") || contains_any(title, &["obra", "construc", "mantenimiento"]) {
                documents.push(CATALOG.works.clone());
            } else if title.contains("consultor") || contains_any(contract_type, &["consultor", "interventor"]) {
                documents.push(CATALOG.consulting.clone());
            }
            documents
        };
        let guarantee = grouped_integer(budget * 0.10);
        for document in &mut documents {
            document.filename = document.filename.replace("{process_number}", process);
            document.title = document.title.replace("{guarantee_cop}", &guarantee);
        }
        documents
    };

    if exemption.is_some() {
        documents.retain(|document| {
            matches!(document.source, Source::PliegoReference) || ![&document.id, &document.title, &document.filename]
                .into_iter().any(|value| RUP_CERTIFICATE.is_match(&normalize(value)))
        });
        for document in &mut documents {
            if document.template_type.as_ref().and_then(Value::as_str) == Some("matrix") && document.title.contains("RUP") {
                document.title = "Matriz de capacidad financiera y técnica".into();
                document.filename = document.filename.replace("_RUP_", "_");
                document.legal_basis = "Documentos de la convocatoria".into();
                document.description = "Revisa la capacidad y los soportes que solicita la entidad.".into();
            }
        }
    }
    documents
}

impl Document {
    fn from_filename(filename: String) -> Self {
        let lowercase = filename.to_lowercase();
        let (category, template, legal_basis, description) = match lowercase.as_str() {
            lower if contains_any(lower, &["formato", "carta", "propuesta"]) => {
                let (category, template) = if lower.contains("econom") { ("economico", "economy") } else { ("juridico", "letter") };
                (category, Some(template), "Anexo de Formatos Oficiales de la Convocatoria",
                    "Formularios y formatos oficiales suministrados por la entidad para la presentación de la propuesta.".into())
            }
            lower if lower.contains("riesgo") => (
                "tecnico", Some("risk_matrix"), "Ley 1150 de 2007 (Art. 4) / Manual de Riesgos CCE",
                "Matriz oficial de tipificación, estimación y asignación de riesgos previsibles del proceso.".into(),
            ),
            lower if contains_any(lower, &["emprendimiento", "decreto 287", "mipyme"]) => (
                "juridico", Some("mipyme"), "Decreto 287 de 2026 / Criterios de Caracterización de Emprendimiento",
                "Oficio y caracterización de emprendimiento e inclusión conforme al Decreto 287 de 2026.".into(),
            ),
            lower if contains_any(lower, &["cdp", "paa"]) => (
                "financiero", None, "Pliego de Condiciones Oficial", "Certificado de disponibilidad presupuestal / Plan Anual de Adquisiciones de la entidad.".into(),
            ),
            lower if contains_any(lower, &["estudio", "sector", "mercado"]) => (
                "economico", None, "Pliego de Condiciones Oficial", "Estudio de mercado, análisis de precios y análisis del sector económico.".into(),
            ),
            lower if contains_any(lower, &["invitacion", "pliego"]) => (
                "juridico", None, "Pliego de Condiciones Oficial", "Pliego de condiciones definitivo / Invitación pública que rige la contratación.".into(),
            ),
            lower if contains_any(lower, &["necesidad", "grafico", "tecnic"]) => (
                "tecnico", None, "Pliego de Condiciones Oficial", "Memoria de necesidad, justificación y anexos técnicos del proyecto.".into(),
            ),
            _ => ("juridico", None, "Pliego de Condiciones Oficial", format!("Documento oficial del pliego de condiciones de SECOP: {filename}")),
        };
        let mut id = String::from("doc_");
        id.extend(filename.chars().map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') { ch.to_ascii_lowercase() } else { '_' }
        }));
        let source = if template.is_some() { Source::AgentGenerated } else { Source::PliegoReference };
        Self {
            id, title: filename.clone(), category: category.into(), mandatory: template.is_some(), source,
            template_type: Some(template.map_or(Value::Null, Value::from)), filename, legal_basis: legal_basis.into(), description,
        }
    }
}

fn contains_any(value: &str, terms: &[&str]) -> bool {
    terms.iter().any(|term| value.contains(term))
}
