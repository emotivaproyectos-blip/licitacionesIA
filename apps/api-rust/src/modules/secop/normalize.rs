use std::collections::HashSet;

use jiff::civil::{Date, DateTime};
use serde_json::{Map, Value};
use url::Url;

use super::{SecopTender, Tender};

pub type Row = Map<String, Value>;

const SMMLV_2026: f64 = 1_400_000.0;

pub(super) fn is_minima_modality(value: &str) -> bool {
    let lower = value.to_lowercase();
    lower.contains("mínima") || lower.contains("minima")
}

pub fn secop_i(rows: &[Row], now: DateTime) -> Vec<SecopTender> {
    let mut seen = HashSet::new();
    rows.iter()
        .enumerate()
        .filter_map(|(index, row)| {
            let constancia = scalar(row, &["numero_de_constancia"]).unwrap_or_default();
            let constancia = constancia.trim();
            let process_number = scalar(row, &["numero_de_proceso", "numero_del_proceso"])
                .unwrap_or_else(|| if constancia.is_empty() { format!("SECOP1-{index}") } else { constancia.into() })
                .trim().to_owned();
            let id_suffix = if constancia.is_empty() {
                process_number.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect()
            } else {
                constancia.to_owned()
            };
            let secop_id = format!("SECOP1.{id_suffix}");
            let deduplication_key = if constancia.is_empty() {
                format!("{process_number}__{secop_id}")
            } else {
                constancia.to_owned()
            };
            if !seen.insert(deduplication_key) {
                return None;
            }

            let price = scalar(row, &["cuantia_proceso", "valor_total_adjudicacion", "cuantia"])
                .unwrap_or_default();
            let numeric_price: String = price.chars().filter(|c| c.is_ascii_digit() || *c == '.').collect();
            let budget_cop = positive_price(&numeric_price, 140_000_000.0);
            let title = text(row, &["detalle_del_objeto_a_contratar", "objeto_a_contratar"])
                .map_or_else(|| format!("Proceso SECOP I {process_number}"), |value| value.trim().to_owned());
            let unspsc = unspsc_digits(&scalar(row, &["id_clase", "id_familia", "codigo_principal_de_categoria"])
                .unwrap_or_default());
            let process_url = secop_i_url(row.get("ruta_proceso_en_secop_i"), &secop_id);
            let modality = text(row, &["modalidad_de_contratacion"]);
            let official_close = text(row, &["fecha_de_cierre", "fecha_limite_de_presentacion"]);
            if official_close.is_some_and(|value| value.parse::<DateTime>().is_ok_and(|date| date <= now)) {
                return None;
            }

            Some(SecopTender {
                id: Some(secop_id.clone()),
                entity_nit: row.get("nit_de_la_entidad").and_then(Value::as_str).map(str::to_owned),
                estado_resumen: None,
                verification_notes: official_close.is_none().then(|| "Fecha de cierre pendiente de verificar en SECOP I.".into()),
                tender: Tender {
                    secop_id,
                    process_number,
                    entity_name: text(row, &["nombre_entidad", "nombre_de_la_entidad"])
                        .unwrap_or("Entidad Pública").trim().into(),
                    description: Some(title.clone()),
                    title,
                    contract_type: Some(modality.unwrap_or("Contratación SECOP I").into()),
                    budget_cop,
                    budget_smmlv: smmlv(budget_cop),
                    department: location(row, "departamento_entidad"),
                    city: location(row, "municipio_entidad"),
                    publication_date: text(row, &["fecha_de_cargue_en_el_secop"])
                        .map_or_else(|| now.to_string(), str::to_owned),
                    closing_date: official_close
                        .map_or_else(|| format!("{}T23:59:59.000", now.date()), str::to_owned),
                    status: text(row, &["estado_del_proceso"]).unwrap_or("Convocado").into(),
                    unspsc_codes: vec![if unspsc.is_empty() { "80101500".into() } else { unspsc }],
                    process_url: Some(process_url),
                    source_platform: "SECOP_I".into(),
                    modalidad_de_contratacion: modality.map(str::to_owned),
                    is_minima_cuantia: modality.is_some_and(is_minima_modality),
                    is_time_unspecified: false,
                    requires_secop_verification: official_close.is_none(),
                },
            })
        })
        .collect()
}

