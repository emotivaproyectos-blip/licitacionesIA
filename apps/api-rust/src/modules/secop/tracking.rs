use laravel::axum::{Json, extract::Path};
use serde_json::{Value, json};

use super::SecopSource;

pub(super) async fn status(source: &SecopSource, Path(process_number): Path<String>) -> Json<Value> {
    if let Some(record) = source.find_process(&process_number).await {
        return Json(json!({
            "process_number": process_number,
            "entity_name": record.entity_name,
            "title": record.title,
            "official_status": record.status,
            "closing_date": record.closing_date,
            "source_platform": record.source_platform,
            "process_url": record.process_url,
        }));
    }

    Json(json!({
        "process_number": process_number,
        "status": "EN_EVALUACION",
        "has_response": false,
        "message": "Proceso en evaluación por el comité de la entidad contratante.",
    }))
}
