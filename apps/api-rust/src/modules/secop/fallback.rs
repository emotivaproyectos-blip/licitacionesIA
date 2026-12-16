use std::{sync::OnceLock, time::Duration};

use laravel::redis;
use tokio::time::timeout;

use crate::core::cache::LocalCache;
use super::{SecopTender, Tender, TenderQuery, apply_limit};

const SNAPSHOT_KEY: &str = "secop:rust_snapshot";
const LEGACY_SNAPSHOT_KEY: &str = "secop:latest_snapshot";
const TTL: u64 = 86_400;
const REDIS_TIMEOUT: Duration = Duration::from_millis(250);

pub async fn remember(local: &LocalCache, rows: &[SecopTender], shared_redis: bool) {
    local.put(SNAPSHOT_KEY, rows, Duration::from_secs(TTL));
    if shared_redis && let (Ok(connection), Ok(value)) = (redis::default_connection(), serde_json::to_string(rows)) {
        let _ = timeout(REDIS_TIMEOUT, async {
            connection.command::<()>("SET").arg(SNAPSHOT_KEY).arg(value).arg("EX").arg(TTL).await
        }).await;
    }
}

pub async fn recover(local: &LocalCache, query: &TenderQuery<'_>, shared_redis: bool) -> Vec<SecopTender> {
    if let Some(rows) = snapshot(local, shared_redis).await {
        let department = query.department.filter(|value| !value.trim().is_empty()).map(str::to_lowercase);
        let search = query.search.filter(|value| !value.trim().is_empty()).map(str::to_lowercase);
        let selected: Vec<_> = rows.iter().filter(|row| {
            let row = &row.tender;
            department.as_ref().is_none_or(|value| row.department.to_lowercase().contains(value))
                && search.as_ref().is_none_or(|value| {
                    row.title.to_lowercase().contains(value)
                        || row.description.as_deref().unwrap_or_default().to_lowercase().contains(value)
                })
        }).cloned().collect();
        let mut result = if selected.is_empty() { rows } else { selected };
        apply_limit(&mut result, query.limit);
        for row in &mut result {
            row.tender.requires_secop_verification = true;
            row.verification_notes = Some("Servido en Modo Alta Disponibilidad (Snapshot Resguardado)".into());
        }
        return result;
    }

    catalog(query)
}

async fn snapshot(local: &LocalCache, shared_redis: bool) -> Option<Vec<SecopTender>> {
    if let Some(rows) = local.get::<Vec<SecopTender>>(SNAPSHOT_KEY)
        && !rows.is_empty()
    {
        return Some(rows);
    }
    if !shared_redis {
        return None;
    }
    let connection = redis::default_connection().ok()?;
    timeout(REDIS_TIMEOUT, async {
        for key in [SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY] {
            let value = connection.command::<Option<String>>("GET").arg(key).await.ok().flatten();
            if let Some(value) = value
                && let Ok(mut rows) = serde_json::from_str::<Vec<SecopTender>>(&value)
                && !rows.is_empty()
            {
                if key == SNAPSHOT_KEY {
                    for row in &mut rows {
                        // Snapshots from the first Rust rollout contain only the tender summary.
                        row.id.get_or_insert_with(|| row.tender.secop_id.clone());
                    }
                }
                return Some(rows);
            }
        }
        None
    }).await.ok().flatten()
}

pub(super) async fn find_process(local: &LocalCache, reference: &str, shared_redis: bool) -> Option<Tender> {
    if let Some(row) = snapshot(local, shared_redis).await.and_then(|rows| {
        rows.into_iter().find(|row| row.tender.matches_process(reference))
    }) {
        return Some(row.tender);
    }
    catalog_rows().iter().find(|row| row.tender.matches_process(reference)).map(|row| row.tender.clone())
}

fn catalog_rows() -> &'static [SecopTender] {
    static CATALOG: OnceLock<Vec<SecopTender>> = OnceLock::new();
    CATALOG.get_or_init(|| serde_json::from_str(include_str!("fallback_tenders.json"))
        .expect("the bundled SECOP backup catalog is valid"))
}

fn catalog(query: &TenderQuery<'_>) -> Vec<SecopTender> {
    let rows: Vec<_> = catalog_rows().iter().filter(|row| {
        !matches!(query.platform, "SECOP_I" | "SECOP_II") || row.tender.source_platform == query.platform
    }).collect();
    let matched: Vec<_> = query.search.map(str::trim).filter(|value| !value.is_empty())
        .map(|value| {
            let search = value.to_lowercase();
            rows.iter().copied().filter(|row| matches_catalog(&row.tender, &search)).collect()
        }).unwrap_or_default();

    let selected = if matched.is_empty() { rows } else { matched };
    selected.into_iter().cloned().map(|mut row| {
        row.tender.requires_secop_verification = true;
        row
    }).collect()
}

fn matches_catalog(row: &Tender, search: &str) -> bool {
    let category_prefixes: &[&str] = match search {
        "software" | "ti" | "tecnologia" | "sistemas" => &["8111", "4323", "8010"],
        "consultoria" | "consultor" | "estudios" => &["8010"],
        "obra" | "obras" | "infraestructura" => &["7212"],
        _ => &[],
    };
    [&row.title, &row.entity_name, &row.process_number].iter().any(|value| value.to_lowercase().contains(search))
        || row.description.as_deref().unwrap_or_default().to_lowercase().contains(search)
        || row.unspsc_codes.iter().any(|code| {
            code.contains(search) || category_prefixes.iter().any(|prefix| code.starts_with(prefix))
        })
}
