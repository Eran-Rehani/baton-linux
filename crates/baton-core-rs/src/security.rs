use crate::baton_env::rid;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretVeil {
    words: Vec<String>,
}

impl Default for SecretVeil {
    fn default() -> Self {
        Self::new()
    }
}

impl SecretVeil {
    pub fn new() -> Self {
        Self { words: Vec::new() }
    }

    pub fn remember(&mut self, secret: &str, min_len: usize) {
        if secret.len() < min_len {
            return;
        }
        self.words.retain(|w| w != secret);
        self.words.push(secret.to_string());
        while self.words.len() > 400 {
            self.words.remove(0);
        }
    }

    /// Blank out every remembered secret (longest first) before text leaves Baton.
    pub fn veil(&self, input: &str) -> String {
        let mut sorted = self.words.clone();
        sorted.sort_by_key(|w| std::cmp::Reverse(w.len()));
        let mut out = input.to_string();
        for w in sorted {
            if out.contains(&w) {
                out = out.replace(&w, "⟨key⟩");
            }
        }
        out
    }
}

/// Exactly-once idempotency registry for mutating RPC calls (matches core/api.ts onlyOnce).
pub struct OnceCache {
    seen: HashMap<String, HashMap<String, i64>>,
    max_keys: usize,
    ttl_ms: i64,
}

impl OnceCache {
    pub fn new(max_keys: usize, ttl_ms: i64) -> Self {
        Self {
            seen: HashMap::new(),
            max_keys,
            ttl_ms,
        }
    }

    /// Returns true if `(client, key)` is new (caller should execute), false if already seen.
    pub fn claim(&mut self, client: &str, key: &str, now_ms: i64) -> bool {
        let map = self.seen.entry(client.to_string()).or_default();
        map.retain(|_, ts| now_ms - *ts <= self.ttl_ms);
        if map.contains_key(key) {
            return false;
        }
        if map.len() >= self.max_keys {
            if let Some(oldest) = map.iter().min_by_key(|(_, ts)| **ts).map(|(k, _)| k.clone()) {
                map.remove(&oldest);
            }
        }
        map.insert(key.to_string(), now_ms);
        true
    }
}

pub fn new_id() -> String {
    rid(10)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn veil_redacts_longest_secret_first() {
        let mut v = SecretVeil::new();
        v.remember("tok123", 6);
        v.remember("tok123456", 6);
        assert_eq!(v.veil("err tok123456 and tok123"), "err ⟨key⟩ and ⟨key⟩");
    }

    #[test]
    fn once_cache_deduplicates_within_ttl() {
        let mut c = OnceCache::new(10, 1000);
        assert!(c.claim("c1", "k1", 100));
        assert!(!c.claim("c1", "k1", 200));
        assert!(c.claim("c1", "k1", 1200));
    }
}
