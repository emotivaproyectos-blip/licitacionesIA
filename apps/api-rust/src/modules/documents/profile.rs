use std::{collections::HashMap, sync::Arc};

use jiff::ZonedDateTime;
use laravel::{
    axum::{Json, extract::{RawQuery, Request as RawRequest}, http::{HeaderValue, StatusCode, header::{CONTENT_DISPOSITION, CONTENT_TYPE}}, response::{IntoResponse, Response}},
    http::{Request, middleware::{LimitBody, LimitUploads, Timeout}}, prelude::Router,
};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::core::{postgrest::sha256_hex, query::query_errors, rate_limiter::Principal,
    request_body::{body_object, check_content_length, detail, read_body}};
use super::{docx, pdf_upload::UPLOAD_BODY_LIMIT, rup::RupExtraction};

const VERSION: &str = "v1.0-2026";

#[derive(Serialize)]
struct ProfileResult {
    success: bool,
    data: Option<Value>,
    completeness_score: usize,
    missing_fields: Vec<&'static str>,
    inconsistencies: Vec<&'static str>,
    provenance: Map<String, Value>,
    is_valid_for_activation: bool,
    message: &'static str,
}

pub(super) fn routes(router: &mut Router, state: Arc<RupExtraction>) {
    router.get("/proponent-profile/template", |RawQuery(query): RawQuery| async move {
        download(query.as_deref().unwrap_or_default()).unwrap_or_else(|response| response)
    });
    router.post("/proponent-profile/upload-extract", move |request: RawRequest| {
        let state = state.clone();
        async move { upload(&state, Request::from_http(request)).await.unwrap_or_else(|response| response) }
    }).middleware((LimitBody::none(), LimitUploads::none(), Timeout::none()));
    router.post("/proponent-profile/confirm", |request: RawRequest| async move {
        confirm(Request::from_http(request)).await.unwrap_or_else(|response| response)
    });
}

