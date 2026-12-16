use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use indexmap::IndexMap;
use serde::{Serialize, de::DeserializeOwned};

const MAX_ITEMS: usize = 2000;

#[derive(Clone, Default)]
pub struct LocalCache(Arc<Mutex<State>>);

#[derive(Default)]
struct State {
    entries: IndexMap<String, Entry>,
    hits: u64,
    misses: u64,
}

struct Entry {
    payload: Arc<str>,
    expires_at: Instant,
}

#[derive(Serialize)]
pub struct CacheStats {
    #[serde(rename = "type")]
    kind: &'static str,
    active_keys: usize,
    total_slots: usize,
    max_items: usize,
    hits: u64,
    misses: u64,
    hit_ratio: f64,
}

impl LocalCache {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn get<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        let payload = {
            let mut state = self.state();
            let payload = state.entries.get(key)
                .filter(|entry| entry.expires_at > Instant::now())
                .map(|entry| Arc::clone(&entry.payload));
            if payload.is_some() {
                state.hits += 1;
            } else {
                state.entries.shift_remove(key);
                state.misses += 1;
            }
            payload?
        };
        serde_json::from_str(&payload).ok()
    }

    pub fn put(&self, key: &str, value: impl Serialize, ttl: Duration) {
        let Ok(payload) = serde_json::to_string(&value) else { return };
        let mut state = self.state();
        if state.entries.len() == MAX_ITEMS && !state.entries.contains_key(key) {
            state.entries.shift_remove_index(0);
        }
        state.entries.insert(key.to_owned(), Entry {
            payload: payload.into(),
            expires_at: Instant::now() + ttl,
        });
    }

    pub fn remove_matching(&self, matches: impl Fn(&str) -> bool) -> usize {
        let mut state = self.state();
        let before = state.entries.len();
        state.entries.retain(|key, _| !matches(key));
        before - state.entries.len()
    }

    pub fn stats(&self) -> CacheStats {
        let state = self.state();
        let now = Instant::now();
        let requests = state.hits + state.misses;
        let hit_ratio = if requests == 0 { 0.0 } else { state.hits as f64 / requests as f64 };
        CacheStats {
            kind: "in_memory_l1",
            active_keys: state.entries.values().filter(|entry| entry.expires_at > now).count(),
            total_slots: state.entries.len(),
            max_items: MAX_ITEMS,
            hits: state.hits,
            misses: state.misses,
            hit_ratio: (hit_ratio * 1000.0).round_ties_even() / 1000.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_expiry_hits_and_evictions() {
        let cache = LocalCache::default();
        let live = Duration::from_secs(60);
        cache.put("expired", 0, Duration::ZERO);
        assert_eq!(cache.stats().active_keys, 0);
        assert_eq!(cache.stats().total_slots, 1);
        assert_eq!(cache.get::<u32>("expired"), None);
        assert_eq!(cache.stats().total_slots, 0);

        for index in 0..=MAX_ITEMS {
            cache.put(&index.to_string(), index, live);
        }
        assert_eq!(cache.get::<usize>("0"), None);
        assert_eq!(cache.get::<usize>("1"), Some(1));
        let stats = cache.stats();
        assert_eq!(stats.active_keys, MAX_ITEMS);
        assert_eq!(stats.total_slots, MAX_ITEMS);
        assert_eq!((stats.hits, stats.misses, stats.hit_ratio), (1, 2, 0.333));
    }
}
