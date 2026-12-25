//! Push notification payloads, deduplication/rate limiting and desktop notices.
//!
//! Mirrors the payload shape, service allowlist and per-session topic dedup of
//! `core/push.ts`, plus the Linux `notify-send` branch of `core/platform.ts`.
//! The Rust core keeps this module pure: real Web Push encryption and HTTPS
//! delivery are only performed through the existing `BATON_PUSH_SINK` test path.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Only these real push services may be contacted; a paired phone supplies the
/// endpoint and must not be able to make the Mac send requests anywhere.
const PUSH_HOSTS: [&str; 4] = [
    "push.apple.com",
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "notify.windows.com",
];

/// Default sliding-window push allowance per device.
pub const DEFAULT_RATE_LIMIT: usize = 30;
/// Default sliding-window duration for [`PushLimiter`], in milliseconds.
pub const DEFAULT_RATE_WINDOW_MS: i64 = 60_000;
/// Default duplicate suppression window for identical topics, in milliseconds.
pub const DEFAULT_DEDUP_MS: i64 = 15_000;
/// Linux desktop notification helper, matching `core/platform.ts`.
pub const NOTIFY_SEND: &str = "/usr/bin/notify-send";
/// Maximum lifetime of the `notify-send` child process.
pub const NOTIFY_TIMEOUT_MS: u64 = 4_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PushKind {
    Needs,
    Done,
    Test,
    Job,
}

