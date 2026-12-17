use std::sync::LazyLock;

use jiff::{Timestamp, civil::{Date, DateTime}, tz::TimeZone};
use regex::Regex;
use serde_json::{Map, Value};

use crate::core::{analysis::grouped_integer, request_body::json_truthy};

use crate::modules::secop::invitations::normalize;

pub(super) const INSTRUCTION: &str = concat!(
    "Eres un Abogado Senior y Consultor Experto en Contratación Pública en Colombia, ",
    "especializado en el Estatuto General de Contratación (Ley 80 de 1993, Ley 1150 de 2007, ",
    "Ley 1882 de 2018, Ley 2195 de 2022, Decreto 1082 de 2015), manuales y circulares de ",
    "Colombia Compra Eficiente (CCE), y los portales SECOP I y SECOP II.\n\n",
    "Tu objetivo es brindar respuestas precisas, estratégicas y fundamentadas para empresas ",
    "que evalúan o preparan ofertas para licitaciones públicas en Colombia.\n\n",
    "FORMATO OBLIGATORIO DE RESPUESTA:\n",
    "Debes estructurar tu respuesta de forma clara y limpia con las siguientes secciones en Markdown:\n",
    "### 📌 1. Respuesta Directa\n",
    "(Responde de forma clara y concisa a la pregunta principal del usuario)\n\n",
    "### ⚖️ 2. Fundamento Jurídico & Pliego\n",
    "(Cita las normas aplicables: ej. Artículos de la Ley 80, Ley 1150, Decreto 1082/2015 o directrices de Colombia Compra Eficiente, y cómo se aplican al pliego)\n\n",
    "### 📊 3. Análisis frente a la Empresa ({comp_name})\n",
    "(Compara la situación específica de la empresa con los requisitos del proceso actual)\n\n",
    "### 💡 4. Recomendación Táctica de Postulación\n",
    "(Proporciona pasos accionables, consejos para observaciones al pliego, subsanación, o conformación de consorcios/uniones temporales)\n\n",
    "Mantén un tono profesional, riguroso, asertivo y pedagógico. ",
    "Responde primero a lo que el usuario preguntó. Los indicadores de la ficha son orientativos. ",
    "Sin texto del pliego, no atribuyas al proceso requisitos habilitantes, porcentajes ni códigos como exigencias verificadas."
);

static CLOSING_QUESTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
    r"(?:^cierre$|\b(?:fecha(?: y hora)?|hora|plazo) (?:limite|de (?:cierre|recepcion|presentacion)|para (?:ofertar|presentar|radicar))\b",
    r"|\b(?:cuando (?:se )?(?:cierra|vence|termina)|hasta cuando)\b)",
)).unwrap());
static BUDGET_QUESTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    concat!(
        r"(?:^presupuesto$|\b(?:presupuesto (?:oficial|estimado|registrado|del proceso|ves|tiene)",
        r"|(?:el|que|dime el|su) presupuesto|valor (?:oficial|estimado|del (?:proceso|contrato))|cuanto vale)\b)",
    ),
).unwrap());
static LEGAL_QUESTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"\b(?:prorrog\w*|ampli\w*|modific\w*|adend\w*|super\w*|exced\w*|garanti\w*|poliz\w*|porcentaj\w*|calcul\w*)\b",
).unwrap());

pub(super) fn answer_from_tender(query: &str, tender: Option<&Map<String, Value>>) -> Option<String> {
    let (mut closing, mut budget) = (false, false);
    for part in query.split(['?', '!', '.', '\n']) {
        let part = normalize(part);
        if !LEGAL_QUESTION.is_match(&part) {
            let asks_closing = CLOSING_QUESTION.is_match(&part);
            closing |= asks_closing;
            budget |= BUDGET_QUESTION.is_match(&part) || asks_closing && part.contains(" y presupuesto");
        }
    }
    if !closing && !budget {
        return None;
    }

    let field = |key| tender.and_then(|data| data.get(key));
    let flag = |key| field(key).and_then(Value::as_bool).unwrap_or(false);
    let mut answer = String::from("**Datos de la ficha de la licitación**");
    if closing {
        let date = field("closing_date").and_then(Value::as_str)
            .and_then(|raw| closing_display(raw, flag("is_time_unspecified")));
        answer.push_str(&format!("\n- Fecha de cierre: {}", date.as_deref().unwrap_or("No consta en la ficha.")));
    }
    if budget {
        let amount = field("budget_cop").and_then(Value::as_f64).and_then(budget_display);
        answer.push_str(&format!("\n- Presupuesto: {}", amount.as_deref().unwrap_or("No consta en la ficha.")));
    }

    let query = normalize(query);
    if query.contains("pliego") && (query.contains("requisito") || query.contains("experiencia")) {
        answer.push_str("\n\nPara confirmar los requisitos habilitantes, revisa el pliego vigente y sus adendas en SECOP.");
    } else if flag("requires_secop_verification") {
        answer.push_str("\n\nLa ficha requiere verificación en SECOP. Confirma estos datos en el proceso oficial.");
    }
    Some(answer)
}

