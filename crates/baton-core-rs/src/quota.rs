//! Capacity per account. AI Quota Bar is the authority: its caches, history and on-demand probe.
//! Sessions run by Baton add live readings.
//!
//! Rust port of `core/quota.ts` (plus the quota-ranking helpers from `core/advice.ts` that
//! `rank` depends on). The TypeScript module keeps its state in module-level maps and reads
//! `accounts` / `prefs` from `config.ts`; this port keeps the same state in [`QuotaStore`] so
//! it can be tested without a global singleton.

use crate::baton_env::{agent_env, home_dir};
use crate::config::{Account, Prefs, Reserve};
use crate::policy::folder_verdict;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};


// ---------------------------------------------------------------- constants
pub const POOL: &str = "Claude/GPT";
/// Below this share a window counts as used up: the next request would run into the limit.
pub const SPENT: f64 = 3.0;

const STALE_MS: i64 = 30 * 60_000;
const SAMPLE_DEDUP_MS: i64 = 3_600_000;
const PROBE_TIMEOUT_MS: u64 = 40_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowDef {
    pub label: &'static str,
    pub span: i64,
    pub scope: Option<&'static str>,
}

const W_CLAUDE_SESSION: WindowDef = WindowDef { label: "5-hour", span: 300, scope: None };
const W_CLAUDE_WEEKLY: WindowDef = WindowDef { label: "Weekly", span: 10_080, scope: None };
const W_CLAUDE_WEEKLY_FABLE: WindowDef = WindowDef {
    label: "Weekly · Fable",
    span: 10_080,
    scope: Some("Fable"),
};
const W_CODEX_SESSION: WindowDef = WindowDef { label: "5-hour", span: 300, scope: None };
const W_CODEX_WEEKLY: WindowDef = WindowDef { label: "Weekly", span: 10_080, scope: None };
const W_AG_GEMINI_5H: WindowDef = WindowDef { label: "5-hour", span: 300, scope: None };
const W_AG_GEMINI_WEEKLY: WindowDef = WindowDef { label: "Weekly", span: 10_080, scope: None };
const W_AG_CLAUDE_5H: WindowDef = WindowDef {
    label: "5-hour · Claude/GPT",
    span: 300,
    scope: Some(POOL),
};
const W_AG_CLAUDE_WEEKLY: WindowDef = WindowDef {
    label: "Weekly · Claude/GPT",
    span: 10_080,
    scope: Some(POOL),
};

/// Window definitions (`W` in `core/quota.ts`).
pub fn window_def(id: &str) -> Option<WindowDef> {
    Some(match id {
        "claude.session" => W_CLAUDE_SESSION,
        "claude.weekly" => W_CLAUDE_WEEKLY,
        "claude.weekly.fable" => W_CLAUDE_WEEKLY_FABLE,
        "codex.session" => W_CODEX_SESSION,
        "codex.weekly" => W_CODEX_WEEKLY,
        "ag-gemini.5h" => W_AG_GEMINI_5H,
        "ag-gemini.weekly" => W_AG_GEMINI_WEEKLY,
        "ag-claude.5h" => W_AG_CLAUDE_5H,
        "ag-claude.weekly" => W_AG_CLAUDE_WEEKLY,
        _ => return None,
    })
}

/// Account `quotaKey` → AI Quota Bar cache file / status-line profile (`PROFILE`).
const PROFILES: &[(&str, &str, &str)] = &[
    ("claude-pro", "claude-usage.json", "primary"),
    ("claude-pro-secondary", "claude-usage-secondary.json", "secondary"),
    ("claude-work", "claude-usage-work.json", "work"),
];

