use std::time::Duration;

use laravel::redis;
use tokio::time::timeout;

use crate::core::cache::LocalCache;
use super::{SecopTender, TenderModality, TenderQuery, apply_limit};

const SNAPSHOT_KEY: &str = "secop:rust_snapshot";
const LEGACY_SNAPSHOT_KEY: &str = "secop:latest_snapshot";
const MINIMA_SNAPSHOT_KEY: &str = "secop:minima_snapshot";
const MINIMA_SECOP_I_SNAPSHOT: &str = "secop:minima_snapshot:SECOP_I";
const SECOP_I_SNAPSHOT: &str = "secop:rust_snapshot:SECOP_I";
const SECOP_II_SNAPSHOT: &str = "secop:rust_snapshot:SECOP_II";
const TTL: u64 = 86_400;
const REDIS_TIMEOUT: Duration = Duration::from_millis(250);

fn platform_key(query: &TenderQuery<'_>) -> &'static str {
    match (query.modality, query.platform) {
        (TenderModality::Minima, "SECOP_I") => MINIMA_SECOP_I_SNAPSHOT,
        (TenderModality::Minima, _) => MINIMA_SNAPSHOT_KEY,
        (TenderModality::Menor, "SECOP_I") => "secop:menor_snapshot:SECOP_I",
        (TenderModality::Menor, _) => "secop:menor_snapshot:SECOP_II",
        (TenderModality::Licitacion, "SECOP_I") => "secop:licitacion_snapshot:SECOP_I",
        (TenderModality::Licitacion, _) => "secop:licitacion_snapshot:SECOP_II",
        (TenderModality::All, "SECOP_I") => SECOP_I_SNAPSHOT,
        (TenderModality::All, _) => SECOP_II_SNAPSHOT,
    }
}

pub async fn remember(local: &LocalCache, rows: &[SecopTender], shared_redis: bool, query: &TenderQuery<'_>) {
    let key = platform_key(query);
    // Preserve a general capture when a subsequent query is narrowly filtered.
    let filtered = query.department.is_some_and(|value| !value.trim().is_empty())
        || query.search.is_some_and(|value| !value.trim().is_empty());
    if filtered && read_snapshot(local, shared_redis, key).await.is_some() {
        return;
    }
    store(local, rows, shared_redis, key).await;
}

pub async fn remember_combined(local: &LocalCache, rows: &[SecopTender], shared_redis: bool) {
    store(local, rows, shared_redis, SNAPSHOT_KEY).await;
}

async fn store(local: &LocalCache, rows: &[SecopTender], shared_redis: bool, key: &str) {
    local.put(key, rows, Duration::from_secs(TTL));
    if shared_redis && let (Ok(connection), Ok(value)) = (redis::default_connection(), serde_json::to_string(rows)) {
        let _ = timeout(REDIS_TIMEOUT, async {
            connection.command::<()>("SET").arg(key).arg(value).arg("EX").arg(TTL).await
        }).await;
    }
}

pub async fn recover(local: &LocalCache, query: &TenderQuery<'_>, shared_redis: bool) -> Option<Vec<SecopTender>> {
    let mut rows = snapshot(local, shared_redis, query).await?;
    let department = query.department.map(str::trim).filter(|value| !value.is_empty()).map(str::to_lowercase);
    let search = query.search.map(str::trim).filter(|value| !value.is_empty()).map(str::to_lowercase);
    rows.retain(|row| {
        let tender = &row.tender;
        tender.source_platform == query.platform
            && tender.matches_modality(query.modality)
            && department.as_ref().is_none_or(|value| tender.department.to_lowercase().contains(value))
            && search.as_ref().is_none_or(|value| {
                [&tender.title, &tender.entity_name, &tender.process_number, &tender.secop_id].iter()
                    .any(|text| text.to_lowercase().contains(value))
                    || tender.description.as_ref().is_some_and(|text| text.to_lowercase().contains(value))
            })
    });
    apply_limit(&mut rows, query.limit);
    for row in &mut rows {
        row.tender.requires_secop_verification = true;
        row.verification_notes = Some("Última captura de SECOP. Los datos pueden estar desactualizados.".into());
    }
    Some(rows)
}

async fn read_snapshot(local: &LocalCache, shared_redis: bool, key: &str) -> Option<Vec<SecopTender>> {
    if let Some(rows) = local.get::<Vec<SecopTender>>(key) && !rows.is_empty() {
        return Some(rows);
    }
    if !shared_redis {
        return None;
    }
    let connection = redis::default_connection().ok()?;
    let value = timeout(REDIS_TIMEOUT, async {
        connection.command::<Option<String>>("GET").arg(key).await
    }).await.ok()?.ok()??;
    let mut rows: Vec<SecopTender> = serde_json::from_str(&value).ok()?;
    for row in &mut rows {
        row.id.get_or_insert_with(|| row.tender.secop_id.clone());
    }
    (!rows.is_empty()).then_some(rows)
}

async fn snapshot(local: &LocalCache, shared_redis: bool, query: &TenderQuery<'_>) -> Option<Vec<SecopTender>> {
    let general_key = if query.platform == "SECOP_I" { SECOP_I_SNAPSHOT } else { SECOP_II_SNAPSHOT };
    let mut keys = vec![platform_key(query)];
    if query.modality != TenderModality::All { keys.push(general_key); }
    keys.extend([SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY]);
    for key in keys {
        if let Some(mut rows) = read_snapshot(local, shared_redis, key).await {
            rows.retain(|row| row.tender.source_platform == query.platform
                && row.tender.matches_modality(query.modality));
            if query.modality == TenderModality::Minima {
                for row in &mut rows {
                    row.tender.is_minima_cuantia = true;
                }
            }
            if !rows.is_empty() {
                return Some(rows);
            }
        }
    }
    None
}
