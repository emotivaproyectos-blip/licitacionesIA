use std::time::Duration;

use laravel::{cache, redis, str::uuid, time::ToSpan};
use laravel::config::cache::StoreConfig;
use serde::{Serialize, de::DeserializeOwned};
use tokio::time::timeout;

use crate::core::cache::LocalCache;

const CACHE_TIMEOUT: Duration = Duration::from_millis(250);
const RESPONSE_TTL: i64 = 120;
const READ_THROUGH_TTL: Duration = Duration::from_secs(60);

const INVALIDATION_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone, Copy)]
pub(crate) enum Feed {
    Tenders,
    Live,
}

pub(crate) const ALL_FEEDS: [Feed; 2] = [Feed::Tenders, Feed::Live];

impl Feed {
    fn namespace(self) -> &'static str {
        match self {
            Self::Tenders => "tenders_list:",
            Self::Live => "secop_live:",
        }
    }

    fn revision_key(self, shared: bool) -> &'static str {
        match (self, shared) {
            // The shared keys are also read and written by FastAPI.
            (Self::Tenders, true) => "secop:cache-revision:tenders_list",
            (Self::Live, true) => "secop:cache-revision:secop_live",
            (Self::Tenders, false) => "secop:cache-revision:local:tenders_list",
            (Self::Live, false) => "secop:cache-revision:local:secop_live",
        }
    }

    pub(crate) async fn key(self, suffix: &str, use_redis: bool) -> Option<String> {
        let prefix = self.namespace();
        let revision_key = self.revision_key(use_redis);
        let revision = timeout(CACHE_TIMEOUT, async {
            if use_redis {
                Ok(redis::default_connection()?.command::<Option<String>>("GET").arg(revision_key).await?)
            } else {
                cache::get::<String>(revision_key).await
            }
        }).await.ok()?.ok()?;

        // A response in flight retains its old key and cannot refill the new revision.
        Some(match revision {
            Some(revision) => format!("{prefix}{revision}:live-v5:{suffix}"),
            None => format!("{prefix}live-v5:{suffix}"),
        })
    }
}

pub(crate) async fn get<T: DeserializeOwned + Serialize>(local: &LocalCache, key: &str, use_redis: bool) -> Option<T> {
    let manager = cache::manager();
    let store = manager.default_store_name();
    if store == "memory" {
        return local.get(key);
    }

    let shared = use_redis && store == "redis";
    if shared && let Some(value) = local.get(key) {
        return Some(value);
    }
    let value = timeout(CACHE_TIMEOUT, cache::get::<T>(key)).await.ok()?.ok()??;
    if shared {
        local.put(key, &value, READ_THROUGH_TTL);
    }
    Some(value)
}

pub(crate) async fn put(local: &LocalCache, key: &str, value: impl Serialize, use_redis: bool) {
    let manager = cache::manager();
    let store = manager.default_store_name();
    if store == "memory" || (use_redis && store == "redis") {
        local.put(key, &value, Duration::from_secs(RESPONSE_TTL as u64));
    }
    if store != "memory" {
        let _ = timeout(CACHE_TIMEOUT, cache::put(key, value, RESPONSE_TTL.seconds())).await;
    }
}

pub(super) async fn invalidate(use_redis: bool) -> bool {
    rotate_revisions(&ALL_FEEDS, use_redis).await.is_some()
}

async fn rotate_revisions(feeds: &[Feed], use_redis: bool) -> Option<String> {
    let revision = uuid().simple().to_string();
    let result = timeout(INVALIDATION_TIMEOUT, async {
        if use_redis {
            let mut command = redis::default_connection()?.command::<()>("MSET");
            for feed in feeds {
                command = command.arg(feed.revision_key(true)).arg(&revision);
            }
            command.await?;
            Ok(())
        } else {
            // The revision outlives the 120-second responses from earlier revisions.
            cache::put_many(feeds.iter().map(|feed| (feed.revision_key(false), &revision)), 24.hours()).await
        }
    }).await;
    matches!(result, Ok(Ok(()))).then_some(revision)
}

pub(crate) async fn clear(local: &LocalCache, feeds: &[Feed], use_redis: bool) -> usize {
    let revision = rotate_revisions(feeds, use_redis).await;
    let configuration = &laravel::config().cache;
    let redis_store = configuration.stores.get("redis");
    let mut cleared = 0;
    for feed in feeds {
        let namespace = feed.namespace();
        let current = revision.as_ref().map(|revision| format!("{namespace}{revision}:"));
        let local_count = local.remove_matching(|key| expired_revision(key, namespace, current.as_deref()));

        let legacy = async {
            if use_redis && let Ok(connection) = redis::default_connection() {
                return unlink_namespace(&connection, namespace, current.as_deref(), Some(&configuration.prefix)).await;
            }
            0
        };
        let rust = async {
            if (use_redis || configuration.default == "redis")
                && let Some(StoreConfig::Redis(store)) = redis_store
                && let Ok(connection) = redis::connection(&store.connection)
            {
                let prefixed = format!("{}{namespace}", configuration.prefix);
                let current = current.as_ref().map(|current| format!("{}{current}", configuration.prefix));
                return unlink_namespace(&connection, &prefixed, current.as_deref(), None).await;
            }
            0
        };
        let (legacy_count, rust_count) = tokio::join!(legacy, rust);
        cleared += local_count.max(legacy_count + rust_count);
    }
    cleared
}

fn expired_revision(key: &str, namespace: &str, current: Option<&str>) -> bool {
    key.starts_with(namespace) && current.is_none_or(|current| !key.starts_with(current))
}

async fn unlink_namespace(
    connection: &redis::Connection,
    namespace: &str,
    current: Option<&str>,
    laravel_prefix: Option<&str>,
) -> usize {
    let mut pattern = String::with_capacity(namespace.len() + 1);
    for character in namespace.chars() {
        if matches!(character, '*' | '?' | '[' | ']' | '\\') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('*');
    let mut removed = 0;
    let _ = timeout(INVALIDATION_TIMEOUT, async {
        let mut cursor = 0;
        loop {
            let (next, mut keys) = connection.command::<(u64, Vec<String>)>("SCAN")
                .arg(cursor).arg("MATCH").arg(&pattern).arg("COUNT").arg(100).await?;
            keys.retain(|key| {
                expired_revision(key, namespace, current)
                    && !laravel_prefix.is_some_and(|prefix| !prefix.is_empty() && key.strip_prefix(prefix)
                        .is_some_and(|key| ALL_FEEDS.iter().any(|feed| key.starts_with(feed.namespace()))))
            });
            if !keys.is_empty() {
                removed += connection.command::<usize>("UNLINK").arg(&keys).await?;
            }
            if next == 0 {
                return Ok::<(), laravel::Error>(());
            }
            cursor = next;
        }
    }).await;
    removed
}