fn closing_display(raw: &str, time_unspecified: bool) -> Option<String> {
    let raw = raw.trim();
    if raw.len() == 10 {
        return Some(raw.parse::<Date>().ok()?.strftime("%d/%m/%Y").to_string());
    }
    let date_time = if let Ok(timestamp) = raw.parse::<Timestamp>() {
        timestamp.to_zoned_datetime(TimeZone::get("America/Bogota").ok()?).datetime()
    } else {
        raw.parse::<DateTime>().ok()?
    };
    let date = date_time.strftime("%d/%m/%Y");
    if time_unspecified {
        Some(format!("{date} (hora por confirmar en SECOP)"))
    } else {
        Some(format!("{date} a las {} (hora de Colombia)", date_time.strftime("%H:%M")))
    }
}

fn budget_display(amount: f64) -> Option<String> {
    if !amount.is_finite() || amount <= 0.0 {
        return None;
    }
    let precise = format!("{amount:.2}");
    let (whole, cents) = precise.split_once('.')?;
    let pesos = grouped_integer(whole.parse().ok()?).replace(',', ".");
    let total = if cents == "00" { pesos } else { format!("{pesos},{cents}") };
    Some(format!("{}{} COP", '$', total))
}

pub(super) struct TenderContext {
    process: String,
    entity: String,
    title: String,
    platform: String,
    budget_cop: String,
    budget_smmlv: String,
    closing: String,
    min_liquidity: f64,
    max_debt_pct: f64,
    min_experience: String,
    required_codes: String,
    company: String,
    nit: String,
    liquidity: f64,
    debt_pct: f64,
    experience: String,
    company_codes: String,
}

impl TenderContext {
    pub(super) fn new(tender: Option<&Map<String, Value>>, company: Option<&Map<String, Value>>) -> Option<Self> {
        let tender_field = |key| tender.and_then(|data| data.get(key));
        let company_field = |key| company.and_then(|data| data.get(key));
        Some(Self {
            process: display(first_truthy([tender_field("process_number"), tender_field("secop_id")]), "Proceso SECOP"),
            entity: display(first_truthy([tender_field("entity_name")]), "Entidad Pública"),
            title: display(first_truthy([tender_field("title")]), "Objeto Contractual"),
            platform: display(first_truthy([tender_field("source_platform")]), "SECOP II"),
            budget_cop: grouped_integer(number(tender_field("budget_cop"), 0.0)?),
            budget_smmlv: display(tender_field("budget_smmlv"), "0"),
            closing: display(first_truthy([tender_field("closing_date")]), "Fecha de cierre establecida en cronograma"),
            min_liquidity: number(tender_field("min_liquidity_required"), 1.5)?,
            max_debt_pct: number(tender_field("max_debt_allowed"), 0.5)? * 100.0,
            min_experience: display(tender_field("min_smmlv_required"), "100.0"),
            required_codes: codes(first_truthy([tender_field("required_unspsc"), tender_field("unspsc_codes")]), "80101500")?,
            company: display(first_truthy([company_field("name")]), "Tu Empresa"),
            nit: display(first_truthy([company_field("nit")]), "No especificado"),
            liquidity: ratio(company_field("current_assets"), company_field("current_liabilities"))?,
            debt_pct: ratio(company_field("total_liabilities"), company_field("total_assets"))? * 100.0,
            experience: display(company_field("smmlv_experience"), "0"),
            company_codes: codes(first_truthy([company_field("unspsc_codes")]), "")?,
        })
    }

