use std::{collections::HashSet, sync::LazyLock};

use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::core::request_body::json_truthy;

#[derive(Default, Serialize)]
pub(super) struct ExtractedRupData {
    company_name: Option<String>,
    nit: Option<String>,
    chamber_of_commerce: Option<String>,
    matricula_rup: Option<String>,
    expedition_date: Option<String>,
    current_assets: f64,
    current_liabilities: f64,
    total_assets: f64,
    total_liabilities: f64,
    patrimony: f64,
    operating_income: f64,
    interest_expense: f64,
    liquidity: f64,
    debt_ratio: f64,
    coverage_ratio: f64,
    roe: Option<f64>,
    roa: Option<f64>,
    smmlv_experience: f64,
    contracts_count: i64,
    unspsc_codes: Vec<String>,
    raw_text_length: usize,
    extracted_with_ai: bool,
    notes: Option<String>,
}

static NIT: LazyLock<[Regex; 2]> = LazyLock::new(|| [
    ignore_case(r"(?:NIT|N\.I\.T\.|Identificaci[oó]n|Tributaria)[:\s]*([0-9]{2,3}[.\s]?[0-9]{3}[.\s]?[0-9]{3}(?:-[0-9kK])?)"),
    ignore_case(r"\b([89]\d{2}[.\s]?\d{3}[.\s]?\d{3}(?:-\d)?)\b"),
]);
static COMPANY: LazyLock<[Regex; 2]> = LazyLock::new(|| [
    ignore_case(r"(?:Nombre o Razón Social|Razón Social|Nombre del Proponente|Proponente|Organización)[:\s]+([^\n\r]{4,75})"),
    ignore_case(r"\b([A-Z0-9\s.,&áéíóúÁÉÍÓÚÑñ]{4,50}\s+(?:S\.A\.S\.|SAS|LTDA|LIMITADA|S\.A\.|S\.C\.S\.|E\.U\.))\b"),
]);
static COMPANY_NIT: LazyLock<Regex> = LazyLock::new(|| ignore_case(r"\bNIT\b.*$"));
static FILENAME_SUFFIX: LazyLock<Regex> = LazyLock::new(|| ignore_case(r"\.pdf\z"));
static FILENAME_PREFIX: LazyLock<Regex> = LazyLock::new(|| ignore_case(r"\A(?:ficha_rup_|certificado_rup_|rup_)"));
static CHAMBER: LazyLock<Regex> = LazyLock::new(|| {
    ignore_case(r"Cámara de Comercio de\s+([A-Za-zÁÉÍÓÚáéíóúñÑ\s]+?)(?:[\n\r,.\-]|\s{2,})")
});
static CONTRACT_VALUES: LazyLock<Regex> = LazyLock::new(|| {
    ignore_case(r"(?:Cuant[ií]a|Valor|SMMLV)[:\s]*([0-9]+(?:[.,][0-9]+)?)\s*SMMLV")
});
static CLASSIFICATION_SECTIONS: LazyLock<Regex> = LazyLock::new(|| {
    ignore_case(r"(?s)(?:CLASIFICACI[ÓO]N|BIENES\s+Y\s+SERVICIOS|C[ÓO]DIGOS\s+UNSPSC|EXPERIENCIA).*?(?:---|\n\n\n|\z)")
});
static CODES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[1-9][0-9]{7}\b").unwrap());

struct NumberPatterns {
    current_assets: Regex,
    current_liabilities: Regex,
    total_assets: Regex,
    total_liabilities: Regex,
    patrimony: Regex,
    operating_income: Regex,
    interest_expense: Regex,
    liquidity: Regex,
    debt: Regex,
    experience: Regex,
}

static NUMBERS: LazyLock<NumberPatterns> = LazyLock::new(|| NumberPatterns {
    current_assets: money(r"Activo\s+Corriente|Activos\s+Corrientes"),
    current_liabilities: money(r"Pasivo\s+Corriente|Pasivos\s+Corrientes"),
    total_assets: money(r"Activo\s+Total|Activos\s+Totales|Total\s+Activo"),
    total_liabilities: money(r"Pasivo\s+Total|Pasivos\s+Totales|Total\s+Pasivo"),
    patrimony: money(r"Patrimonio\s+Total|Total\s+Patrimonio|Patrimonio"),
    operating_income: money(r"Utilidad\s+Operacional|Resultado\s+Operacional"),
    interest_expense: money(r"Gastos\s+de\s+Intereses?|Gastos\s+Financieros"),
    liquidity: ignore_case(r"(?:[IÍ]ndice\s+de\s+Liquidez|Liquidez)[^\d]{0,20}([0-9]+[.,][0-9]+)"),
    debt: ignore_case(r"(?:[IÍ]ndice\s+de\s+Endeudamiento|Endeudamiento|Nivel\s+de\s+Endeudamiento)[^\d]{0,20}([0-9]+[.,]?[0-9]*)"),
    experience: ignore_case(r"(?:Total\s+SMMLV|Experiencia\s+en\s+SMMLV|Cuant[ií]a\s+Total\s+en\s+SMMLV|Total\s+Experiencia\s+Acreditada)[^\d]{0,20}([0-9]+(?:[.,][0-9]+)?)"),
});