impl PushKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PushKind::Needs => "needs",
            PushKind::Done => "done",
            PushKind::Test => "test",
            PushKind::Job => "job",
        }
    }

    /// Questions and tests ask the owner immediately; other notices wait.
    pub fn urgent(self) -> bool {
        matches!(self, PushKind::Needs | PushKind::Test)
    }

    pub fn ttl(self) -> &'static str {
        if self.urgent() {
            "86400"
        } else {
            "21600"
        }
    }

    pub fn urgency(self) -> &'static str {
        if self.urgent() {
            "high"
        } else {
            "normal"
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushMessage {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    pub kind: PushKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Subscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
}

impl Subscription {
    /// Same limits as the gateway when a phone turns notifications on.
    pub fn valid(&self) -> bool {
        push_host(&self.endpoint)
            && self.endpoint.len() <= 1000
            && !self.keys.p256dh.is_empty()
            && !self.keys.auth.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushResult {
    Sent,
    Gone,
    Failed,
}

/// Only real push services, over HTTPS, without credentials or a non-default port.
/// Mirrors `pushHost` in `core/push.ts`.
pub fn push_host(endpoint: &str) -> bool {
    let s = endpoint.trim_matches(|c| (c as u32) <= 0x20);
    if s.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Some((scheme, rest)) = s.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return false;
    }
    if authority.starts_with('[') {
        return false;
    }
    let (host_raw, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if host_raw.contains(':') || host_raw.is_empty() {
        return false;
    }
    if let Some(p) = port {
        if !p.is_empty() {
            match p.parse::<u16>() {
                Ok(443) => {}
                _ => return false,
            }
        }
    }
    let host = host_raw.to_ascii_lowercase();
    PUSH_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Collapse a notice to a stable topic per session, so a newer one replaces the
/// older one on the phone (first 32 characters of base64url(SHA-256)).
pub fn topic_for(kind: PushKind, uid: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(kind.as_str().as_bytes());
    hasher.update(b":");
    hasher.update(uid.unwrap_or("").as_bytes());
    let encoded = URL_SAFE_NO_PAD.encode(hasher.finalize());
    encoded.chars().take(32).collect()
}

pub fn topic(m: &PushMessage) -> String {
    topic_for(m.kind, m.uid.as_deref())
}

/// Build a privacy-respecting push notification message (strips body completely
/// when `details=false`). Matches `build_push_message` in `away.rs`.
pub fn build_push_message(
    kind: PushKind,
    uid: Option<String>,
    sub: Option<&str>,
    title: &str,
    body: &str,
    details: bool,
    badge: usize,
) -> PushMessage {
    let hdr = if kind == PushKind::Job {
        format!("{}: job {}", sub.unwrap_or("Machine"), body)
    } else {
        format!(
            "{} {}",
            sub.filter(|s| !s.is_empty()).unwrap_or("An agent"),
            if kind == PushKind::Needs {
                "needs you"
            } else {
                "is done"
            }
        )
    };
    let text = if !details {
        String::new()
    } else {
        let mut parts = Vec::new();
        if !title.is_empty() {
            parts.push(title);
        }
        if kind != PushKind::Job && !body.is_empty() {
            parts.push(body);
        }
        parts.join("\n").chars().take(400).collect()
    };
    PushMessage {
        title: hdr,
        body: text,
        uid,
        kind,
        badge: Some(badge),
    }
}

/// Serialize a message exactly as the push service receives it.
pub fn serialize_message(m: &PushMessage) -> String {
    serde_json::to_string(m).unwrap_or_default()
}

/// Build and serialize a push payload in one step.
pub fn push_payload(
    kind: PushKind,
    uid: Option<String>,
    sub: Option<&str>,
    title: &str,
    body: &str,
    details: bool,
    badge: usize,
) -> String {
    serialize_message(&build_push_message(
        kind, uid, sub, title, body, details, badge,
    ))
}

/// Append a message to the local sink used by tests and the demo.
fn append_sink(path: &Path, m: &PushMessage) -> bool {
    let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) else {
        return false;
    };
    let line = format!("{}\n", serialize_message(m));
    f.write_all(line.as_bytes()).is_ok()
}

/// Send a message if its endpoint is a real push service. When
/// `BATON_PUSH_SINK` is set, the payload is appended as one JSON line instead
/// of being delivered, matching `core/push.ts`.
pub fn send(sub: &Subscription, m: &PushMessage) -> PushResult {
    if !push_host(&sub.endpoint) {
        return PushResult::Failed;
    }
    if let Ok(sink) = env::var("BATON_PUSH_SINK") {
        if !sink.is_empty() {
            return if append_sink(Path::new(&sink), m) {
                PushResult::Sent
            } else {
                PushResult::Failed
            };
        }
    }
    // Encrypted Web Push transport is not implemented in the Rust core yet.
    PushResult::Failed
}

/// Sliding-window rate limiter and short-lived duplicate filter per device.
#[derive(Debug, Clone)]
pub struct PushLimiter {
    max_per_window: usize,
    window_ms: i64,
    dedup_ms: i64,
    events: HashMap<String, VecDeque<(i64, String)>>,
}

impl PushLimiter {
    pub fn new(max_per_window: usize, window_ms: i64, dedup_ms: i64) -> Self {
        Self {
            max_per_window,
            window_ms: window_ms.max(0),
            dedup_ms: dedup_ms.max(0),
            events: HashMap::new(),
        }
    }

    /// Returns true and records the event when `(key, fingerprint)` may be sent.
    /// A repeated fingerprint inside `dedup_ms` is dropped; otherwise at most
    /// `max_per_window` events are allowed inside `window_ms`.
    pub fn allow_at(&mut self, key: &str, fingerprint: &str, now_ms: i64) -> bool {
        let keep = self.window_ms.max(self.dedup_ms);
        let mut empty = false;
        let allowed = {
            let q = self.events.entry(key.to_string()).or_default();
            q.retain(|(at, _)| now_ms - *at < keep);
            let duplicate = self.dedup_ms > 0
                && q.iter()
                    .any(|(at, fp)| fp == fingerprint && now_ms - *at < self.dedup_ms);
            let count = q
                .iter()
                .filter(|(at, _)| now_ms - *at < self.window_ms)
                .count();
            if duplicate || self.max_per_window == 0 || count >= self.max_per_window {
                empty = q.is_empty();
                false
            } else {
                q.push_back((now_ms, fingerprint.to_string()));
                true
            }
        };
        if empty {
            self.events.remove(key);
        }
        allowed
    }

    pub fn allow(&mut self, key: &str, fingerprint: &str) -> bool {
        self.allow_at(key, fingerprint, now_ms())
    }

    /// Convenience wrapper using the message's per-session topic as fingerprint.
    pub fn allow_message_at(&mut self, device: &str, m: &PushMessage, now_ms: i64) -> bool {
        self.allow_at(device, &topic(m), now_ms)
    }

    pub fn allow_message(&mut self, device: &str, m: &PushMessage) -> bool {
        self.allow_message_at(device, m, now_ms())
    }

    pub fn clear(&mut self) {
        self.events.clear();
    }
}

impl Default for PushLimiter {
    fn default() -> Self {
        Self::new(DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW_MS, DEFAULT_DEDUP_MS)
    }
}

/// Small TTL cache for de-duplicating identical notifications.
#[derive(Debug, Clone)]
pub struct DedupCache {
    ttl_ms: i64,
    seen: HashMap<String, i64>,
}

impl DedupCache {
    pub fn new(ttl_ms: i64) -> Self {
        Self {
            ttl_ms: ttl_ms.max(0),
            seen: HashMap::new(),
        }
    }

    /// Returns true when `key` has not been seen within the TTL and remembers it.
    pub fn fresh_at(&mut self, key: &str, now_ms: i64) -> bool {
        self.seen.retain(|_, at| now_ms - *at < self.ttl_ms);
        if self.seen.contains_key(key) {
            return false;
        }
        self.seen.insert(key.to_string(), now_ms);
        true
    }

    pub fn fresh(&mut self, key: &str) -> bool {
        self.fresh_at(key, now_ms())
    }

    pub fn clear(&mut self) {
        self.seen.clear();
    }
}

fn normalize_controls(s: &str) -> String {
    s.chars()
        .map(|c| {
            let code = c as u32;
            if code <= 0x1f || code == 0x7f {
                ' '
            } else {
                c
            }
        })
        .collect()
}

/// Summary line for `notify-send`, including subtitle and default fallback.
pub fn desktop_summary(title: &str, subtitle: &str) -> String {
    let raw = if subtitle.is_empty() {
        title.to_string()
    } else {
        format!("{title} ({subtitle})")
    };
    let clean = normalize_controls(&raw).trim().to_string();
    if clean.is_empty() {
        "Baton".to_string()
    } else {
        clean
    }
}

/// Body escaping for `notify-send` markup, matching `core/platform.ts`.
pub fn desktop_body(body: &str) -> String {
    let escaped = body
        .replace('\0', " ")
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    if escaped.is_empty() {
        "Open Baton to see it".to_string()
    } else {
        escaped
    }
}

/// Full argument list passed to `/usr/bin/notify-send`.
pub fn notify_send_args(title: &str, body: &str, subtitle: &str) -> Vec<String> {
    vec![
        "-a".to_string(),
        "Baton".to_string(),
        "--".to_string(),
        desktop_summary(title, subtitle),
        desktop_body(body),
    ]
}

fn run_with_timeout(mut cmd: Command, timeout_ms: u64) -> bool {
    let Ok(mut child) = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// Run a specific binary as `notify-send`; exposed for tests and custom installs.
pub fn send_desktop_notification_with(
    bin: &Path,
    title: &str,
    body: &str,
    subtitle: &str,
    timeout_ms: u64,
) -> bool {
    if !bin.is_file() {
        return false;
    }
    let mut cmd = Command::new(bin);
    cmd.args(notify_send_args(title, body, subtitle));
    run_with_timeout(cmd, timeout_ms)
}

/// Send a desktop notification on Linux when `/usr/bin/notify-send` exists.
/// On other systems, or when it is missing, this is a quiet no-op.
pub fn send_desktop_notification(title: &str, body: &str, subtitle: &str) -> bool {
    if !cfg!(target_os = "linux") {
        return false;
    }
    send_desktop_notification_with(
        Path::new(NOTIFY_SEND),
        title,
        body,
        subtitle,
        NOTIFY_TIMEOUT_MS,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_host_allows_only_real_services_over_https() {
        assert!(push_host("https://push.apple.com/webpush/send/abc"));
        assert!(push_host("https://web.push.apple.com/x"));
        assert!(push_host("https://fcm.googleapis.com/fcm/send/token"));
        assert!(push_host("https://push.services.mozilla.com/"));
        assert!(push_host("https://notify.windows.com/x"));
        assert!(push_host("HTTPS://PUSH.APPLE.COM/x"));
        assert!(push_host("https://push.apple.com:443/x"));

        assert!(!push_host("http://push.apple.com/x"));
        assert!(!push_host("https://evil.example/x"));
        assert!(!push_host("https://push.apple.com.evil.example/x"));
        assert!(!push_host("https://notpush.apple.com/x"));
        assert!(!push_host("https://user@push.apple.com/x"));
        assert!(!push_host("https://user:pass@push.apple.com/x"));
        assert!(!push_host("https://push.apple.com:8443/x"));
        assert!(!push_host("https://push.apple.com./x"));
        assert!(!push_host("not a url"));
        assert!(!push_host("https://push.apple.com/a b"));
    }

    #[test]
    fn subscription_validation_matches_gateway_limits() {
        let keys = SubscriptionKeys {
            p256dh: "p".into(),
            auth: "a".into(),
        };
        let ok = Subscription {
            endpoint: "https://push.apple.com/x".into(),
            keys: keys.clone(),
        };
        assert!(ok.valid());
        let long = Subscription {
            endpoint: format!("https://push.apple.com/{}", "x".repeat(1000)),
            keys: keys.clone(),
        };
        assert!(!long.valid());
        let no_key = Subscription {
            endpoint: ok.endpoint,
            keys: SubscriptionKeys {
                p256dh: String::new(),
                auth: "a".into(),
            },
        };
        assert!(!no_key.valid());
    }

    #[test]
    fn privacy_mode_blanks_body_and_serializes_compact() {
        let hidden = build_push_message(
            PushKind::Needs,
            Some("u1".into()),
            Some("Codex"),
            "Approve rm",
            "details",
            false,
            2,
        );
        assert_eq!(hidden.title, "Codex needs you");
        assert_eq!(hidden.body, "");
        assert_eq!(hidden.badge, Some(2));
        assert_eq!(
            serialize_message(&hidden),
            r#"{"title":"Codex needs you","body":"","uid":"u1","kind":"needs","badge":2}"#
        );

        let shown = build_push_message(
            PushKind::Done,
            Some("u1".into()),
            Some("Pi"),
            "Done",
            "All tests pass",
            true,
            0,
        );
        assert_eq!(shown.body, "Done\nAll tests pass");
    }

    #[test]
    fn job_message_puts_summary_in_title_and_only_title_in_body() {
        let job = build_push_message(
            PushKind::Job,
            None,
            Some("Cluster"),
            "Train run",
            "finished",
            true,
            4,
        );
        assert_eq!(job.title, "Cluster: job finished");
        assert_eq!(job.body, "Train run");
        assert_eq!(job.badge, Some(4));
    }

    #[test]
    fn body_is_capped_at_400_chars() {
        let long = "x".repeat(600);
        let msg = build_push_message(PushKind::Done, None, None, &long, "", true, 1);
        assert_eq!(msg.body.chars().count(), 400);
    }

    #[test]
    fn kinds_set_urgency_and_ttl() {
        assert_eq!(PushKind::Needs.ttl(), "86400");
        assert_eq!(PushKind::Needs.urgency(), "high");
        assert_eq!(PushKind::Test.urgency(), "high");
        assert_eq!(PushKind::Done.ttl(), "21600");
        assert_eq!(PushKind::Job.urgency(), "normal");
    }

    #[test]
    fn topic_is_stable_short_and_scoped_to_kind_and_session() {
        let a = topic_for(PushKind::Needs, Some("u1"));
        let b = topic_for(PushKind::Needs, Some("u1"));
        let c = topic_for(PushKind::Needs, Some("u2"));
        let d = topic_for(PushKind::Done, Some("u1"));
        assert_eq!(a, b);
        assert_eq!(a.chars().count(), 32);
        assert!(a
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'));
        assert_ne!(a, c);
        assert_ne!(a, d);
        assert_eq!(topic_for(PushKind::Done, None), topic_for(PushKind::Done, Some("")));
    }

    #[test]
    fn rate_limiter_caps_window_and_drops_duplicate_topics() {
        let mut limiter = PushLimiter::new(2, 1_000, 500);
        assert!(limiter.allow_at("phone", "a", 0));
        assert!(!limiter.allow_at("phone", "a", 100)); // duplicate topic
        assert!(limiter.allow_at("phone", "b", 200));
        assert!(!limiter.allow_at("phone", "c", 300)); // window full
        assert!(limiter.allow_at("other", "c", 300)); // per-device
        assert!(limiter.allow_at("phone", "a", 1_000)); // window elapsed
        assert!(!limiter.allow_at("phone", "a", 1_001)); // new dedup window
    }

    #[test]
    fn limiter_uses_message_topic_for_dedup() {
        let mut limiter = PushLimiter::default();
        let m = build_push_message(
            PushKind::Done,
            Some("u1".into()),
            Some("Pi"),
            "Done",
            "ok",
            true,
            0,
        );
        assert!(limiter.allow_message_at("phone", &m, 10_000));
        assert!(!limiter.allow_message_at("phone", &m, 10_001));
        let other = build_push_message(
            PushKind::Done,
            Some("u2".into()),
            Some("Pi"),
            "Done",
            "ok",
            true,
            0,
        );
        assert!(limiter.allow_message_at("phone", &other, 10_002));
    }

    #[test]
    fn dedup_cache_expires_entries() {
        let mut cache = DedupCache::new(500);
        assert!(cache.fresh_at("a", 0));
        assert!(!cache.fresh_at("a", 100));
        assert!(cache.fresh_at("b", 100));
        assert!(cache.fresh_at("a", 500));
    }

    #[test]
    fn desktop_summary_sanitizes_controls_and_falls_back() {
        assert_eq!(desktop_summary("Pi", "Work"), "Pi (Work)");
        assert_eq!(desktop_summary("  Hi\x00\x1f\n", ""), "Hi");
        assert_eq!(desktop_summary("\x07\t", ""), "Baton");
    }

    #[test]
    fn desktop_body_escapes_markup_and_defaults() {
        assert_eq!(desktop_body("a & <b>\0c"), "a &amp; &lt;b&gt; c");
        assert_eq!(desktop_body(""), "Open Baton to see it");
        let args = notify_send_args("Pi", "done <ok>", "Work");
        assert_eq!(
            args,
            vec![
                "-a",
                "Baton",
                "--",
                "Pi (Work)",
                "done &lt;ok&gt;"
            ]
        );
    }

    #[test]
    fn send_writes_sink_only_for_allowed_hosts() {
        let path = env::temp_dir().join(format!(
            "baton-push-sink-test-{}-{}.jsonl",
            std::process::id(),
            now_ms()
        ));
        let msg = PushMessage {
            title: "Pi is done".into(),
            body: "ok".into(),
            uid: Some("u1".into()),
            kind: PushKind::Done,
            badge: Some(1),
        };
        let good = Subscription {
            endpoint: "https://push.apple.com/x".into(),
            keys: SubscriptionKeys {
                p256dh: "p".into(),
                auth: "a".into(),
            },
        };
        env::set_var("BATON_PUSH_SINK", &path);
        assert_eq!(send(&good, &msg), PushResult::Sent);
        let bad = Subscription {
            endpoint: "https://evil.example/x".into(),
            keys: good.keys.clone(),
        };
        assert_eq!(send(&bad, &msg), PushResult::Failed);
        env::remove_var("BATON_PUSH_SINK");
        let raw = std::fs::read_to_string(&path).unwrap_or_default();
        let _ = std::fs::remove_file(&path);
        assert_eq!(raw.lines().count(), 1);
        assert_eq!(raw.lines().next().unwrap(), serialize_message(&msg));
    }
}