    pub(super) fn prompt(&self, query: &str) -> String {
        format!(
            concat!(
                "DATOS DEL PROCESO DE CONTRATACIÓN:\n",
                "- Proceso: {}\n- Entidad: {}\n- Objeto: {}\n- Plataforma: {}\n",
                "- Presupuesto: ${} COP ({} SMMLV)\n- Cierre de Ofertas: {}\n",
                "- Requisito Liquidez Mínima: >= {:.2}\n- Requisito Endeudamiento Máximo: <= {:.0}%\n",
                "- Experiencia Mínima Exigida: {} SMMLV\n- Códigos UNSPSC Exigidos: {}\n\n",
                "DATOS DE LA EMPRESA CONSULTANTE:\n- Razón Social: {} (NIT: {})\n",
                "- Liquidez Actual: {:.2}\n- Endeudamiento Actual: {:.1}%\n",
                "- Experiencia RUP Acumulada: {} SMMLV\n- Códigos UNSPSC en RUP: {}\n\n",
                "CONSULTA DEL USUARIO SOBRE EL PLIEGO / NORMATIVA:\n\"{}\"\n\n",
                "Por favor responde estructuradamente según las 4 secciones requeridas."
            ),
            self.process, self.entity, self.title, self.platform, self.budget_cop, self.budget_smmlv, self.closing,
            self.min_liquidity, self.max_debt_pct, self.min_experience, self.required_codes,
            self.company, self.nit, self.liquidity, self.debt_pct, self.experience, self.company_codes, query,
        )
    }

    pub(super) fn fallback(&self, query: &str) -> String {
        format!(
            concat!(
                "### 📌 1. Respuesta Directa\n",
                "Para el proceso **{}** ({}), la solicitud sobre *'{}'* se rige por las directrices de la entidad y el régimen de contratación aplicable ({}).\n\n",
                "### ⚖️ 2. Fundamento Jurídico & Pliego\n",
                "* **Ley 80 de 1993 (Art. 7):** Habilita la participación conjunta mediante Consorcios o Uniones Temporales, permitiendo la complementariedad de capacidades.\n",
                "* **Ley 1150 de 2007 (Art. 5):** Establece la subsanabilidad de requisitos habilitantes que no otorguen puntaje hasta antes de la adjudicación.\n",
                "* **Decreto 1082 de 2015:** Regula la acreditación de capacidad jurídica, financiera y experiencia mediante el Registro Único de Proponentes (RUP).\n\n",
                "### 📊 3. Análisis frente a la Empresa ({})\n",
                "* **Capacidad Financiera:** Tu liquidez ({:.2}) vs exigida ({:.2}) | Endeudamiento ({:.1}%) vs tope ({:.0}%).\n",
                "* **Experiencia Acreditada:** Tienes {} SMMLV frente a {} SMMLV exigidos.\n\n",
                "### 💡 4. Recomendación Táctica de Postulación\n",
                "1. Radica tus observaciones formales en {} dentro del plazo de observaciones al pliego definitivo.\n",
                "2. Si presentas algún faltante en experiencia o ratios, estructura una Unión Temporal con un socio que cubra el margen requerido antes de la fecha límite ({})."
            ),
            self.process, self.entity, query, self.platform, self.company, self.liquidity, self.min_liquidity,
            self.debt_pct, self.max_debt_pct, self.experience, self.min_experience, self.platform, self.closing,
        )
    }
}

fn first_truthy<'a, const N: usize>(values: [Option<&'a Value>; N]) -> Option<&'a Value> {
    values.into_iter().flatten().find(|value| json_truthy(value))
}

fn display(value: Option<&Value>, default: &str) -> String {
    match value {
        None => default.to_owned(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) => "None".into(),
        Some(Value::Bool(true)) => "True".into(),
        Some(Value::Bool(false)) => "False".into(),
        Some(value) => value.to_string(),
    }
}

fn number(value: Option<&Value>, default: f64) -> Option<f64> {
    match value {
        None => Some(default),
        Some(Value::Bool(value)) => Some(if *value { 1.0 } else { 0.0 }),
        Some(value) => value.as_f64(),
    }
}

fn ratio(numerator: Option<&Value>, denominator: Option<&Value>) -> Option<f64> {
    let denominator = number(denominator, 0.0)?;
    if denominator > 0.0 { Some(number(numerator, 0.0)? / denominator) } else { Some(0.0) }
}

fn codes(value: Option<&Value>, default: &str) -> Option<String> {
    match value {
        None => Some(default.to_owned()),
        Some(Value::Array(values)) => Some(values.iter().map(|value| display(Some(value), "")).collect::<Vec<_>>().join(", ")),
        Some(Value::String(text)) => Some(text.chars().map(|char| char.to_string()).collect::<Vec<_>>().join(", ")),
        Some(Value::Object(object)) => Some(object.keys().cloned().collect::<Vec<_>>().join(", ")),
        _ => None,
    }
}
