use serde::{Deserialize, Serialize};
use std::env;

pub const DEFAULT_IDLE_SECS: u64 = 180;
pub const DEFAULT_WAIT_MS: u64 = 60_000;
pub const MAX_ROUNDS: u32 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PushKind {
    Needs,
    Done,
    Test,
    Job,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushMessage {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    pub kind: PushKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<usize>,
}

/// Honor BATON_AWAY override ("0" = present, anything else = away).
pub fn env_override() -> Option<bool> {
    env::var("BATON_AWAY").ok().filter(|s| !s.is_empty()).map(|s| s == "0")
}

pub fn wait_ms() -> u64 {
    env::var("BATON_AWAY_WAIT")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_WAIT_MS)
}

/// Build a privacy-respecting push notification message (strips body completely when details=false).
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
            if kind == PushKind::Needs { "needs you" } else { "is done" }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privacy_mode_blanks_push_body() {
        let hidden = build_push_message(PushKind::Needs, Some("u1".into()), Some("Codex"), "Approve rm", "details", false, 2);
        assert_eq!(hidden.title, "Codex needs you");
        assert_eq!(hidden.body, "");
        assert_eq!(hidden.badge, Some(2));

        let shown = build_push_message(PushKind::Done, Some("u1".into()), Some("Pi"), "Done", "All tests pass", true, 0);
        assert_eq!(shown.body, "Done\nAll tests pass");
    }

    #[test]
    fn body_is_capped_at_400_chars() {
        let long = "x".repeat(600);
        let msg = build_push_message(PushKind::Done, None, None, &long, "", true, 1);
        assert_eq!(msg.body.chars().count(), 400);
    }
}
