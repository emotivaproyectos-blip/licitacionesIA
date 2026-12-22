use std::time::Duration;

use laravel::redis;
use tokio::time::timeout;

use crate::core::cache::LocalCache;
use super::{SecopTender, Tender, TenderQuery, apply_limit};

const SNAPSHOT_KEY: &str = "secop:rust_snapshot";
const LEGACY_SNAPSHOT_KEY: &str = "secop:latest_snapshot";
const MINIMA_SNAPSHOT_KEY: &str = "secop:minima_snapshot";
const TTL: u64 = 86_400;
const REDIS_TIMEOUT: Duration = Duration::from_millis(250);

pub async fn remember(local: &LocalCache, rows: &[SecopTender], shared_redis: bool, minima: bool) {
    let key = if minima { MINIMA_SNAPSHOT_KEY } else { SNAPSHOT_KEY };
    local.put(key, rows, Duration::from_secs(TTL));
    if shared_redis && let (Ok(connection), Ok(value)) = (redis::default_connection(), serde_json::to_string(rows)) {
        let _ = timeout(REDIS_TIMEOUT, async {
            connection.command::<()>("SET").arg(key).arg(value).arg("EX").arg(TTL).await
        }).await;
    }
}

pub async fn recover(local: &LocalCache, query: &TenderQuery<'_>, shared_redis: bool) -> Option<Vec<SecopTender>> {
    let mut rows = snapshot(local, shared_redis, query.minima_cuantia).await?;
    let department = query.department.map(str::trim).filter(|value| !value.is_empty()).map(str::to_lowercase);
    let search = query.search.map(str::trim).filter(|value| !value.is_empty()).map(str::to_lowercase);
    rows.retain(|row| {
        let tender = &row.tender;
        (if query.minima_cuantia {
            tender.source_platform == "SECOP_II" && tender.is_minima_cuantia
        } else {
            !matches!(query.platform, "SECOP_I" | "SECOP_II") || tender.source_platform == query.platform
        })
            && department.as_ref().is_none_or(|value| tender.department.to_lowercase().contains(value))
            && search.as_ref().is_none_or(|value| {
                [&tender.title, &tender.entity_name, &tender.process_number].iter()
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

async fn snapshot(local: &LocalCache, shared_redis: bool, minima: bool) -> Option<Vec<SecopTender>> {
    let keys: &[&str] = if minima {
        &[MINIMA_SNAPSHOT_KEY, SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY]
    } else {
        &[SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY]
    };
    for key in keys {
        if let Some(rows) = local.get::<Vec<SecopTender>>(key) && !rows.is_empty() {
            return Some(rows);
        }
    }
    if !shared_redis {
        return None;
    }
    let connection = redis::default_connection().ok()?;
    timeout(REDIS_TIMEOUT, async {
        for &key in keys {
            let value = connection.command::<Option<String>>("GET").arg(key).await.ok().flatten();
            if let Some(value) = value
                && let Ok(mut rows) = serde_json::from_str::<Vec<SecopTender>>(&value)
                && !rows.is_empty()
            {
                if key != LEGACY_SNAPSHOT_KEY {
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

pub(super) async fn find_process(local: &LocalCache, reference: &str, shared_redis: bool) -> Option<Option<Tender>> {
    let rows = snapshot(local, shared_redis, false).await?;
    Some(rows.into_iter().find(|row| row.tender.matches_process(reference)).map(|row| row.tender))
}