fn download(query: &str) -> Result<Response, Response> {
    let query: HashMap<_, _> = url::form_urlencoded::parse(query.as_bytes()).collect();
    let value = |key, default| query.get(key).map_or(default, |value| value.as_ref());
    let kind = value("proponent_type", "persona_juridica");
    let filled = |key, default| or_default(value(key, default), default);
    let legal = kind == "persona_juridica";
    let bytes = docx::template(legal, [
        ("NAME", filled("name", if legal { "Mi Empresa S.A.S." } else { "Juan Pérez" })),
        ("ID", filled("nit", if legal { "900.000.000-1" } else { "1.000.000.000" })),
        ("EMAIL", filled("email", "contacto@empresa.co")),
        ("DEPARTMENT", filled("department", "Cundinamarca")),
        ("CITY", filled("city", "Bogotá D.C.")),
    ])
        .map_err(|_| detail(StatusCode::INTERNAL_SERVER_ERROR, "No se pudo generar la ficha del proponente."))?;
    let name = format!("attachment; filename=\"Ficha_Proponente_Minima_Cuantia_{}.docx\"", kind.replace(['\r', '\n', '"', '\\'], "_"));
    let header = HeaderValue::from_str(&name).map_err(|_| detail(StatusCode::BAD_REQUEST, "Tipo de proponente inválido."))?;
    Ok(([(CONTENT_TYPE, HeaderValue::from_static("application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
          (CONTENT_DISPOSITION, header)], bytes).into_response())
}

async fn upload(state: &RupExtraction, request: Request) -> Result<Response, Response> {
    check_content_length(request.headers(), UPLOAD_BODY_LIMIT)?;
    state.profile_ip_quota.enforce(Principal::Ip(request.ip())).await?;
    let account = state.services.access.require_account(request.bearer_token()).await?;
    let reservation = state.services.document_quota.enforce(Principal::Account(account)).await?;
    let _slot = state.pdf.slot(&request)?;
    let (data, filename, docx) = state.pdf.read_upload(request, true).await?;
    let result = if docx {
        let fields = state.pdf.extract_docx(&data).await?;
        parse_profile(fields.fields, "", &fields.representation, &filename)
    } else {
        let text = state.pdf.extract_pdf(&data).await?;
        if data.len() < 30 {
            rejected("Archivo completo no vacío", "El archivo cargado está vacío o no es legible.")
        } else if text.trim().chars().count() < 30 {
            rejected("Texto digital seleccionable", "El archivo PDF no contiene texto seleccionable (parece ser una imagen escaneada). Por favor sube el archivo DOCX diligenciado o un PDF con texto seleccionable.")
        } else {
            let tags = regex::Regex::new(r"\[([A-Z0-9_]+)\][:\s]*(.*)").unwrap();
            let fields = text.lines().filter_map(|line| tags.captures(line))
                .map(|tag| (tag[1].to_owned(), tag[2].trim().to_owned())).collect();
            parse_profile(fields, &text, &text, &filename)
        }
    };
    let mut response = Json(result).into_response();
    state.services.document_quota.write_headers(response.headers_mut(), &reservation);
    Ok(response)
}

fn rejected(field: &'static str, message: &'static str) -> ProfileResult {
    ProfileResult { success:false, data:None, completeness_score:0, missing_fields:vec![field],
        inconsistencies:vec![], provenance:Map::new(), is_valid_for_activation:false, message }
}

fn parse_profile(fields: HashMap<String, String>, text: &str, hash_input: &str, filename: &str) -> ProfileResult {
    let field = |key: &str| fields.get(key).map_or("", String::as_str);
    let read = |labels: &[&str], re: &str| -> String {
        labels.iter().map(|key| field(*key)).find(|value| !value.is_empty()).map(str::to_owned)
            .or_else(|| regex::Regex::new(re).unwrap().captures(text).map(|value| value[1].trim().to_owned())).unwrap_or_default()
    };
    let natural = field("TIPO_PROPONENTE").to_lowercase().contains("natural");
    let name = read(&["NOMBRE_PROPONENTE", "RAZON_SOCIAL", "NOMBRE_COMPLETO"], r"(?i)(?:Razón Social|Nombre Proponente|Nombre Completo)[:\s]+([^\n\r]+)");
    let id = read(&["NUMERO_IDENTIFICACION", "NIT_O_CEDULA", "NIT"], r"(?i)(?:NIT|Cédula|Identificación)[:\s]+([0-9.\-]+)");
    let cleaned: String = id.chars().filter(|ch| ch.is_ascii_digit() || *ch == '-').collect();
    let mut numbers = if cleaned.is_empty() { "900.000.000-1" } else { &cleaned }.split('-');
    let number = numbers.next().unwrap_or_default();
    let dv: String = numbers.next().unwrap_or_default().chars().take(1).collect();
    let representative = field("REPRESENTANTE_LEGAL");
    let email = read(&["CORREO_CONTACTO"], r"([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})");
    let location = field("DEPARTAMENTO_MUNICIPIO");
    let mut location_parts = location.split('-');
    let (department, city) = if location.contains('-') { (location_parts.next().unwrap_or_default().trim(), location_parts.next().unwrap_or_default().trim()) }
        else { ("Cundinamarca", or_default(location.trim(), "Bogotá D.C.")) };
    let activity = or_default(field("ACTIVIDAD_OFERTA"), "Actividades comerciales y de prestación de servicios");
    let mut keywords: Vec<_> = field("PALABRAS_CLAVE").split([',',';','\n']).map(str::trim).filter(|item| !item.is_empty()).collect();
    if keywords.is_empty() { keywords = vec!["servicios", "suministro", "general"]; }
    let codes: Vec<String> = field("CODIGOS_UNSPSC").split(|c: char| c.is_whitespace() || matches!(c, ',' | ';'))
        .map(|item| item.chars().filter(char::is_ascii_digit).take(8).collect::<String>()).filter(|item| item.len() >= 6).collect();
    let verified = fields.contains_key("CONFIRMACION_VERACIDAD") || text.contains("Declaro bajo la gravedad de juramento");
    let now = ZonedDateTime::now();
    let missing_fields: Vec<_> = [
        (name.is_empty(), "Nombre completo o razón social"), (id.is_empty(), "Número de identificación o NIT"),
        (!email.contains('@'), "Correo electrónico de contacto válido"), (activity.trim().chars().count() < 5, "Descripción de la actividad o bienes ofrecidos"),
    ].into_iter().filter_map(|(missing, field)| missing.then_some(field)).collect();
    let inconsistencies = if !natural && (representative.is_empty() || representative.to_lowercase().contains("nombre y apellidos")) {
        vec!["Representante legal pendiente de confirmar para Persona Jurídica"]
    } else { Vec::new() };
    let valid = missing_fields.is_empty() && verified;
    let data = json!({"proponent_type":if natural {"persona_natural"} else {"persona_juridica"}, "name":or_default(&name,"Proponente por Confirmar"),
        "id_type":if natural {"CC"} else {"NIT"}, "id_number":number,"nit":number,"dv":dv,"legal_representative":representative,
        "contact_email":or_default(&email,"contacto@licitia.co"),"department":department,"city":city,"contact_person":null,"phone":null,
        "declared_activity":activity,"offered_goods_services":activity,"target_sectors":["Servicios","Tecnología","General"],
        "geographic_coverage":[department,"Nacional"],"technical_capacities":null,"keywords":keywords,"fill_date":now.strftime("%Y-%m-%d").to_string(),
        "filled_by":null,"has_veracity_confirmation":verified,"has_privacy_acceptance":true,"ciiu_codes":[],"unspsc_codes":codes,
        "portfolio_url":null,"budget_range":null,"experiences":[],"has_prior_experience":!field("EXPERIENCIA_RELACIONADA").to_lowercase().contains("sin experiencia"),
        "equipment_and_staff":null,"has_secop_account":false,"business_condition":fields.get("CONDICION_EMPRESARIAL").map_or("mipyme",String::as_str),"supports_declared":[]});
    let provenance = json!({"filename":filename,"file_hash":&sha256_hex(hash_input)[..16],"extracted_at":now.strftime("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
        "template_version":VERSION,"extractor":if fields.is_empty(){"LicitIA-PDF-Parser"}else{"LicitIA-DOCX-Parser"}});
    ProfileResult { success:true, data:Some(data), completeness_score:(6 - missing_fields.len()) * 100 / 6,
        missing_fields, inconsistencies, provenance:provenance.as_object().cloned().unwrap_or_default(), is_valid_for_activation:valid,
        message:if valid {"Ficha extraída satisfactoriamente. Revisa y confirma la información."} else {"Faltan algunos campos indispensables por completar."} }
}

fn or_default<'a>(value: &'a str, default: &'a str) -> &'a str { if value.is_empty() {default} else {value} }

async fn confirm(request: Request) -> Result<Response, Response> {
    let body = body_object(read_body(request, 2 * 1024 * 1024).await?)?;
    let data = match body.get("profile_data") {
        Some(Value::Object(data)) => data,
        None => return Err(query_errors(vec![json!({"type":"missing","loc":["body","profile_data"],"msg":"Field required","input":body})])),
        Some(input) => return Err(query_errors(vec![json!({"type":"model_attributes_type","loc":["body","profile_data"],
            "msg":"Input should be a valid dictionary or object to extract fields from","input":input})])),
    };
    let mut errors = Vec::new();
    for (name, required, nullable) in [
        ("proponent_type",false,false),("name",true,false),("id_type",false,false),("id_number",true,false),
        ("nit",false,true),("dv",false,true),("legal_representative",false,true),("contact_email",true,false),
        ("department",false,false),("city",false,false),("contact_person",false,true),("phone",false,true),
        ("declared_activity",false,false),("offered_goods_services",false,true),("technical_capacities",false,true),
        ("fill_date",false,true),("filled_by",false,true),("portfolio_url",false,true),("budget_range",false,true),
        ("equipment_and_staff",false,true),("business_condition",false,false),
    ] {
        match data.get(name) {
            None if required => errors.push(json!({"type":"missing","loc":["body","profile_data",name],"msg":"Field required","input":data})),
            Some(input) if !(input.is_string() || nullable && input.is_null()) => errors.push(json!({"type":"string_type","loc":["body","profile_data",name],"msg":"Input should be a valid string","input":input})),
            _ => {},
        }
    }
    for name in ["target_sectors", "geographic_coverage", "keywords", "ciiu_codes", "unspsc_codes", "experiences", "supports_declared"] {
        match data.get(name) {
            Some(Value::Array(items)) => for (idx, item) in items.iter().enumerate() {
                if name == "experiences" && !item.is_object() {
                    errors.push(json!({"type":"dict_type","loc":["body","profile_data",name,idx],"msg":"Input should be a valid dictionary","input":item}));
                } else if name != "experiences" && !item.is_string() {
                    errors.push(json!({"type":"string_type","loc":["body","profile_data",name,idx],"msg":"Input should be a valid string","input":item}));
                }
            },
            Some(input) => errors.push(json!({"type":"list_type","loc":["body","profile_data",name],"msg":"Input should be a valid list","input":input})),
            None => {},
        }
    }
    for name in ["has_veracity_confirmation","has_privacy_acceptance","has_prior_experience","has_secop_account"] {
        if let Some(input) = data.get(name).filter(|value| bool_value(value).is_none()) {
            errors.push(bool_error(&["body", "profile_data", name], input));
        }
    }
    if let Some(input) = body.get("file_token").filter(|value| !value.is_null() && !value.is_string()) {
        errors.push(json!({"type":"string_type","loc":["body","file_token"],"msg":"Input should be a valid string","input":input}));
    }
    if let Some(input) = body.get("confirmed_by_user").filter(|value| bool_value(value).is_none()) {
        errors.push(bool_error(&["body", "confirmed_by_user"], input));
    }
    if !errors.is_empty() { return Err(query_errors(errors)); }
    let field = |name, default| data.get(name).and_then(Value::as_str).unwrap_or(default);
    let confirmed = body.get("confirmed_by_user").and_then(bool_value).unwrap_or(true);
    let authorized = data.get("has_veracity_confirmation").and_then(bool_value).unwrap_or(false);
    let conditions = [
        (field("name", "").trim().chars().count() < 3, "El nombre completo o razón social es obligatorio."),
        (field("id_number", "").trim().chars().count() < 4, "El número de identificación o NIT es obligatorio."),
        (!field("contact_email", "").contains('@'), "El correo de contacto debe ser válido."),
        (field("department", "Cundinamarca").is_empty() || field("city", "Bogotá D.C.").is_empty(), "El departamento y municipio de ubicación son obligatorios."),
        (field("declared_activity", "").trim().chars().count() < 5, "La descripción de la actividad u oferta es obligatoria."),
        (!confirmed || !authorized, "Debe existir confirmación explícita de veracidad de la información declarada."),
        (field("proponent_type", "persona_juridica") == "persona_juridica" && field("legal_representative", "").is_empty(),
         "Para Persona Jurídica es obligatorio indicar el Representante Legal."),
    ];
    let errors: Vec<_> = conditions.into_iter().filter_map(|(error, message)| error.then_some(message)).collect();
    if !errors.is_empty() {
        return Err((StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"detail":{"message":"No fue posible autorizar el perfil.","errors":errors}}))).into_response());
    }
    Ok(Json(json!({"authorized":true,"status":"confirmed","onboarding_route":"without_rup_minima_cuantia","rup_status":"not_applicable",
        "ficha_status":"confirmed","profile_completeness":100,"permissions":{"can_access_minima_cuantia":true,"can_access_general_tenders":false},
        "confirmed_at":ZonedDateTime::now().strftime("%Y-%m-%dT%H:%M:%S%.6f").to_string(),"confirmation_source":"user_declared_and_confirmed",
        "notice":"Acceso a Mínima Cuantía habilitado. Cada convocatoria evalúa sus propios requisitos con sus pliegos definitivos."})).into_response())
}

fn bool_value(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(value) => Some(*value),
        Value::Number(value) => match value.as_f64()? { 0.0 => Some(false), 1.0 => Some(true), _ => None },
        Value::String(value) => match value.to_ascii_lowercase().as_str() {
            "0" | "off" | "f" | "false" | "n" | "no" => Some(false),
            "1" | "on" | "t" | "true" | "y" | "yes" => Some(true),
            _ => None,
        },
        _ => None,
    }
}

fn bool_error(loc: &[&str], input: &Value) -> Value {
    let (kind, msg) = if input.is_string() || input.is_number() {
        ("bool_parsing", "Input should be a valid boolean, unable to interpret input")
    } else { ("bool_type", "Input should be a valid boolean") };
    json!({"type":kind,"loc":loc,"msg":msg,"input":input})
}