// ---------------------------------------------------------------- public data types
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub used: Option<f64>,
    pub resets_at: Option<i64>,
    pub at: i64,
    pub source: String,
    pub stale: bool,
    /// Minutes in the window (300 or 10080).
    pub span: i64,
    /// Forecast: when 100 % is reached at the current pace, if before the reset.
    pub full_at: Option<i64>,
    pub pace: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quota {
    pub account: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub windows: Vec<QuotaWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_expires: Option<i64>,
    pub overage: bool,
    pub at: i64,
    pub headroom: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveWindow {
    pub id: String,
    pub used: f64,
    pub resets_at: Option<i64>,
    pub span: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveLimits {
    pub windows: Vec<LiveWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overage: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySample {
    pub id: String,
    pub at: i64,
    pub used: Option<f64>,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReserveQuestion {
    pub key: String,
    pub title: String,
    pub text: String,
    pub until: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    pub used: f64,
    pub resets_at: Option<i64>,
    pub at: i64,
    pub source: String,
    pub span: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedReading {
    pub window: String,
    pub reading: Reading,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ClaudeCache {
    pub login_expires: Option<i64>,
    pub readings: Vec<ParsedReading>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenAiLimits {
    pub plan: Option<String>,
    pub readings: Vec<ParsedReading>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProbeWindow {
    pub id: String,
    pub remaining_fraction: Option<f64>,
    pub resets_at: Option<i64>,
    pub observed_at: Option<i64>,
    pub window_duration: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProbeSnapshot {
    pub id: String,
    pub health: String,
    pub subtitle: Option<String>,
    pub observed_at: Option<i64>,
    pub windows: Vec<ProbeWindow>,
}

// ---------------------------------------------------------------- advice.ts helpers
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutlookState {
    Ok,
    Spent,
    Kept,
    Unknown,
}

impl OutlookState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Spent => "spent",
            Self::Kept => "kept",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Outlook {
    pub state: OutlookState,
    pub week: Option<i64>,
    pub five: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ranked {
    pub account: String,
    pub verdict: String,
    pub state: OutlookState,
    pub week: Option<i64>,
    pub five: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReserveHit<'a> {
    pub w: &'a QuotaWindow,
    pub keep: f64,
}

pub fn is_week(w: &QuotaWindow) -> bool {
    w.span > 1000
}

/// The windows that limit one model. Antigravity counts its Claude and GPT models apart from
/// Gemini; Claude counts Fable twice.
pub fn limits<'a>(q: &'a Quota, model: &str) -> Vec<&'a QuotaWindow> {
    let apart = model.to_lowercase().contains("claude")
        || model.to_lowercase().contains("gpt");
    let apart = apart && q.windows.iter().any(|w| w.scope.as_deref() == Some(POOL));
    let model_lower = model.to_lowercase();
    q.windows
        .iter()
        .filter(|w| match w.scope.as_deref() {
            Some(POOL) => apart,
            Some(scope) => model_lower.contains(&scope.to_lowercase()),
            None => !apart,
        })
        .collect()
}

/// The windows that are down to what the owner keeps for their own use, the last one to reset first.
pub fn at_reserve<'a>(
    q: &'a Quota,
    keep: Option<&Reserve>,
    model: &str,
) -> Vec<ReserveHit<'a>> {
    let Some(keep) = keep else {
        return Vec::new();
    };
    let mut hits: Vec<ReserveHit<'a>> = limits(q, model)
        .into_iter()
        .map(|w| ReserveHit {
            w,
            keep: if is_week(w) { keep.week } else { keep.five },
        })
        .filter(|x| {
            x.keep > 0.0 && x.w.used.is_some_and(|u| 100.0 - u <= x.keep)
        })
        .collect();
    hits.sort_by(|a, b| {
        b.w.resets_at
            .unwrap_or(0)
            .cmp(&a.w.resets_at.unwrap_or(0))
    });
    hits
}

/// When a model can be used again: the last reset of the windows that are used up.
pub fn usable_at(q: &Quota, model: &str) -> Option<i64> {
    limits(q, model)
        .into_iter()
        .filter(|w| w.used.is_some_and(|u| 100.0 - u < SPENT))
        .filter_map(|w| w.resets_at)
        .fold(None, |t: Option<i64>, resets| Some(t.map_or(resets, |v| v.max(resets))))
}

/// An old reading still tells when a window ends, and that it was used up: use never goes down
/// before the reset.
pub fn outlook(q: &Quota, model: &str, keep: Option<&Reserve>) -> Outlook {
    let l = limits(q, model);
    let end = |week: bool| {
        l.iter()
            .find(|w| is_week(w) == week && w.resets_at.is_some())
            .and_then(|w| w.resets_at)
    };
    let spent = q.overage
        || l.iter()
            .any(|w| w.used.is_some_and(|u| 100.0 - u < SPENT));
    let state = if l.is_empty() {
        OutlookState::Unknown
    } else if spent {
        OutlookState::Spent
    } else if !at_reserve(q, keep, model).is_empty() {
        OutlookState::Kept
    } else {
        OutlookState::Ok
    };
    Outlook {
        state,
        week: end(true),
        five: end(false),
    }
}

fn tier(r: &Ranked) -> i32 {
    if r.verdict == "deny" {
        5
    } else if r.state == OutlookState::Spent {
        4
    } else if r.state == OutlookState::Kept {
        3
    } else if r.verdict == "ask" {
        2
    } else if r.state == OutlookState::Unknown {
        1
    } else {
        0
    }
}

/// Whole hours, so that two windows that end together count as equal.
fn sooner(a: Option<i64>, b: Option<i64>) -> i32 {
    if a == b {
        return 0;
    }
    let ha = (a.map(|v| v as f64).unwrap_or(1e15) / 3_600_000.0).round() as i64;
    let hb = (b.map(|v| v as f64).unwrap_or(1e15) / 3_600_000.0).round() as i64;
    (ha - hb) as i32
}

/// For sorting: what can be used and expires first comes first.
pub fn by_expiry(a: &Ranked, b: &Ranked) -> Ordering {
    tier(a)
        .cmp(&tier(b))
        .then_with(|| sooner(a.week, b.week).cmp(&0))
        .then_with(|| sooner(a.five, b.five).cmp(&0))
}

/// The window worth showing in one line: the week, unless the 5-hour window is about to stop
/// the work.
pub fn telling(l: &[QuotaWindow]) -> Option<&QuotaWindow> {
    let week = l.iter().find(|w| is_week(w));
    let five = l.iter().find(|w| !is_week(w));
    if let Some(five) = five {
        if five.used.is_some_and(|u| u >= 80.0)
            && five.used.unwrap_or(0.0) > week.and_then(|w| w.used).unwrap_or(0.0)
        {
            return Some(five);
        }
    }
    week.or(five)
}

// ---------------------------------------------------------------- provider parsers
fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        _ => None,
    }
}

fn digits(b: &[u8], start: usize, len: usize) -> Option<i64> {
    if start + len > b.len() {
        return None;
    }
    let mut v = 0i64;
    for &c in &b[start..start + len] {
        if !c.is_ascii_digit() {
            return None;
        }
        v = v * 10 + (c - b'0') as i64;
    }
    Some(v)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_date_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let year = digits(b, 0, 4)?;
    let month = digits(b, 5, 2)?;
    let day = digits(b, 8, 2)?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }

    let mut idx = 10usize;
    let mut hour = 0i64;
    let mut minute = 0i64;
    let mut second = 0i64;
    let mut millis = 0i64;
    let mut offset_min = 0i64;

    if idx < b.len() {
        if b[idx] == b'T' || b[idx] == b't' || b[idx] == b' ' {
            idx += 1;
        } else {
            return None;
        }
        hour = digits(b, idx, 2)?;
        idx += 2;
        if idx >= b.len() || b[idx] != b':' {
            return None;
        }
        idx += 1;
        minute = digits(b, idx, 2)?;
        idx += 2;
        if idx < b.len() && b[idx] == b':' {
            idx += 1;
            second = digits(b, idx, 2)?;
            idx += 2;
            if idx < b.len() && b[idx] == b'.' {
                idx += 1;
                let start = idx;
                while idx < b.len() && b[idx].is_ascii_digit() {
                    idx += 1;
                }
                if idx == start {
                    return None;
                }
                let frac = &b[start..idx];
                let mut ms = 0i64;
                let mut mult = 100i64;
                for &c in frac.iter().take(3) {
                    ms += (c - b'0') as i64 * mult;
                    mult /= 10;
                }
                millis = ms;
            }
        }
        if idx < b.len() {
            let c = b[idx];
            if c == b'Z' || c == b'z' {
                idx += 1;
            } else if c == b'+' || c == b'-' {
                let sign = if c == b'+' { 1i64 } else { -1i64 };
                idx += 1;
                let oh = digits(b, idx, 2)?;
                idx += 2;
                let om = if idx < b.len() {
                    if b[idx] == b':' {
                        idx += 1;
                    }
                    let v = digits(b, idx, 2)?;
                    idx += 2;
                    v
                } else {
                    0
                };
                offset_min = sign * (oh * 60 + om);
            } else {
                return None;
            }
        }
        if idx != b.len() {
            return None;
        }
        if hour > 23 || minute > 59 || second > 59 {
            return None;
        }
    }

    let days = days_from_civil(year, month, day);
    let secs = days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?
        .checked_sub(offset_min * 60)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

/// Same conversion as `t(s)` in `core/quota.ts`: numeric timestamps below 1e11 are seconds,
/// strings are parsed as dates, and missing/invalid/zero values become `None`.
pub fn parse_timestamp(v: &Value) -> Option<i64> {
    match v {
        Value::Null => None,
        Value::Number(n) => {
            let x = n.as_f64()?;
            if x < 1e11 {
                Some((x * 1000.0) as i64)
            } else {
                Some(x as i64)
            }
        }
        Value::String(s) => parse_date_ms(s).filter(|&ms| ms != 0),
        _ => None,
    }
}

fn parse_timestamp_opt(v: Option<&Value>) -> Option<i64> {
    parse_timestamp(v.unwrap_or(&Value::Null))
}

fn reading(window: &str, used: f64, resets_at: Option<i64>, at: i64, source: &str, span: i64) -> ParsedReading {
    ParsedReading {
        window: window.to_string(),
        reading: Reading {
            used,
            resets_at,
            at,
            source: source.to_string(),
            span,
        },
    }
}

/// Parse `claude-usage*.json` (AI Quota Bar cache).
pub fn parse_claude_cache(raw: &str) -> Option<ClaudeCache> {
    let j: Value = serde_json::from_str(raw).ok()?;
    if j.is_null() || j == Value::Bool(false) {
        return None;
    }
    let login_expires = parse_timestamp_opt(j.get("credentialExpiresAt"));
    let at = parse_timestamp_opt(j.get("capturedAt")).unwrap_or(0);
    let mut readings = Vec::new();
    if let Some(windows) = j.get("windows").and_then(Value::as_array) {
        for w in windows {
            let Some(id) = w.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(def) = window_def(id) else {
                continue;
            };
            let frac_val = w.get("remainingFraction").unwrap_or(&Value::Null);
            if frac_val.is_null() {
                continue;
            }
            let Some(frac) = num(frac_val) else {
                continue;
            };
            readings.push(reading(
                id,
                (1.0 - frac) * 100.0,
                parse_timestamp_opt(w.get("resetsAt")),
                at,
                "AI Quota Bar",
                def.span,
            ));
        }
    }
    Some(ClaudeCache {
        login_expires,
        readings,
    })
}

/// Parse one status-line JSON file (`statusline/<line>.json`).
pub fn parse_claude_statusline(raw: &str, profile: &str) -> Vec<ParsedReading> {
    let Ok(j) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    if j.is_null() {
        return Vec::new();
    }
    if j.get("profile").and_then(Value::as_str) != Some(profile) {
        return Vec::new();
    }
    let at = parse_timestamp_opt(j.get("written_at")).unwrap_or(0);
    let mut readings = Vec::new();
    for (key, target) in [
        ("five_hour", "claude.session"),
        ("seven_day", "claude.weekly"),
    ] {
        let Some(w) = j.get(key) else {
            continue;
        };
        let used_val = w.get("used_percentage").unwrap_or(&Value::Null);
        if used_val.is_null() {
            continue;
        }
        let Some(used) = num(used_val) else {
            continue;
        };
        let span = window_def(target).map(|d| d.span).unwrap_or(300);
        readings.push(reading(
            target,
            used,
            parse_timestamp_opt(w.get("resets_at")),
            at,
            "Claude Code status line",
            span,
        ));
    }
    readings
}

/// Parse `openai-rate-limits.json`.
pub fn parse_openai_rate_limits(raw: &str) -> Option<OpenAiLimits> {
    let j: Value = serde_json::from_str(raw).ok()?;
    if j.is_null() || j == Value::Bool(false) {
        return None;
    }
    let plan = j
        .get("planType")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|pt| {
            let mut chars = pt.chars();
            let first = chars
                .next()
                .map(|c| c.to_uppercase().collect::<String>())
                .unwrap_or_default();
            format!("ChatGPT {first}{}", chars.as_str())
        });
    let at = parse_timestamp_opt(j.get("capturedAt")).unwrap_or(0);
    let mut readings = Vec::new();
    for (key, target) in [
        ("primary", "codex.session"),
        ("secondary", "codex.weekly"),
    ] {
        let Some(w) = j.get(key) else {
            continue;
        };
        let used_val = w.get("usedPercent").unwrap_or(&Value::Null);
        if used_val.is_null() {
            continue;
        }
        let Some(used) = num(used_val) else {
            continue;
        };
        let def = window_def(target)?;
        let span = w
            .get("windowDurationMins")
            .and_then(num)
            .filter(|v| *v != 0.0)
            .map(|v| v as i64)
            .unwrap_or(def.span);
        readings.push(reading(
            target,
            used,
            parse_timestamp_opt(w.get("resetsAt")),
            at,
            "AI Quota Bar",
            span,
        ));
    }
    Some(OpenAiLimits { plan, readings })
}

/// Parse `~/.local/share/opencode/antigravity/state.json`.
pub fn parse_antigravity_state(raw: &str) -> Vec<ParsedReading> {
    let Ok(j) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(pools) = j.get("pools").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut readings = Vec::new();
    for (pool, p) in pools {
        let at = match p.get("observedAt") {
            Some(Value::Number(n)) => n.as_f64().map(|v| v as i64),
            Some(v @ Value::String(_)) => parse_timestamp(v),
            _ => None,
        }
        .unwrap_or(0);
        let Some(buckets) = p.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for b in buckets {
            let Some(window) = b.get("window").and_then(Value::as_str) else {
                continue;
            };
            let id = format!("{pool}.{window}");
            let Some(def) = window_def(&id) else {
                continue;
            };
            let rem_val = b.get("remaining").unwrap_or(&Value::Null);
            if rem_val.is_null() {
                continue;
            }
            let Some(rem) = num(rem_val) else {
                continue;
            };
            readings.push(reading(
                &id,
                (1.0 - rem) * 100.0,
                parse_timestamp_opt(b.get("resetAt")),
                at,
                "Antigravity usage poll",
                def.span,
            ));
        }
    }
    readings
}

/// Parse the JSON printed by `AIQuotaBar --probe`.
pub fn parse_probe_output(raw: &str) -> Option<Vec<ProbeSnapshot>> {
    let idx = raw.find('{')?;
    let j: Value = serde_json::from_str(&raw[idx..]).ok()?;
    if j.is_null() {
        return None;
    }
    let Some(snapshots) = j.get("snapshots").and_then(Value::as_array) else {
        return Some(Vec::new());
    };
    let mut out = Vec::new();
    for s in snapshots {
        if !s.is_object() {
            continue;
        }
        let Some(id) = s.get("id").and_then(Value::as_str) else {
            continue;
        };
        let health = s
            .get("health")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let subtitle = s
            .get("subtitle")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let observed_at = parse_timestamp_opt(s.get("observedAt"));
        let mut windows = Vec::new();
        if let Some(ws) = s.get("windows").and_then(Value::as_array) {
            for w in ws {
                let Some(wid) = w.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let remaining_fraction = w
                    .get("remainingFraction")
                    .filter(|v| !v.is_null())
                    .and_then(num);
                windows.push(ProbeWindow {
                    id: wid.to_string(),
                    remaining_fraction,
                    resets_at: parse_timestamp_opt(w.get("resetsAt")),
                    observed_at: parse_timestamp_opt(w.get("observedAt")),
                    window_duration: w.get("windowDuration").and_then(num),
                });
            }
        }
        out.push(ProbeSnapshot {
            id: id.to_string(),
            health,
            subtitle,
            observed_at,
            windows,
        });
    }
    Some(out)
}

// ---------------------------------------------------------------- store
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotaPaths {
    pub home: PathBuf,
    pub quota_bar_app: PathBuf,
    pub quota_bar_data: PathBuf,
}

impl QuotaPaths {
    pub fn for_home(home: impl Into<PathBuf>) -> Self {
        let home = home.into();
        let quota_bar_app = home.join("Applications/AIQuotaBar.app");
        let quota_bar_data = home.join("Library/Application Support/AIQuotaBar");
        Self {
            home,
            quota_bar_app,
            quota_bar_data,
        }
    }
}

impl Default for QuotaPaths {
    fn default() -> Self {
        Self::for_home(home_dir())
    }
}

#[derive(Debug, Clone, Default)]
struct Extra {
    plan: Option<String>,
    login_expires: Option<i64>,
    overage: Option<i64>,
    #[allow(dead_code)]
    note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Yes {
    acc: String,
    window: String,
    end: i64,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The quota store (`data`, `extra`, `seen` and the SQLite sample/kv tables in `core/quota.ts`).
pub struct QuotaStore {
    db: Connection,
    accounts: Vec<Account>,
    prefs: Prefs,
    paths: QuotaPaths,
    data: std::collections::HashMap<String, std::collections::BTreeMap<String, Reading>>,
    extra: std::collections::HashMap<String, Extra>,
    seen: std::collections::HashMap<PathBuf, u128>,
    now_override: Option<i64>,
    default_models: std::collections::HashMap<String, String>,
    listener: Option<Box<dyn Fn(&[Quota]) + Send>>,
}

impl QuotaStore {
    pub fn new(db: Connection, accounts: Vec<Account>, prefs: Prefs, paths: QuotaPaths) -> Self {
        let store = Self {
            db,
            accounts,
            prefs,
            paths,
            data: std::collections::HashMap::new(),
            extra: std::collections::HashMap::new(),
            seen: std::collections::HashMap::new(),
            now_override: None,
            default_models: std::collections::HashMap::new(),
            listener: None,
        };
        let _ = store.ensure_schema();
        store
    }

    pub fn with_home(
        db: Connection,
        accounts: Vec<Account>,
        prefs: Prefs,
        home: impl Into<PathBuf>,
    ) -> Self {
        Self::new(db, accounts, prefs, QuotaPaths::for_home(home))
    }

    pub fn ensure_schema(&self) -> rusqlite::Result<()> {
        self.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS quota_samples(
                account TEXT, window TEXT, at INTEGER, used REAL, resetsAt INTEGER,
                PRIMARY KEY(account,window,at)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);",
        )
    }

    pub fn connection(&self) -> &Connection {
        &self.db
    }

    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.db
    }

    pub fn accounts(&self) -> &[Account] {
        &self.accounts
    }

    pub fn prefs(&self) -> &Prefs {
        &self.prefs
    }

    pub fn paths(&self) -> &QuotaPaths {
        &self.paths
    }

    pub fn set_accounts(&mut self, accounts: Vec<Account>) {
        self.accounts = accounts;
    }

    pub fn set_prefs(&mut self, prefs: Prefs) {
        self.prefs = prefs;
    }

    pub fn set_clock(&mut self, now: Option<i64>) {
        self.now_override = now;
    }

    pub fn now(&self) -> i64 {
        self.now_override.unwrap_or_else(now_ms)
    }

    pub fn set_default_model(&mut self, account: &str, model: impl Into<String>) {
        self.default_models
            .insert(account.to_string(), model.into());
    }

    pub fn set_listener<F>(&mut self, f: F)
    where
        F: Fn(&[Quota]) + Send + 'static,
    {
        self.listener = Some(Box::new(f));
    }

    fn by_key(&self, key: &str) -> Option<&Account> {
        self.accounts
            .iter()
            .find(|a| a.quota_key.as_deref() == Some(key))
    }

    fn account(&self, id: &str) -> Option<&Account> {
        self.accounts.iter().find(|a| a.id == id)
    }

    fn extra_mut(&mut self, id: &str) -> &mut Extra {
        self.extra.entry(id.to_string()).or_default()
    }

    fn extra(&self, id: &str) -> Option<&Extra> {
        self.extra.get(id)
    }

    fn changed(&mut self, path: &Path) -> bool {
        let Ok(meta) = fs::metadata(path) else {
            return false;
        };
        let Ok(modified) = meta.modified() else {
            return false;
        };
        let Ok(dur) = modified.duration_since(UNIX_EPOCH) else {
            return false;
        };
        let mtime = dur.as_nanos();
        if self.seen.get(path) == Some(&mtime) {
            return false;
        }
        self.seen.insert(path.to_path_buf(), mtime);
        true
    }

    fn put(&mut self, acc: &str, win: &str, r: Reading) -> bool {
        let map = self.data.entry(acc.to_string()).or_default();
        let old = map.get(win).cloned();
        if let Some(o) = &old {
            if o.at >= r.at {
                return false;
            }
        }
        map.insert(win.to_string(), r.clone());
        let sample = match &old {
            None => true,
            Some(o) => {
                (o.used - r.used).abs() >= 0.5
                    || o.resets_at != r.resets_at
                    || r.at - o.at > SAMPLE_DEDUP_MS
            }
        };
        if sample {
            let _ = self.db.execute(
                "INSERT OR IGNORE INTO quota_samples VALUES(?1,?2,?3,?4,?5)",
                params![acc, win, r.at, r.used, r.resets_at],
            );
        }
        true
    }

    fn import_history(&self, acc: &str, path: &Path) {
        let Ok(s) = fs::read_to_string(path) else {
            return;
        };
        let now = self.now();
        let last: i64 = self
            .db
            .query_row(
                "SELECT max(at) FROM quota_samples WHERE account=?1",
                params![acc],
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()
            .ok()
            .flatten()
            .flatten()
            .unwrap_or(0);
        let first: bool = self
            .db
            .query_row(
                "SELECT 1 FROM quota_samples WHERE account=?1 AND at<?2 LIMIT 1",
                params![acc, now - 86_400_000],
                |_| Ok(true),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(false);
        let result = (|| -> rusqlite::Result<()> {
            let tx = self.db.unchecked_transaction()?;
            for l in s.split('\n') {
                if l.is_empty() {
                    continue;
                }
                let Ok(j) = serde_json::from_str::<Value>(l) else {
                    continue;
                };
                let Some(at) = parse_timestamp_opt(j.get("at")) else {
                    continue;
                };
                if !(first || at > last - SAMPLE_DEDUP_MS) {
                    continue;
                }
                let Some(windows) = j.get("windows").and_then(Value::as_array) else {
                    continue;
                };
                for w in windows {
                    let Some(id) = w.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    if window_def(id).is_none() {
                        continue;
                    }
                    let used = w.get("used_pct").and_then(num);
                    let resets = parse_timestamp_opt(w.get("resets_at"));
                    tx.execute(
                        "INSERT OR IGNORE INTO quota_samples VALUES(?1,?2,?3,?4,?5)",
                        params![acc, id, at, used, resets],
                    )?;
                }
            }
            tx.commit()
        })();
        let _ = result;
    }

    /// Read AI Quota Bar caches, Claude status lines, history and Antigravity's state file.
    /// Returns true when any live reading changed.
    pub fn read_caches(&mut self) -> bool {
        let mut ch = false;
        for (key, cache, line) in PROFILES {
            let Some(acc_id) = self
                .accounts
                .iter()
                .find(|a| a.quota_key.as_deref() == Some(*key))
                .map(|a| a.id.clone())
            else {
                continue;
            };
            let c = self.paths.quota_bar_data.join(cache);
            let s = self
                .paths
                .quota_bar_data
                .join("statusline")
                .join(format!("{line}.json"));
            if self.changed(&c) {
                if let Ok(raw) = fs::read_to_string(&c) {
                    if let Some(parsed) = parse_claude_cache(&raw) {
                        self.extra_mut(&acc_id).login_expires = parsed.login_expires;
                        for pr in parsed.readings {
                            if self.put(&acc_id, &pr.window, pr.reading) {
                                ch = true;
                            }
                        }
                    }
                }
            }
            if self.changed(&s) {
                if let Ok(raw) = fs::read_to_string(&s) {
                    for pr in parse_claude_statusline(&raw, line) {
                        if self.put(&acc_id, &pr.window, pr.reading) {
                            ch = true;
                        }
                    }
                }
            }
            let h = self
                .paths
                .quota_bar_data
                .join("history")
                .join(format!("claude-{line}.jsonl"));
            if self.changed(&h) {
                self.import_history(&acc_id, &h);
            }
        }

        let openai_id = self.by_key("openai").map(|a| a.id.clone());
        if let Some(acc_id) = openai_id {
            let op = self.paths.quota_bar_data.join("openai-rate-limits.json");
            if self.changed(&op) {
                if let Ok(raw) = fs::read_to_string(&op) {
                    if let Some(parsed) = parse_openai_rate_limits(&raw) {
                        self.extra_mut(&acc_id).plan = parsed.plan;
                        for pr in parsed.readings {
                            if self.put(&acc_id, &pr.window, pr.reading) {
                                ch = true;
                            }
                        }
                    }
                }
            }
        }

        let ag_id = self.by_key("antigravity").map(|a| a.id.clone());
        if let Some(acc_id) = ag_id {
            let gp = self
                .paths
                .home
                .join(".local/share/opencode/antigravity/state.json");
            if self.changed(&gp) {
                if let Ok(raw) = fs::read_to_string(&gp) {
                    for pr in parse_antigravity_state(&raw) {
                        if self.put(&acc_id, &pr.window, pr.reading) {
                            ch = true;
                        }
                    }
                }
            }
        }

        if ch {
            self.publish();
        }
        ch
    }

    /// Add a live reading from a running session (or end an overage stop).
    pub fn live(&mut self, acc: &str, l: &LiveLimits) -> bool {
        let mut ch = false;
        if let Some(overage) = l.overage {
            let ends: Vec<i64> = l
                .windows
                .iter()
                .filter(|w| w.used >= 99.0 && w.resets_at.is_some_and(|v| v != 0))
                .filter_map(|w| w.resets_at)
                .collect();
            let until = if overage {
                if ends.is_empty() {
                    self.now() + 5 * 3_600_000
                } else {
                    *ends.iter().max().unwrap()
                }
            } else {
                0
            };
            let prev = self.extra(acc).and_then(|e| e.overage).unwrap_or(0);
            ch = (prev != 0) != (until != 0);
            self.extra_mut(acc).overage = Some(until);
        }
        let at = self.now();
        for w in &l.windows {
            if self.put(
                acc,
                &w.id,
                Reading {
                    used: w.used,
                    resets_at: w.resets_at,
                    at,
                    source: "Live session".into(),
                    span: w.span,
                },
            ) {
                ch = true;
            }
        }
        if ch {
            self.publish();
        }
        ch
    }

    /// Pace from the samples of the current window instance; used only when it is a real trend.
    fn pace(&self, acc: &str, id: &str, r: &Reading) -> (Option<f64>, Option<i64>) {
        let Some(resets_at) = r.resets_at else {
            return (None, None);
        };
        let back = if r.span <= 300 {
            75 * 60_000
        } else {
            30 * 3_600_000
        };
        let Ok(mut stmt) = self.db.prepare(
            "SELECT at,used FROM quota_samples WHERE account=?1 AND window=?2 AND at>?3 AND abs(coalesce(resetsAt,0)-?4)<900000 ORDER BY at",
        ) else {
            return (None, None);
        };
        let rows: Vec<(i64, f64)> = stmt
            .query_map(params![acc, id, self.now() - back, resets_at], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, f64>(1)?))
            })
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect();
        if rows.len() < 2 {
            return (None, None);
        }
        let mut i = 0usize;
        for k in 1..rows.len() {
            if rows[k].1 < rows[k - 1].1 - 1.0 {
                i = k;
            }
        }
        let dt = (r.at - rows[i].0) as f64 / 3_600_000.0;
        let d = r.used - rows[i].1;
        if dt < if r.span <= 300 { 0.15 } else { 2.0 } || d < 1.0 {
            return (if d < 1.0 { Some(0.0) } else { None }, None);
        }
        let p = d / dt;
        let f = r.at as f64 + ((100.0 - r.used) / p) * 3_600_000.0;
        let full_at = if f < resets_at as f64 {
            Some(f.round() as i64)
        } else {
            None
        };
        (Some(p), full_at)
    }

    pub fn quotas(&self) -> Vec<Quota> {
        let now = self.now();
        self.accounts
            .iter()
            .filter(|a| a.enabled && a.installed.unwrap_or(false))
            .map(|a| {
                let e = self.extra(&a.id).cloned().unwrap_or_default();
                let mut ws: Vec<QuotaWindow> = self
                    .data
                    .get(&a.id)
                    .map(|m| {
                        m.iter()
                            .map(|(id, r)| {
                                let past = r.resets_at.is_some_and(|t| t <= now);
                                let stale = now - r.at > STALE_MS;
                                let (pace, full_at) = if past || stale {
                                    (None, None)
                                } else {
                                    self.pace(&a.id, id, r)
                                };
                                let def = window_def(id);
                                QuotaWindow {
                                    id: id.clone(),
                                    label: def.map(|d| d.label.to_string()).unwrap_or_else(|| id.clone()),
                                    scope: def.and_then(|d| d.scope.map(String::from)),
                                    span: r.span,
                                    used: if past { None } else { Some(r.used) },
                                    resets_at: if past { None } else { r.resets_at },
                                    at: r.at,
                                    source: r.source.clone(),
                                    stale: stale || past,
                                    pace,
                                    full_at,
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                ws.sort_by(|p, q| {
                    let ps = p.scope.is_some() as i32;
                    let qs = q.scope.is_some() as i32;
                    ps.cmp(&qs).then_with(|| p.span.cmp(&q.span))
                });
                // Stale readings stay visible but decide nothing: not "best now", not
                // "limit reached", not a scheduled start.
                let mut best: Option<&QuotaWindow> = None;
                for w in &ws {
                    if w.scope.is_some() || w.used.is_none() || w.stale {
                        continue;
                    }
                    if best.is_none_or(|b| w.used.unwrap() > b.used.unwrap()) {
                        best = Some(w);
                    }
                }
                let b = best;
                Quota {
                    account: a.id.clone(),
                    plan: e.plan,
                    windows: ws.clone(),
                    login_expires: e.login_expires,
                    overage: e.overage.unwrap_or(0) > now,
                    at: ws.iter().map(|w| w.at).max().unwrap_or(0).max(0),
                    headroom: b.map(|b| (100.0 - b.used.unwrap()).max(0.0)),
                    binding: b.map(|b| b.id.clone()),
                    note: if !ws.is_empty() {
                        None
                    } else if a.history.as_deref() == Some("opencode-db") {
                        Some("Uses the subscriptions and API keys configured in OpenCode".into())
                    } else {
                        Some("No reading yet".into())
                    },
                }
            })
            .collect()
    }

    pub fn quota_of(&self, id: &str) -> Option<Quota> {
        self.quotas().into_iter().find(|q| q.account == id)
    }

    /// Publish the current quota list to the listener (the TypeScript version debounces 150 ms
    /// and also calls `guardReserve` for each configured account's reserve).
    pub fn publish(&self) -> Vec<Quota> {
        let list = self.quotas();
        if let Some(f) = &self.listener {
            f(&list);
        }
        list
    }

    // ------------------------------------------------------------ the owner's reserve
    fn kv_get(&self, k: &str) -> Option<Value> {
        let v: Option<String> = self
            .db
            .query_row("SELECT v FROM kv WHERE k=?1", params![k], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        v.and_then(|s| serde_json::from_str::<Value>(&s).ok())
    }

    fn kv_set(&self, k: &str, v: &Value) {
        if let Ok(s) = serde_json::to_string(v) {
            let _ = self.db.execute(
                "INSERT INTO kv(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                params![k, s],
            );
        }
    }

    fn yeses(&self) -> Vec<Yes> {
        let now = self.now();
        let Some(Value::Array(arr)) = self.kv_get("lifted") else {
            return Vec::new();
        };
        arr.iter()
            .filter_map(|item| {
                let a = item.as_array()?;
                if a.len() < 3 {
                    return None;
                }
                let acc = a[0].as_str()?.to_string();
                let window = a[1].as_str()?.to_string();
                let end = match &a[2] {
                    Value::Null => 0,
                    Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64))?,
                    Value::String(s) => s.parse::<i64>().ok()?,
                    _ => return None,
                };
                Some(Yes { acc, window, end })
            })
            .filter(|y| y.end == 0 || y.end > now - 3_600_000)
            .collect()
    }

    fn said(&self, acc: &str, w: &QuotaWindow) -> bool {
        let resets = w.resets_at.unwrap_or(0);
        self.yeses().iter().any(|y| {
            y.acc == acc && y.window == w.id && (y.end - resets).abs() < 3_600_000
        })
    }

    /// What the owner keeps for their own use and has not released for this window. Each entry
    /// is a question with its key.
    pub fn reserved(&self, acc: &str, model: Option<&str>) -> Vec<ReserveQuestion> {
        let Some(keep) = self.prefs.reserve.get(acc) else {
            return Vec::new();
        };
        let Some(q) = self.quota_of(acc) else {
            return Vec::new();
        };
        let label = self
            .account(acc)
            .map(|a| a.label.clone())
            .unwrap_or_default();
        at_reserve(&q, Some(keep), model.unwrap_or(""))
            .into_iter()
            .filter(|hit| !self.said(acc, hit.w))
            .map(|hit| {
                let used = hit.w.used.unwrap_or(0.0);
                let left = (100.0 - used).round().max(0.0);
                let period = if hit.w.span > 1000 {
                    "week"
                } else {
                    "5-hour window"
                };
                ReserveQuestion {
                    key: format!("reserve:{}|{}|{}", acc, hit.w.id, hit.w.resets_at.unwrap_or(0)),
                    title: "Use your reserve?".into(),
                    text: format!(
                        "{label} has {left}% of its {period} left, and you keep {}% for yourself. A yes holds until the window resets.",
                        hit.keep
                    ),
                    until: hit.w.resets_at,
                }
            })
            .collect()
    }

    pub fn lift(&mut self, keys: &[String]) {
        let add: Vec<Yes> = keys.iter().filter_map(|k| parse_lift_key(k)).collect();
        if add.is_empty() {
            return;
        }
        let mut all = self.yeses();
        all.extend(add);
        if all.len() > 40 {
            all = all[all.len() - 40..].to_vec();
        }
        let v = Value::Array(
            all.iter()
                .map(|y| json!([y.acc, y.window, y.end]))
                .collect(),
        );
        self.kv_set("lifted", &v);
    }

    /// Raw quota samples in the last `hours` hours.
    pub fn quota_history(&self, acc: &str, hours: i64) -> Vec<HistorySample> {
        let Ok(mut stmt) = self.db.prepare(
            "SELECT window,at,used,resetsAt FROM quota_samples WHERE account=?1 AND at>?2 ORDER BY at",
        ) else {
            return Vec::new();
        };
        stmt.query_map(
            params![acc, self.now() - hours * 3_600_000],
            |r| {
                Ok(HistorySample {
                    id: r.get::<_, String>(0)?,
                    at: r.get::<_, i64>(1)?,
                    used: r.get::<_, Option<f64>>(2)?,
                    resets_at: r.get::<_, Option<i64>>(3)?,
                })
            },
        )
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .collect()
    }

    pub fn history(&self, acc: &str, hours: Option<i64>) -> Vec<HistorySample> {
        self.quota_history(acc, hours.unwrap_or(24 * 7))
    }

    fn resolve_probe_account(&self, snapshot_id: &str) -> Option<String> {
        if let Some(a) = self.by_key(snapshot_id) {
            return Some(a.id.clone());
        }
        if snapshot_id.starts_with("antigravity") {
            return self.by_key("antigravity").map(|a| a.id.clone());
        }
        None
    }

    /// Zero-inference refresh of every provider through AI Quota Bar's own acceptance probe.
    pub fn probe(&mut self) -> bool {
        let bin = self
            .paths
            .quota_bar_app
            .join("Contents/MacOS/AIQuotaBar");
        if !bin.exists() {
            return self.read_caches();
        }
        let Some(out) = run_probe(&bin, Duration::from_millis(PROBE_TIMEOUT_MS)) else {
            return self.read_caches();
        };
        let Some(snapshots) = parse_probe_output(&out) else {
            return self.read_caches();
        };
        for s in snapshots {
            let Some(acc_id) = self.resolve_probe_account(&s.id) else {
                continue;
            };
            if s.health != "ok" {
                continue;
            }
            if let Some(sub) = &s.subtitle {
                if !sub.is_empty() && !s.id.starts_with("antigravity") {
                    self.extra_mut(&acc_id).plan = Some(sub.clone());
                }
            }
            for w in s.windows {
                let id = w
                    .id
                    .replace("openai.codex.primary", "codex.session")
                    .replace("openai.codex.secondary", "codex.weekly");
                let Some(def) = window_def(&id) else {
                    continue;
                };
                let Some(frac) = w.remaining_fraction else {
                    continue;
                };
                let at = w
                    .observed_at
                    .filter(|&v| v != 0)
                    .or(s.observed_at)
                    .unwrap_or(0);
                let span = match w.window_duration {
                    Some(d) if d != 0.0 && d.is_finite() => (d / 60.0) as i64,
                    _ => def.span,
                };
                self.put(
                    &acc_id,
                    &id,
                    Reading {
                        used: (1.0 - frac) * 100.0,
                        resets_at: w.resets_at,
                        at,
                        source: "AI Quota Bar".into(),
                        span,
                    },
                );
            }
        }
        self.publish();
        true
    }

    pub fn refresh_quota(&mut self) -> bool {
        self.probe()
    }

    /// Accounts in the order in which to use them for this folder: see `advice.ts`.
    pub fn rank(&self, cwd: &str) -> Vec<Ranked> {
        let mut out: Vec<Ranked> = self
            .quotas()
            .into_iter()
            .filter_map(|q| {
                let a = self.account(&q.account)?;
                let verdict = match folder_verdict(a, &self.prefs, Path::new(cwd)) {
                    crate::policy::FolderVerdict::Ok => "ok",
                    crate::policy::FolderVerdict::Ask => "ask",
                    crate::policy::FolderVerdict::Deny => "deny",
                }
                .to_string();
                let usual = self
                    .default_models
                    .get(&a.id)
                    .cloned()
                    .unwrap_or_default();
                let model = self
                    .prefs
                    .defaults
                    .get(&a.id)
                    .and_then(|d| d.model.clone())
                    .filter(|m| !m.is_empty())
                    .unwrap_or(usual);
                let keep = self.prefs.reserve.get(&a.id);
                let o = outlook(&q, &model, keep);
                Some(Ranked {
                    account: a.id.clone(),
                    verdict,
                    state: o.state,
                    week: o.week,
                    five: o.five,
                })
            })
            .collect();
        out.sort_by(by_expiry);
        out
    }

    pub fn begin_quota(&mut self) -> bool {
        let _ = self.ensure_schema();
        let _ = self.db.execute(
            "DELETE FROM quota_samples WHERE at<?1",
            params![self.now() - 60 * 86_400_000],
        );
        self.read_caches()
    }
}

fn parse_lift_key(k: &str) -> Option<Yes> {
    let rest = k.strip_prefix("reserve:")?;
    let (acc, rest) = rest.split_once('|')?;
    if acc.is_empty() || acc.contains('|') {
        return None;
    }
    let (window, end) = rest.split_once('|')?;
    if window.is_empty() || window.contains('|') || end.is_empty() {
        return None;
    }
    if !end.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(Yes {
        acc: acc.to_string(),
        window: window.to_string(),
        end: end.parse::<i64>().ok()?,
    })
}

fn run_probe(bin: &Path, timeout: Duration) -> Option<String> {
    let clean_env = agent_env(&[], None);
    let mut child = Command::new(bin)
        .arg("--probe")
        .env_clear()
        .envs(clean_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let buf = rx
                    .recv_timeout(Duration::from_millis(1500))
                    .unwrap_or_default();
                return Some(String::from_utf8_lossy(&buf).into_owned());
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

// ---------------------------------------------------------------- free-function mirrors
pub fn read_caches(store: &mut QuotaStore) -> bool {
    store.read_caches()
}

pub fn live(store: &mut QuotaStore, acc: &str, l: &LiveLimits) -> bool {
    store.live(acc, l)
}

pub fn quotas(store: &QuotaStore) -> Vec<Quota> {
    store.quotas()
}

pub fn quota_of(store: &QuotaStore, id: &str) -> Option<Quota> {
    store.quota_of(id)
}

pub fn publish(store: &QuotaStore) -> Vec<Quota> {
    store.publish()
}

pub fn reserved(store: &QuotaStore, acc: &str, model: Option<&str>) -> Vec<ReserveQuestion> {
    store.reserved(acc, model)
}

pub fn lift(store: &mut QuotaStore, keys: &[String]) {
    store.lift(keys)
}

pub fn history(store: &QuotaStore, acc: &str, hours: Option<i64>) -> Vec<HistorySample> {
    store.history(acc, hours)
}

pub fn quota_history(store: &QuotaStore, acc: &str, hours: i64) -> Vec<HistorySample> {
    store.quota_history(acc, hours)
}

pub fn refresh_quota(store: &mut QuotaStore) -> bool {
    store.refresh_quota()
}

pub fn probe(store: &mut QuotaStore) -> bool {
    store.probe()
}

pub fn rank(store: &QuotaStore, cwd: &str) -> Vec<Ranked> {
    store.rank(cwd)
}

pub fn begin_quota(store: &mut QuotaStore) -> bool {
    store.begin_quota()
}

// ---------------------------------------------------------------- tests
#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{default_accounts, AccountDefault, Reserve};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use std::sync::{Arc, Mutex};

    static TEMP_ID: AtomicUsize = AtomicUsize::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            let n = TEMP_ID.fetch_add(1, AtomicOrdering::SeqCst);
            let p = std::env::temp_dir().join(format!(
                "baton-quota-{}-{}-{}",
                name,
                std::process::id(),
                n
            ));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn accounts_installed(ids: &[&str]) -> Vec<Account> {
        let mut all = default_accounts();
        for a in &mut all {
            if ids.contains(&a.id.as_str()) {
                a.installed = Some(true);
                a.enabled = true;
            } else {
                a.enabled = false;
            }
        }
        all
    }

    fn store_with(accounts: Vec<Account>, prefs: Prefs, home: &Path, now: i64) -> QuotaStore {
        let mut s = QuotaStore::with_home(
            Connection::open_in_memory().unwrap(),
            accounts,
            prefs,
            home.to_path_buf(),
        );
        s.set_clock(Some(now));
        s
    }

    #[test]
    fn timestamps_match_js_t() {
        assert_eq!(parse_timestamp(&json!(null)), None);
        assert_eq!(parse_timestamp(&json!(1700000000)), Some(1_700_000_000_000));
        assert_eq!(
            parse_timestamp(&json!(1_700_000_000_000i64)),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            parse_timestamp(&json!("2023-11-14T22:13:20Z")),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            parse_timestamp(&json!("2023-11-14T22:13:20.500Z")),
            Some(1_700_000_000_500)
        );
        assert_eq!(
            parse_timestamp(&json!("2023-11-15T00:13:20+02:00")),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            parse_timestamp(&json!("2023-11-14")),
            Some(1_699_920_000_000)
        );
        assert_eq!(parse_timestamp(&json!("not a date")), None);
        assert_eq!(parse_timestamp(&json!("1970-01-01T00:00:00Z")), None);
        assert_eq!(parse_timestamp(&json!("2023-02-30T00:00:00Z")), None);
    }

    #[test]
    fn provider_parsers_cover_claude_openai_and_antigravity() {
        let cache = parse_claude_cache(
            &json!({
                "credentialExpiresAt": 1700003600,
                "capturedAt": 1700000000000i64,
                "windows": [
                    {"id": "claude.session", "remainingFraction": 0.25, "resetsAt": "2023-11-14T23:00:00Z"},
                    {"id": "unknown", "remainingFraction": 0.1},
                    {"id": "claude.weekly", "remainingFraction": null}
                ]
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(cache.login_expires, Some(1_700_003_600_000));
        assert_eq!(cache.readings.len(), 1);
        assert_eq!(cache.readings[0].window, "claude.session");
        assert_eq!(cache.readings[0].reading.used, 75.0);
        assert_eq!(cache.readings[0].reading.span, 300);
        assert_eq!(cache.readings[0].reading.source, "AI Quota Bar");
        assert_eq!(
            cache.readings[0].reading.resets_at,
            Some(1_700_002_800_000)
        );

        let line = parse_claude_statusline(
            &json!({
                "profile": "primary",
                "written_at": 1700000000000i64,
                "five_hour": {"used_percentage": 42, "resets_at": 1700001000},
                "seven_day": {"used_percentage": 17}
            })
            .to_string(),
            "primary",
        );
        assert_eq!(line.len(), 2);
        assert_eq!(line[0].window, "claude.session");
        assert_eq!(line[0].reading.used, 42.0);
        assert_eq!(line[1].window, "claude.weekly");
        assert_eq!(line[1].reading.span, 10080);
        assert!(parse_claude_statusline("{}", "primary").is_empty());

        let oa = parse_openai_rate_limits(
            &json!({
                "planType": "pro",
                "capturedAt": 1700000000000i64,
                "primary": {"usedPercent": 10.5, "resetsAt": 1700001000, "windowDurationMins": 240},
                "secondary": {"usedPercent": 60}
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(oa.plan.as_deref(), Some("ChatGPT Pro"));
        assert_eq!(oa.readings.len(), 2);
        assert_eq!(oa.readings[0].reading.used, 10.5);
        assert_eq!(oa.readings[0].reading.span, 240);
        assert_eq!(oa.readings[1].reading.span, 10080);

        let ag = parse_antigravity_state(
            &json!({
                "pools": {
                    "ag-gemini": {
                        "observedAt": 1700000000000i64,
                        "buckets": [
                            {"window": "5h", "remaining": 0.5, "resetAt": 1700001000000i64},
                            {"window": "weekly", "remaining": 0.1},
                            {"window": "other", "remaining": 0.5}
                        ]
                    },
                    "ag-claude": {
                        "observedAt": 1700000000000i64,
                        "buckets": [{"window": "5h", "remaining": 0.25}]
                    }
                }
            })
            .to_string(),
        );
        assert_eq!(ag.len(), 3);
        let g5 = ag.iter().find(|r| r.window == "ag-gemini.5h").unwrap();
        assert_eq!(g5.reading.used, 50.0);
        assert_eq!(g5.reading.source, "Antigravity usage poll");
        assert_eq!(g5.reading.at, 1_700_000_000_000);
        let c5 = ag.iter().find(|r| r.window == "ag-claude.5h").unwrap();
        assert_eq!(c5.reading.used, 75.0);
        assert_eq!(c5.reading.span, 300);
    }

    #[test]
    fn probe_output_parser_handles_prefix_and_ids() {
        let raw = format!(
            "starting\n{}",
            json!({"snapshots": [{
                "id": "claude-pro",
                "health": "ok",
                "subtitle": "Max",
                "observedAt": 1700000000000i64,
                "windows": [{
                    "id": "claude.session",
                    "remainingFraction": 0.4,
                    "resetsAt": 1700003600,
                    "windowDuration": 18000
                }]
            }, {"id": "bad", "health": "down"}]})
        );
        let snaps = parse_probe_output(&raw).unwrap();
        assert_eq!(snaps.len(), 2);
        assert_eq!(snaps[0].id, "claude-pro");
        assert_eq!(snaps[0].health, "ok");
        assert_eq!(snaps[0].subtitle.as_deref(), Some("Max"));
        assert_eq!(snaps[0].windows[0].remaining_fraction, Some(0.4));
        assert_eq!(snaps[0].windows[0].resets_at, Some(1_700_003_600_000));
        assert_eq!(snaps[0].windows[0].window_duration, Some(18000.0));
        assert!(parse_probe_output("no braces").is_none());
    }

    #[test]
    fn read_caches_loads_all_provider_files_and_imports_history() {
        let dir = TempDir::new("caches");
        let data = dir.0.join("Library/Application Support/AIQuotaBar");
        fs::create_dir_all(data.join("statusline")).unwrap();
        fs::create_dir_all(data.join("history")).unwrap();
        fs::create_dir_all(dir.0.join(".local/share/opencode/antigravity")).unwrap();
        let now = 1_700_000_000_000i64;
        let future = now + 3_600_000;

        fs::write(
            data.join("claude-usage.json"),
            json!({
                "credentialExpiresAt": (now + 86_400_000) / 1000,
                "capturedAt": now,
                "windows": [
                    {"id": "claude.session", "remainingFraction": 0.25, "resetsAt": future}
                ]
            })
            .to_string(),
        )
        .unwrap();
        // Status-line reading is newer than the cache and for the same window.
        fs::write(
            data.join("statusline/primary.json"),
            json!({
                "profile": "primary",
                "written_at": now + 1000,
                "five_hour": {"used_percentage": 42, "resets_at": future},
                "seven_day": {"used_percentage": 15, "resets_at": now + 7 * 86_400_000}
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            data.join("openai-rate-limits.json"),
            json!({
                "planType": "plus",
                "capturedAt": now,
                "primary": {"usedPercent": 12, "resetsAt": future},
                "secondary": {"usedPercent": 34, "resetsAt": now + 5 * 86_400_000}
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.0.join(".local/share/opencode/antigravity/state.json"),
            json!({
                "pools": {
                    "ag-gemini": {
                        "observedAt": now,
                        "buckets": [{"window": "5h", "remaining": 0.5, "resetAt": future}]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            data.join("history/claude-primary.jsonl"),
            format!(
                "{}\n{}\nnot-json\n",
                json!({
                    "at": now - 60_000,
                    "windows": [{"id": "claude.session", "used_pct": 30, "resets_at": future}]
                }),
                json!({
                    "at": now - 120_000,
                    "windows": [{"id": "claude.weekly", "used_pct": 20, "resets_at": future}]
                })
            ),
        )
        .unwrap();

        let accounts = accounts_installed(&["claude-1", "openai-plus", "gemini-antigravity"]);
        let mut store = store_with(accounts, Prefs::default(), &dir.0, now);
        assert!(store.read_caches());
        assert!(!store.read_caches(), "unchanged files are not re-read");

        let all = store.quotas();
        assert_eq!(all.len(), 3);
        let c = all.iter().find(|q| q.account == "claude-1").unwrap();
        assert_eq!(c.login_expires, Some(now + 86_400_000));
        let five = c.windows.iter().find(|w| w.id == "claude.session").unwrap();
        assert_eq!(five.used, Some(42.0));
        assert_eq!(five.source, "Claude Code status line");
        assert!(!five.stale);
        let week = c.windows.iter().find(|w| w.id == "claude.weekly").unwrap();
        assert_eq!(week.used, Some(15.0));
        assert!(week.scope.is_none());
        assert_eq!(c.headroom, Some(58.0));
        assert_eq!(c.binding.as_deref(), Some("claude.session"));

        let oa = all.iter().find(|q| q.account == "openai-plus").unwrap();
        assert_eq!(oa.plan.as_deref(), Some("ChatGPT Plus"));
        assert_eq!(oa.windows.len(), 2);
        assert_eq!(oa.windows[0].id, "codex.session");
        assert_eq!(oa.windows[0].used, Some(12.0));

        let ag = all.iter().find(|q| q.account == "gemini-antigravity").unwrap();
        assert_eq!(ag.windows.len(), 1);
        assert_eq!(ag.windows[0].id, "ag-gemini.5h");
        assert_eq!(ag.windows[0].used, Some(50.0));

        let hist = store.quota_history("claude-1", 24);
        assert_eq!(hist.len(), 5);
        let imported_week = hist
            .iter()
            .find(|h| h.id == "claude.weekly" && h.at == now - 120_000)
            .unwrap();
        assert_eq!(imported_week.used, Some(20.0));
        let imported_session = hist
            .iter()
            .find(|h| h.id == "claude.session" && h.at == now - 60_000)
            .unwrap();
        assert_eq!(imported_session.used, Some(30.0));
        assert_eq!(store.history("claude-1", None).len(), 5);
    }

    #[test]
    fn live_readings_track_pace_stale_and_reset() {
        let dir = TempDir::new("live");
        let now = 1_700_000_000_000i64;
        let accounts = accounts_installed(&["claude-1"]);
        let mut store = store_with(accounts, Prefs::default(), &dir.0, now);
        let resets = now + 10 * 3_600_000;
        assert!(store.live(
            "claude-1",
            &LiveLimits {
                windows: vec![LiveWindow {
                    id: "claude.session".into(),
                    used: 20.0,
                    resets_at: Some(resets),
                    span: 300,
                }],
                overage: Some(false),
            }
        ));
        let q = store.quota_of("claude-1").unwrap();
        assert_eq!(q.windows[0].used, Some(20.0));
        assert_eq!(q.windows[0].source, "Live session");
        assert_eq!(q.headroom, Some(80.0));
        assert_eq!(q.binding.as_deref(), Some("claude.session"));
        assert!(!q.overage);

        // 20 minutes later, 10 percentage points more used: 30 %/h, full in 2 h 20 min.
        let t1 = now + 20 * 60_000;
        store.set_clock(Some(t1));
        assert!(store.live(
            "claude-1",
            &LiveLimits {
                windows: vec![LiveWindow {
                    id: "claude.session".into(),
                    used: 30.0,
                    resets_at: Some(resets),
                    span: 300,
                }],
                overage: None,
            }
        ));
        let q = store.quota_of("claude-1").unwrap();
        let w = &q.windows[0];
        assert!((w.pace.unwrap() - 30.0).abs() < 1e-9);
        assert_eq!(w.full_at, Some(t1 + 8_400_000));
        assert_eq!(q.windows.len(), 1, "stale trend samples are replaced");

        // Older live reading is ignored by put().
        store.set_clock(Some(now - 1000));
        assert!(!store.live(
            "claude-1",
            &LiveLimits {
                windows: vec![LiveWindow {
                    id: "claude.session".into(),
                    used: 50.0,
                    resets_at: Some(resets),
                    span: 300,
                }],
                overage: None,
            }
        ));

        // More than 30 minutes without a reading: visible but stale, decides nothing.
        store.set_clock(Some(t1 + 31 * 60_000));
        let q = store.quota_of("claude-1").unwrap();
        let w = &q.windows[0];
        assert!(w.stale);
        assert_eq!(w.used, Some(30.0));
        assert_eq!(w.pace, None);
        assert_eq!(w.full_at, None);
        assert_eq!(q.headroom, None);
        assert_eq!(q.binding, None);

        // Past the reset: the reading is unknown, not 100 %.
        store.set_clock(Some(resets + 1));
        let q = store.quota_of("claude-1").unwrap();
        let w = &q.windows[0];
        assert!(w.stale);
        assert_eq!(w.used, None);
        assert_eq!(w.resets_at, None);
        assert_eq!(q.at, t1);
    }

    #[test]
    fn overage_stop_ends_after_last_exhausted_window() {
        let dir = TempDir::new("overage");
        let now = 1_700_000_000_000i64;
        let accounts = accounts_installed(&["claude-1"]);
        let mut store = store_with(accounts, Prefs::default(), &dir.0, now);
        let end = now + 3_600_000;
        let mut l = LiveLimits {
            windows: vec![
                LiveWindow {
                    id: "claude.session".into(),
                    used: 99.5,
                    resets_at: Some(end),
                    span: 300,
                },
                LiveWindow {
                    id: "claude.weekly".into(),
                    used: 50.0,
                    resets_at: Some(now + 86_400_000),
                    span: 10080,
                },
            ],
            overage: Some(true),
        };
        assert!(store.live("claude-1", &l));
        let q = store.quota_of("claude-1").unwrap();
        assert!(q.overage);
        assert_eq!(q.windows[0].used, Some(99.5));

        l.overage = Some(false);
        assert!(store.live("claude-1", &l));
        assert!(!store.quota_of("claude-1").unwrap().overage);
    }

    #[test]
    fn reserve_questions_and_lifts() {
        let dir = TempDir::new("reserve");
        let now = 1_700_000_000_000i64;
        let accounts = accounts_installed(&["claude-1"]);
        let mut prefs = Prefs::default();
        prefs.reserve.insert(
            "claude-1".into(),
            Reserve {
                week: 20.0,
                five: 15.0,
            },
        );
        let mut store = store_with(accounts, prefs, &dir.0, now);
        let week_reset = now + 86_400_000;
        let five_reset = now + 3_600_000;
        store.live(
            "claude-1",
            &LiveLimits {
                windows: vec![
                    LiveWindow {
                        id: "claude.session".into(),
                        used: 90.0,
                        resets_at: Some(five_reset),
                        span: 300,
                    },
                    LiveWindow {
                        id: "claude.weekly".into(),
                        used: 85.0,
                        resets_at: Some(week_reset),
                        span: 10080,
                    },
                ],
                overage: None,
            },
        );
        let r = store.reserved("claude-1", None);
        assert_eq!(r.len(), 2);
        // Last reset first: week resets after the 5-hour window.
        assert_eq!(r[0].key, format!("reserve:claude-1|claude.weekly|{week_reset}"));
        assert_eq!(r[0].title, "Use your reserve?");
        assert_eq!(r[0].until, Some(week_reset));
        assert!(r[0].text.contains("Claude 1 has 15% of its week left"));
        assert!(r[0].text.contains("you keep 20% for yourself"));
        assert_eq!(r[1].key, format!("reserve:claude-1|claude.session|{five_reset}"));
        assert!(r[1].text.contains("10% of its 5-hour window left"));
        assert!(r[1].text.contains("you keep 15% for yourself"));

        // A model that only matches Gemini ignores an Antigravity Claude window? Here both
        // windows are unscoped and count for any model.
        assert_eq!(store.reserved("claude-1", Some("claude-sonnet")).len(), 2);

        store.lift(&["garbage".to_string(), r[0].key.clone()]);
        let left = store.reserved("claude-1", None);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].key, r[1].key);
        store.lift(&[r[1].key.clone()]);
        assert!(store.reserved("claude-1", None).is_empty());

        // Requests expire an hour after the window ended.
        store.set_clock(Some(week_reset + 3_600_001));
        store.lift(&[r[0].key.clone()]);
        assert!(store.yeses().is_empty());
    }

    #[test]
    fn model_limits_and_outlook_rank_advice() {
        let q = Quota {
            account: "a".into(),
            plan: None,
            windows: vec![
                QuotaWindow {
                    id: "ag-gemini.5h".into(),
                    label: "5-hour".into(),
                    scope: None,
                    used: Some(10.0),
                    resets_at: Some(1000),
                    at: 0,
                    source: "x".into(),
                    stale: false,
                    span: 300,
                    full_at: None,
                    pace: None,
                },
                QuotaWindow {
                    id: "ag-claude.5h".into(),
                    label: "5-hour · Claude/GPT".into(),
                    scope: Some(POOL.into()),
                    used: Some(98.0),
                    resets_at: Some(2000),
                    at: 0,
                    source: "x".into(),
                    stale: false,
                    span: 300,
                    full_at: None,
                    pace: None,
                },
            ],
            login_expires: None,
            overage: false,
            at: 0,
            headroom: None,
            binding: None,
            note: None,
        };
        assert_eq!(
            limits(&q, "gemini-2.5-pro")
                .iter()
                .map(|w| w.id.as_str())
                .collect::<Vec<_>>(),
            vec!["ag-gemini.5h"]
        );
        assert_eq!(
            limits(&q, "claude-sonnet")
                .iter()
                .map(|w| w.id.as_str())
                .collect::<Vec<_>>(),
            vec!["ag-claude.5h"]
        );
        assert_eq!(outlook(&q, "gemini", None).state, OutlookState::Ok);
        assert_eq!(outlook(&q, "claude", None).state, OutlookState::Spent);
        assert_eq!(usable_at(&q, "claude"), Some(2000));
        assert_eq!(usable_at(&q, "gemini"), None);

        let keep = Reserve {
            week: 5.0,
            five: 15.0,
        };
        assert!(at_reserve(&q, Some(&keep), "gemini").is_empty());
        assert_eq!(
            outlook(&q, "gemini", Some(&keep)).state,
            OutlookState::Ok
        );
        let mut kept_q = q.clone();
        kept_q.windows[0].used = Some(90.0);
        let hits = at_reserve(&kept_q, Some(&keep), "gemini");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].w.id, "ag-gemini.5h");
        assert_eq!(
            outlook(&kept_q, "gemini", Some(&keep)).state,
            OutlookState::Kept
        );

        let r = |account: &str, state: OutlookState, week: Option<i64>, five: Option<i64>| Ranked {
            account: account.into(),
            verdict: "ok".into(),
            state,
            week,
            five,
        };
        let h = 3_600_000i64;
        let mut list = vec![
            r("spent", OutlookState::Spent, Some(h), Some(h)),
            r("later", OutlookState::Ok, Some(20 * h), Some(h)),
            r("sooner", OutlookState::Ok, Some(10 * h), Some(5 * h)),
            Ranked {
                account: "ask".into(),
                verdict: "ask".into(),
                state: OutlookState::Ok,
                week: None,
                five: None,
            },
            Ranked {
                account: "deny".into(),
                verdict: "deny".into(),
                state: OutlookState::Ok,
                week: None,
                five: None,
            },
            r("unknown", OutlookState::Unknown, None, None),
        ];
        list.sort_by(by_expiry);
        let order: Vec<&str> = list.iter().map(|r| r.account.as_str()).collect();
        assert_eq!(order, vec!["sooner", "later", "unknown", "ask", "spent", "deny"]);
    }

    #[test]
    fn rank_uses_expiry_order_and_folder_verdicts() {
        let dir = TempDir::new("rank");
        let now = 1_700_000_000_000i64;
        let accounts = accounts_installed(&["claude-1", "openai-plus", "claude-work"]);
        let mut prefs = Prefs::default();
        prefs.defaults.insert(
            "claude-1".into(),
            AccountDefault {
                model: Some("claude-sonnet".into()),
                effort: None,
                access: None,
            },
        );
        let mut store = store_with(accounts, prefs, &dir.0, now);
        store.set_default_model("openai-plus", "gpt-5");
        store.live(
            "claude-1",
            &LiveLimits {
                windows: vec![
                    LiveWindow {
                        id: "claude.session".into(),
                        used: 40.0,
                        resets_at: Some(now + 3_600_000),
                        span: 300,
                    },
                    LiveWindow {
                        id: "claude.weekly".into(),
                        used: 60.0,
                        resets_at: Some(now + 100 * 3_600_000),
                        span: 10080,
                    },
                ],
                overage: None,
            },
        );
        store.live(
            "openai-plus",
            &LiveLimits {
                windows: vec![
                    LiveWindow {
                        id: "codex.session".into(),
                        used: 20.0,
                        resets_at: Some(now + 2 * 3_600_000),
                        span: 300,
                    },
                    LiveWindow {
                        id: "codex.weekly".into(),
                        used: 20.0,
                        resets_at: Some(now + 2 * 3_600_000),
                        span: 10080,
                    },
                ],
                overage: None,
            },
        );
        // No readings for claude-work: unknown sorts after usable accounts.
        let ranked = store.rank("/tmp/not-a-policy-folder");
        let order: Vec<&str> = ranked.iter().map(|r| r.account.as_str()).collect();
        assert_eq!(order, vec!["openai-plus", "claude-1", "claude-work"]);
        assert_eq!(ranked[1].week, Some(now + 100 * 3_600_000));
        assert_eq!(ranked[1].state, OutlookState::Ok);
        // Institutional work account asks outside its allow-list.
        assert_eq!(ranked[2].verdict, "ask");
        assert_eq!(ranked[2].state, OutlookState::Unknown);
        // Deny wins inside a personal folder for the work account.
        let personal = home_dir().join("workspace/photos");
        let denied = store.rank(&personal.to_string_lossy());
        let work = denied.iter().find(|r| r.account == "claude-work").unwrap();
        assert_eq!(work.verdict, "deny");
    }

    #[test]
    fn probe_runs_binary_and_falls_back_to_caches() {
        let dir = TempDir::new("probe");
        let now = 1_700_000_000_000i64;
        let accounts = accounts_installed(&["claude-1", "openai-plus"]);
        let mut store = store_with(accounts.clone(), Prefs::default(), &dir.0, now);
        // Missing binary: probe falls back to read_caches(), which finds nothing.
        assert!(!store.refresh_quota());

        let macos = dir.0.join("Applications/AIQuotaBar.app/Contents/MacOS");
        fs::create_dir_all(&macos).unwrap();
        let bin = macos.join("AIQuotaBar");
        let payload = json!({
            "snapshots": [
                {
                    "id": "claude-pro", "health": "ok", "subtitle": "Max",
                    "observedAt": now,
                    "windows": [
                        {"id": "claude.session", "remainingFraction": 0.6, "resetsAt": now + 1_800_000},
                        {"id": "claude.weekly", "remainingFraction": 0.8, "resetsAt": now + 86_400_000}
                    ]
                },
                {
                    "id": "openai", "health": "ok",
                    "observedAt": now,
                    "windows": [
                        {"id": "openai.codex.primary", "remainingFraction": 0.9, "resetsAt": now + 1_800_000, "windowDuration": 18000}
                    ]
                },
                {"id": "claude-pro", "health": "error", "windows": []}
            ]
        });
        let script = format!("#!/bin/sh\nprintf '%s' '{}'\n", payload);
        fs::write(&bin, script).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();

        assert!(store.refresh_quota());
        let c = store.quota_of("claude-1").unwrap();
        assert_eq!(c.plan.as_deref(), Some("Max"));
        let five = c.windows.iter().find(|w| w.id == "claude.session").unwrap();
        assert_eq!(five.used, Some(40.0));
        assert_eq!(five.span, 300);
        assert_eq!(five.source, "AI Quota Bar");
        assert_eq!(five.resets_at, Some(now + 1_800_000));
        let oa = store.quota_of("openai-plus").unwrap();
        assert_eq!(oa.windows.len(), 1);
        assert_eq!(oa.windows[0].id, "codex.session");
        assert!((oa.windows[0].used.unwrap() - 10.0).abs() < 1e-9);
        assert_eq!(oa.windows[0].span, 300);
    }

    #[test]
    fn publish_notifies_listener_and_history_is_bounded() {
        let dir = TempDir::new("publish");
        let now = 1_700_000_000_000i64;
        let accounts = accounts_installed(&["claude-1"]);
        let mut store = store_with(accounts, Prefs::default(), &dir.0, now);
        let seen: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        store.set_listener(move |list| {
            seen2
                .lock()
                .unwrap()
                .push(list.iter().map(|q| q.account.clone()).collect());
        });
        store.live(
            "claude-1",
            &LiveLimits {
                windows: vec![LiveWindow {
                    id: "claude.session".into(),
                    used: 10.0,
                    resets_at: Some(now + 3_600_000),
                    span: 300,
                }],
                overage: None,
            },
        );
        assert_eq!(seen.lock().unwrap().as_slice(), &[vec!["claude-1".to_string()]]);

        // History query respects the hour cutoff and the samples are pruned at 60 days.
        store.set_clock(Some(now + 2 * 3_600_000));
        assert_eq!(store.quota_history("claude-1", 1).len(), 0);
        assert_eq!(store.quota_history("claude-1", 3).len(), 1);
        store.set_clock(Some(now + 61 * 86_400_000));
        store.begin_quota();
        assert_eq!(store.quota_history("claude-1", 24 * 365).len(), 0);
    }
}
