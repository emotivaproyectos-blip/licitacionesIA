use laravel::axum::{extract::Path, response::{IntoResponse, Response}};
use serde_json::json;

use super::{SecopSource, feed_response};

pub(super) async fn status(source: &SecopSource, Path(process_number): Path<String>) -> Response {
    let (record, from_snapshot) = match source.find_process(&process_number).await {
        Ok(found) => found,
        Err(error) => return error.into_response(),
    };
    if let Some(record) = record {
        return feed_response(json!({
            "process_number": process_number,
            "entity_name": record.entity_name,
            "title": record.title,
            "official_status": record.status,
            "closing_date": record.closing_date,
            "source_platform": record.source_platform,
            "process_url": record.process_url,
        }), from_snapshot);
    }

    feed_response(json!({
        "process_number": process_number,
        "status": "EN_EVALUACION",
        "has_response": false,
        "message": "Proceso en evaluación por el comité de la entidad contratante.",
    }), from_snapshot)
}