impl ExtractedRupData {
    pub(super) fn from_provider(raw: &str, text_length: usize) -> Option<Self> {
        let raw = raw.trim();
        let raw = raw.strip_prefix("```json").unwrap_or(raw);
        let raw = raw.strip_prefix("```").unwrap_or(raw);
        let raw = raw.strip_suffix("```").unwrap_or(raw);
        let data: Map<String, Value> = serde_json::from_str(raw.trim()).ok()?;

        let number = |field| provider_number(data.get(field));
        let current_assets = number("current_assets")?;
        let current_liabilities = number("current_liabilities")?;
        let total_assets = number("total_assets")?;
        let total_liabilities = number("total_liabilities")?;
        let operating_income = number("operating_income")?;
        let interest_expense = number("interest_expense")?;

        let mut liquidity = number("liquidity")?;
        if liquidity == 0.0 {
            liquidity = ratio(current_assets, current_liabilities, 1.0, 2);
        }
        let mut debt_ratio = number("debt_ratio")?;
        if debt_ratio == 0.0 {
            debt_ratio = ratio(total_liabilities, total_assets, 100.0, 1);
        } else if debt_ratio > 0.0 && debt_ratio <= 1.0 {
            debt_ratio = round_to(debt_ratio * 100.0, 1);
        }
        let mut coverage_ratio = number("coverage_ratio")?;
        if coverage_ratio == 0.0 {
            coverage_ratio = ratio(operating_income, interest_expense, 1.0, 2);
        }

        Some(Self {
            company_name: optional_string(data.get("company_name"))?,
            nit: optional_string(data.get("nit"))?,
            chamber_of_commerce: Some(optional_string(data.get("chamber_of_commerce").filter(|value| json_truthy(value)))?
                .unwrap_or_else(|| "Cámara de Comercio".into())),
            matricula_rup: optional_string(data.get("matricula_rup"))?,
            expedition_date: optional_string(data.get("expedition_date"))?,
            current_assets, current_liabilities, total_assets, total_liabilities,
            patrimony: number("patrimony")?, operating_income, interest_expense, liquidity, debt_ratio, coverage_ratio,
            smmlv_experience: number("smmlv_experience")?,
            contracts_count: provider_count(data.get("contracts_count"))?,
            unspsc_codes: provider_codes(data.get("unspsc_codes"))?,
            raw_text_length: text_length,
            extracted_with_ai: true,
            notes: optional_string(data.get("notes"))?,
            ..Self::default()
        })
    }

    pub(super) fn from_text(text: &str, filename: Option<&str>, text_length: usize) -> Self {
        let nit = NIT.iter().find_map(|pattern| captured(pattern, text))
            .map(|nit| nit.replace(' ', "").trim().to_owned());
        let company_name = COMPANY.iter().find_map(|pattern| {
            let name = captured(pattern, text)?.split('\n').next()?;
            let name = COMPANY_NIT.replace(name, "");
            let name = name.trim();
            (name.chars().count() > 3 && !name.to_lowercase().contains("cámara de comercio")).then(|| name.to_owned())
        }).or_else(|| {
            let filename = FILENAME_SUFFIX.replace(filename?, "");
            let filename = FILENAME_PREFIX.replace(&filename, "");
            (filename.chars().count() >= 3).then(|| filename.replace('_', " ").to_uppercase().replace("SAS", "S.A.S.").replace("LTDA", "LTDA."))
        });
        let chamber_of_commerce = Some(match captured(&CHAMBER, text) {
            Some(place) => format!("Cámara de Comercio de {}", place.trim()),
            None => "Cámara de Comercio".into(),
        });

        let number = |pattern: &Regex| captured(pattern, text).map_or(0.0, colombian_number);
        let current_assets = number(&NUMBERS.current_assets);
        let current_liabilities = number(&NUMBERS.current_liabilities);
        let total_assets = number(&NUMBERS.total_assets);
        let total_liabilities = number(&NUMBERS.total_liabilities);
        let operating_income = number(&NUMBERS.operating_income);
        let interest_expense = number(&NUMBERS.interest_expense);
        let explicit_liquidity = number(&NUMBERS.liquidity);
        let explicit_debt = number(&NUMBERS.debt);
        let mut smmlv_experience = number(&NUMBERS.experience);
        if smmlv_experience == 0.0 {
            smmlv_experience = round_to(CONTRACT_VALUES.captures_iter(text).filter_map(|value| value[1].replace(',', ".").parse::<f64>().ok()).sum(), 1);
        }

        let sections = CLASSIFICATION_SECTIONS.find_iter(text).map(|x| x.as_str()).collect::<Vec<_>>();
        let mut seen = HashSet::new();
        let search = if sections.is_empty() { vec![text] } else { sections };
        let unspsc_codes = search.into_iter().flat_map(|section| CODES.find_iter(section)).map(|code| code.as_str())
            .filter(|code| valid_segment(code) && !code.starts_with("199") && !code.starts_with("202") && seen.insert(*code))
            .map(str::to_owned).collect();

        Self {
            company_name, nit, chamber_of_commerce, current_assets, current_liabilities, total_assets, total_liabilities,
            patrimony: number(&NUMBERS.patrimony), operating_income, interest_expense,
            liquidity: if explicit_liquidity > 0.0 { explicit_liquidity } else { ratio(current_assets, current_liabilities, 1.0, 2) },
            debt_ratio: if explicit_debt > 0.0 { explicit_debt } else { ratio(total_liabilities, total_assets, 100.0, 1) },
            coverage_ratio: ratio(operating_income, interest_expense, 1.0, 2), smmlv_experience, unspsc_codes,
            raw_text_length: text_length,
            ..Self::default()
        }
    }
}