pub fn secop_ii(rows: &[Row], now: DateTime) -> Vec<SecopTender> {
    rows.iter().filter_map(|row| {
        let closing_date = text(row, &["fecha_de_recepcion_de", "fecha_de_apertura_de_respuesta"])?;
        // SODA uses local floating dates for this dataset, as does the Python client.
        let local_close = closing_date.parse::<DateTime>().ok()
            .or_else(|| closing_date.parse::<Date>().ok().map(|date| date.at(0, 0, 0, 0)))?;
        if local_close < now {
            return None;
        }
        let publication_date = text(row, &["fecha_de_publicacion_del", "fecha_de_ultima_publicaci"])?;
        let secop_id = text(row, &["id_del_proceso", "referencia_del_proceso"]).unwrap_or("CO1.REQ.SODA");
        let process_number = text(row, &["referencia_del_proceso"]).unwrap_or(secop_id);
        let price = scalar(row, &["precio_base", "cuantia_entera", "valor_total_adjudicacion"]).unwrap_or_default();
        let budget_cop = positive_price(&price, 25_000_000.0);
        let description = text(row, &["descripci_n_del_procedimiento", "descripcion_del_procedimiento"]);
        let title = text(row, &["nombre_del_procedimiento"]).or(description)
            .map_or_else(|| format!("Contratación pública {process_number}"), str::to_owned);
        let description = description.unwrap_or(&title).to_owned();
        let category = scalar(row, &["codigo_principal_de_categoria"]).unwrap_or_default();
        let unspsc = secop_ii_unspsc(&category, &title, &description);
        let status = text(row, &["fase", "estado_del_procedimiento"]).unwrap_or("Presentación de ofertas");
        let modality = text(row, &["modalidad_de_contratacion"]).unwrap_or("Mínima cuantía");
        let lower_modality = modality.to_lowercase();
        let is_time_unspecified = closing_date.contains("00:00:00");
        let estado_resumen = text(row, &["estado_resumen"]).unwrap_or(status);
        let is_state_undefined = estado_resumen == "No Definido";
        let notes = [
            is_time_unspecified.then_some("Hora de cierre pendiente de verificar en SECOP."),
            is_state_undefined.then_some("Estado resumen pendiente de consolidación oficial."),
        ].into_iter().flatten().collect::<Vec<_>>();

        Some(SecopTender {
            id: Some(secop_id.into()),
            entity_nit: text(row, &["nit_entidad", "nit_de_la_entidad"]).map(str::to_owned),
            estado_resumen: Some(estado_resumen.into()),
            verification_notes: (!notes.is_empty()).then(|| notes.join(" ")),
            tender: Tender {
                secop_id: secop_id.into(),
                process_number: process_number.into(),
                entity_name: text(row, &["nombre_de_la_entidad", "entidad", "nombre_entidad"])
                    .unwrap_or("Entidad Pública de Colombia").into(),
                title,
                description: Some(description),
                contract_type: Some(modality.into()),
                budget_cop,
                budget_smmlv: smmlv(budget_cop),
                department: location(row, "departamento_entidad"),
                city: location(row, "ciudad_entidad"),
                publication_date: publication_date.into(),
                closing_date: closing_date.into(),
                status: status.into(),
                unspsc_codes: vec![unspsc],
                process_url: Some(secop_ii_url(row.get("urlproceso"), secop_id)),
                source_platform: "SECOP_II".into(),
                modalidad_de_contratacion: Some(modality.into()),
                is_minima_cuantia: lower_modality.contains("mínima") || lower_modality.contains("minima"),
                is_time_unspecified,
                requires_secop_verification: is_time_unspecified || is_state_undefined,
            },
        })
    }).collect()
}

fn text<'a>(row: &'a Row, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| row.get(*key)?.as_str().filter(|value| !value.is_empty()))
}

fn scalar(row: &Row, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| match row.get(*key)? {
        Value::String(value) if !value.is_empty() => Some(value.clone()),
        Value::Number(value) if value.as_f64() != Some(0.0) => Some(value.to_string()),
        _ => None,
    })
}

fn positive_price(value: &str, fallback: f64) -> f64 {
    value.trim().parse::<f64>().ok().filter(|value| value.is_finite() && *value > 0.0).unwrap_or(fallback)
}

fn smmlv(value: f64) -> f64 {
    format!("{:.1}", value / SMMLV_2026).parse().expect("a formatted finite number parses back")
}

fn location(row: &Row, key: &str) -> String {
    text(row, &[key]).unwrap_or("Colombia").into()
}

fn unspsc_digits(value: &str) -> String {
    value.chars().filter(char::is_ascii_digit).take(8).collect()
}

fn secop_ii_unspsc(category: &str, title: &str, description: &str) -> String {
    let category = match category.strip_prefix(['V', 'v']) {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => {
            let rest = rest.trim_start_matches(|c: char| c.is_ascii_digit());
            rest.strip_prefix('.').unwrap_or(rest)
        }
        _ => category,
    };
    let digits = unspsc_digits(category);
    if digits.len() >= 6 {
        return digits;
    }
    let combined = format!("{title} {description}").to_lowercase();
    if ["software", "tecnolog", "sistemas"].iter().any(|keyword| combined.contains(keyword)) {
        if combined.contains("licencia") { "43230000" } else { "81111500" }
    } else if ["consultor", "interventor"].iter().any(|keyword| combined.contains(keyword)) {
        "80101500"
    } else if ["obra", "construc"].iter().any(|keyword| combined.contains(keyword)) {
        "72121100"
    } else {
        "80101500"
    }.into()
}

fn source_url(raw: Option<&Value>) -> Option<&str> {
    let raw = raw?;
    let value = raw.as_str().or_else(|| raw.get("url")?.as_str())?.trim();
    let url = Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host().is_some()
        && url.username().is_empty() && url.password().is_none()).then_some(value)
}

fn secop_i_url(raw: Option<&Value>, id: &str) -> String {
    if let Some(candidate) = source_url(raw)
        && !candidate.contains("RAD-SECOP1") && !candidate.contains("SECOP1.")
    {
        return candidate.into();
    }
    let constancia = id.trim_start_matches("SECOP1.");
    let parts: Vec<&str> = constancia.split('-').collect();
    if parts.len() == 3 && parts[0].len() == 2
        && parts.iter().all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return format!("https://www.contratos.gov.co/consultas/detalleProceso.do?numConstancia={constancia}");
    }
    "https://www.contratos.gov.co/consultas/inicioConsulta.do".into()
}

fn secop_ii_url(raw: Option<&Value>, id: &str) -> String {
    if let Some(candidate) = source_url(raw)
        && candidate.contains("CO1.NTC.")
    {
        let lower = candidate.to_ascii_lowercase();
        if !lower.contains("/login") && !lower.contains("/errorpage") {
            return candidate.into();
        }
    }
    let id = id.trim();
    if id.starts_with("CO1.NTC.") {
        let mut url = Url::parse("https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index")
            .expect("the SECOP II detail URL is valid");
        url.query_pairs_mut().append_pair("noticeUID", id);
        return url.into();
    }
    "https://community.secop.gov.co/Public/Tendering/ContractNoticeManagement/Index".into()
}