fn ignore_case(pattern: &str) -> Regex {
    regex::RegexBuilder::new(pattern).case_insensitive(true).build().expect("valid RUP expression")
}

fn money(labels: &str) -> Regex {
    ignore_case(&format!(r"(?:{labels})[^\d$]{{0,30}}\$?\s*([0-9]{{1,3}}(?:[.,][0-9]{{3}})+(?:[.,][0-9]{{1,2}})?|[0-9]+)"))
}

fn captured<'a>(pattern: &Regex, text: &'a str) -> Option<&'a str> {
    pattern.captures(text)?.get(1).map(|value| value.as_str())
}

fn colombian_number(raw: &str) -> f64 {
    // The local parser treats a single dot as a decimal separator.
    let normalized = if raw.contains(',') {
        raw.replace('.', "").replace(',', ".")
    } else if raw.matches('.').count() > 1 {
        raw.replace('.', "")
    } else {
        return raw.parse().unwrap_or(0.0);
    };
    normalized.parse().unwrap_or(0.0)
}

fn round_to(value: f64, precision: usize) -> f64 {
    format!("{value:.precision$}").parse().unwrap_or(value)
}

fn ratio(numerator: f64, denominator: f64, scale: f64, precision: usize) -> f64 {
    if denominator > 0.0 { round_to(numerator / denominator * scale, precision) } else { 0.0 }
}

fn optional_string(value: Option<&Value>) -> Option<Option<String>> {
    match value {
        None | Some(Value::Null) => Some(None),
        Some(value) => value.as_str().map(|text| Some(text.to_owned())),
    }
}

fn provider_number(value: Option<&Value>) -> Option<f64> {
    match value.filter(|value| json_truthy(value)) {
        None => Some(0.0),
        Some(Value::Bool(true)) => Some(1.0),
        Some(Value::String(text)) => decimal_text(text)?.parse().ok(),
        Some(value) => value.as_f64(),
    }
}

fn provider_count(value: Option<&Value>) -> Option<i64> {
    match value.filter(|value| json_truthy(value)) {
        None => Some(0),
        Some(Value::Bool(true)) => Some(1),
        Some(Value::String(text)) => decimal_text(text)?.parse().ok(),
        Some(Value::Number(number)) => number.as_i64().or_else(|| {
            let truncated = number.as_f64()?.trunc();
            (truncated >= i64::MIN as f64 && truncated < -(i64::MIN as f64)).then_some(truncated as i64)
        }),
        Some(_) => None,
    }
}

fn decimal_text(text: &str) -> Option<String> {
    let text = text.trim();
    let bytes = text.as_bytes();
    if bytes.iter().enumerate().any(|(index, byte)| {
        *byte == b'_' && (index == 0 || !bytes[index - 1].is_ascii_digit() || !bytes.get(index + 1).is_some_and(u8::is_ascii_digit))
    }) {
        return None;
    }
    Some(text.replace('_', ""))
}

fn provider_codes(value: Option<&Value>) -> Option<Vec<String>> {
    let digits = |value: &str| value.chars().filter(char::is_ascii_digit).collect::<String>();
    let candidates: Vec<_> = match value.filter(|value| json_truthy(value)) {
        None | Some(Value::String(_)) => Vec::new(),
        Some(Value::Object(object)) => object.keys().map(|code| digits(code)).collect(),
        Some(Value::Array(items)) => items.iter().map(|item| {
            item.as_str().map_or_else(|| digits(&item.to_string()), digits)
        }).collect(),
        Some(_) => return None,
    };
    let mut seen = HashSet::new();
    Some(candidates.into_iter().filter(|code| valid_segment(code) && seen.insert(code.clone())).collect())
}

fn valid_segment(code: &str) -> bool {
    code.len() == 8 && (b"10".as_slice()..=b"95".as_slice()).contains(&&code.as_bytes()[..2])
}
