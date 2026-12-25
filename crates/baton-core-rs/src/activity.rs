//! Session activity helpers mirroring `core/activity.ts`.
//!
//! Tracks the shell commands an agent process is running and the timers that an
//! agent sets or clears for itself (`ScheduleWakeup`, `CronCreate`, `CronDelete`).
//! Also carries the small audit-log helpers behind `core/devices.ts` `record` /
//! `activity`: entry formatting/filtering, an in-memory ring buffer and SQLite
//! access to the `audit` table.

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Claude Code starts every command with a snapshot of the owner's shell.
/// Nothing else among its child processes looks like that.
pub const MARK: &str = "shell-snapshots/snapshot-";

const RUN_TIMEOUT_MS: u64 = 4_000;
const TIMER_LIMIT: usize = 20;
const CRON_WEEK_MS: i64 = 7 * 86_400_000;
const CRON_SCAN_MINUTES: i64 = 8 * 1_440;
const AUDIT_RETENTION_MS: i64 = 60 * 86_400_000;
const AUDIT_TARGET_MAX: usize = 200;

// ---------------------------------------------------------------- shells

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(unix)]
fn trusted_baton_sys() -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;

    // Same install locations and file checks as core/util.ts trustedHelper.
    // SAFETY: geteuid has no preconditions and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    let exe = std::env::current_exe().ok()?;
    let sibling = exe.parent()?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())?;
    [sibling.join("baton-sys"), home.join(".local/bin/baton-sys")]
        .into_iter()
        .find(|path| {
            path.is_absolute()
                && path.symlink_metadata().is_ok_and(|m| {
                    m.is_file()
                        && m.uid() == uid
                        && m.mode() & 0o022 == 0
                        && m.mode() & 0o111 != 0
                })
        })
}

#[cfg(not(unix))]
fn trusted_baton_sys() -> Option<PathBuf> {
    None
}

/// Running shell commands per agent process. The list of processes is only
/// counted, never kept.
pub async fn count_shells(pids: &[u32]) -> HashMap<u32, u32> {
    let mut want: HashMap<u32, u32> = pids.iter().copied().map(|p| (p, 0)).collect();
    if pids.is_empty() {
        return want;
    }

    #[cfg(target_os = "linux")]
    if let Some(helper) = trusted_baton_sys() {
        let mut args: Vec<String> = Vec::with_capacity(pids.len() + 1);
        args.push("count-shells".to_string());
        args.extend(pids.iter().map(|p| p.to_string()));
        if let Some((0, out)) = run_timeout(helper.as_os_str(), &args).await {
            if let Some(counts) = parse_helper_counts(pids, &out) {
                return counts;
            }
        }
    }

    let args = vec!["-axo".to_string(), "ppid=,command=".to_string()];
    if let Some((_, out)) = run_timeout(Path::new("/bin/ps").as_os_str(), &args).await {
        want = count_shells_from_ps(pids, &out);
    }
    want
}

async fn run_timeout(program: &std::ffi::OsStr, args: &[String]) -> Option<(i32, String)> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_millis(RUN_TIMEOUT_MS), cmd.output())
        .await
        .ok()?
        .ok()?;
    Some((
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
    ))
}

fn parse_helper_counts(pids: &[u32], raw: &str) -> Option<HashMap<u32, u32>> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let obj = value.as_object()?;
    let mut want: HashMap<u32, u32> = pids.iter().copied().map(|p| (p, 0)).collect();
    for p in pids {
        if let Some(n) = obj.get(&p.to_string()).and_then(Value::as_f64) {
            if n.is_finite() && n >= 0.0 && n <= u32::MAX as f64 {
                want.insert(*p, n as u32);
            }
        }
    }
    Some(want)
}

/// Parse the fallback `/bin/ps -axo ppid=,command=` output.
pub fn count_shells_from_ps(pids: &[u32], out: &str) -> HashMap<u32, u32> {
    let mut want: HashMap<u32, u32> = pids.iter().copied().map(|p| (p, 0)).collect();
    for line in out.split('\n') {
        let bytes = line.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        // The TS regex requires one literal space after the pid.
        if i == start || bytes.get(i) != Some(&b' ') {
            continue;
        }
        let Ok(pid) = line[start..i].parse::<u32>() else {
            continue;
        };
        if line.contains(MARK) {
            if let Some(n) = want.get_mut(&pid) {
                *n = n.saturating_add(1);
            }
        }
    }
    want
}

// ---------------------------------------------------------------- timers

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timer {
    pub id: String,
    /// One moment, or a repeated schedule in cron form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    /// Name under which the agent can cancel it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job: Option<String>,
    /// When it was set. Repeated timers of Claude Code end after a week.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<i64>,
    pub text: String,
}

/// A timer-setting tool call (`{ name, id, input }` in `core/activity.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TimerCall {
    pub name: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub input: Value,
}

impl TimerCall {
    pub fn new(name: impl Into<String>, id: impl Into<String>, input: Value) -> Self {
        Self {
            name: name.into(),
            id: id.into(),
            input,
        }
    }
}

/// The next time a five-field schedule is due, within eight days.
pub fn next_time(cron: &str, after: i64) -> Option<i64> {
    let f: Vec<&str> = cron.split_whitespace().collect();
    if f.len() != 5 {
        return None;
    }
    let after_secs = after.div_euclid(1000);
    let mut tm = local_tm(after_secs)?;
    tm.tm_sec = 0;
    let base = local_epoch(&mut tm)?;
    for i in 1..=CRON_SCAN_MINUTES {
        let t = base.checked_add(i * 60)?;
        let d = local_tm(t)?;
        let day = d.tm_wday;
        let dom = field(f[2], d.tm_mday, 1, 31);
        let dow = field(f[4], day, 0, 7) || (day == 0 && field(f[4], 7, 0, 7));
        // As in cron: when both days are restricted, either one is enough.
        let on = if f[2] != "*" && f[4] != "*" {
            dom || dow
        } else {
            dom && dow
        };
        if on
            && field(f[3], d.tm_mon + 1, 1, 12)
            && field(f[1], d.tm_hour, 0, 23)
            && field(f[0], d.tm_min, 0, 59)
        {
            return t.checked_mul(1000);
        }
    }
    None
}

fn local_tm(secs: i64) -> Option<libc::tm> {
    let t = secs as libc::time_t;
    // SAFETY: localtime_r initializes the tm struct written through this pointer.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: both pointers are valid for the duration of the call.
    let p = unsafe { libc::localtime_r(&t, &mut tm) };
    if p.is_null() {
        None
    } else {
        Some(tm)
    }
}

fn local_epoch(tm: &mut libc::tm) -> Option<i64> {
    // SAFETY: tm came from localtime_r and its calendar fields are normalized.
    let t = unsafe { libc::mktime(tm) };
    if t == -1 {
        None
    } else {
        Some(t as i64)
    }
}

fn parse_digits_sat(s: &[u8]) -> Option<i64> {
    if s.is_empty() || !s.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut v: i64 = 0;
    for &b in s {
        v = v
            .saturating_mul(10)
            .saturating_add((b - b'0') as i64);
    }
    Some(v)
}

fn field(f: &str, v: i32, min: i32, max: i32) -> bool {
    let vi = v as i64;
    let lo = min as i64;
    let hi = max as i64;
    f.split(',').any(|part| {
        let b = part.as_bytes();
        let mut i = 0usize;
        let star = b.first() == Some(&b'*');
        let first = if star {
            i = 1;
            lo
        } else {
            let start = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            match parse_digits_sat(&b[start..i]) {
                Some(x) => x,
                None => return false,
            }
        };
        let mut second: Option<i64> = None;
        if b.get(i) == Some(&b'-') {
            i += 1;
            let start = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            match parse_digits_sat(&b[start..i]) {
                Some(x) => second = Some(x),
                None => return false,
            }
        }
        let mut step_present = false;
        let mut step: i64 = 1;
        if b.get(i) == Some(&b'/') {
            step_present = true;
            i += 1;
            let start = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            match parse_digits_sat(&b[start..i]) {
                Some(0) => step = 1, // +m[3] || 1 in the TS helper
                Some(x) => step = x,
                None => return false,
            }
        }
        if i != b.len() {
            return false;
        }
        let a = if star { lo } else { first };
        let upper = if star {
            hi
        } else if let Some(second) = second {
            second
        } else if step_present {
            hi
        } else {
            a
        };
        vi >= a && vi <= upper && (vi - a) % step == 0
    })
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_number(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    if let Some(f) = n.as_f64() {
        if f.fract() == 0.0 && f.abs() < 1e15 {
            return format!("{}", f as i64);
        }
        return format!("{f}");
    }
    n.to_string()
}

fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                _ => js_string(x),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String(s || "").replace(/\s+/g, " ").slice(0, 120)` from `core/activity.ts`.
fn say(v: Option<&Value>) -> String {
    let raw = match v {
        None => String::new(),
        Some(v) if !truthy(v) => String::new(),
        Some(v) => js_string(v),
    };
    let mut collapsed = String::with_capacity(raw.len());
    let mut in_ws = false;
    for c in raw.chars() {
        if c.is_whitespace() {
            if !in_ws {
                collapsed.push(' ');
                in_ws = true;
            }
        } else {
            collapsed.push(c);
            in_ws = false;
        }
    }
    collapsed.chars().take(120).collect()
}

fn input_get<'a>(input: &'a Value, key: &str) -> Option<&'a Value> {
    input.as_object().and_then(|o| o.get(key))
}

fn js_to_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(_)) | Some(Value::Object(_)) => f64::NAN,
    }
}

/// Follows the calls with which an agent sets and clears its own timers.
pub fn track(l: &[Timer], call: &TimerCall, at: i64) -> Vec<Timer> {
    let input = if call.input.is_object() {
        &call.input
    } else {
        &Value::Null
    };
    match call.name.as_str() {
        "ScheduleWakeup" => {
            let rest: Vec<Timer> = l
                .iter()
                .filter(|t| t.id != "wake")
                .cloned()
                .collect();
            let s = js_to_number(input_get(input, "delaySeconds"));
            let stop = input_get(input, "stop").is_some_and(truthy);
            if stop || !s.is_finite() {
                return rest;
            }
            let delay = s.clamp(60.0, 3600.0);
            let mut out = rest;
            out.push(Timer {
                id: "wake".to_string(),
                at: Some(at.saturating_add((delay * 1000.0) as i64)),
                cron: None,
                job: None,
                set: None,
                text: say(input_get(input, "reason")),
            });
            out
        }
        "CronCreate" => {
            let Some(Value::String(cron)) = input_get(input, "cron") else {
                return l.to_vec();
            };
            let recurring_false =
                input_get(input, "recurring") == Some(&Value::Bool(false));
            let once = if recurring_false {
                next_time(cron, at).filter(|&t| t != 0)
            } else {
                None
            };
            let mut out = l.to_vec();
            let mut timer = Timer {
                id: call.id.clone(),
                at: None,
                cron: None,
                job: None,
                set: Some(at),
                text: say(input_get(input, "prompt")),
            };
            if let Some(at_once) = once {
                timer.at = Some(at_once);
            } else {
                timer.cron = Some(cron.clone());
            }
            out.push(timer);
            if out.len() > TIMER_LIMIT {
                let drop_n = out.len() - TIMER_LIMIT;
                out.drain(0..drop_n);
            }
            out
        }
        "CronDelete" => {
            let id_value = input_get(input, "id");
            let quoted_id = id_value.and_then(Value::as_str);
            let non_wake = l.iter().filter(|t| t.id != "wake").count();
            l.iter()
                .filter(|t| {
                    if t.id == "wake" {
                        return true;
                    }
                    let named = t.job.as_deref().is_some_and(|j| !j.is_empty());
                    if named {
                        match quoted_id {
                            Some(id) => t.job.as_deref() != Some(id),
                            None => true, // string !== number/undefined
                        }
                    } else {
                        non_wake > 1
                    }
                })
                .cloned()
                .collect()
        }
        _ => l.to_vec(),
    }
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_token_byte(b: u8) -> bool {
    is_word_byte(b) || b == b'-'
}

fn starts_keyword_ci(bytes: &[u8], i: usize) -> Option<usize> {
    for kw in ["job", "task", "id"] {
        let kb = kw.as_bytes();
        if i + kb.len() <= bytes.len()
            && bytes[i..i + kb.len()]
                .iter()
                .zip(kb)
                .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return Some(kb.len());
        }
    }
    None
}

/// Match `/\b(?:job|task|id)[:\s]+["'`]?([\w-]*\d[\w-]*)/i` and return group 1.
fn find_job(answer: &str) -> Option<String> {
    let bytes = answer.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let prev_word = i > 0 && is_word_byte(bytes[i - 1]);
        if !prev_word {
            if let Some(kw_len) = starts_keyword_ci(bytes, i) {
                let mut j = i + kw_len;
                let sep_start = j;
                while j < bytes.len()
                    && (bytes[j] == b':' || bytes[j].is_ascii_whitespace())
                {
                    j += 1;
                }
                if j > sep_start {
                    if j < bytes.len() && matches!(bytes[j], b'"' | b'\'' | b'`') {
                        j += 1;
                    }
                    let tok_start = j;
                    while j < bytes.len() && is_token_byte(bytes[j]) {
                        j += 1;
                    }
                    let tok = &bytes[tok_start..j];
                    if !tok.is_empty() && tok.iter().any(|b| b.is_ascii_digit()) {
                        return Some(answer[tok_start..j].to_string());
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// The answer to a timer call names the job.
pub fn named(l: &[Timer], id: &str, answer: &str) -> Vec<Timer> {
    let job = find_job(answer);
    l.iter()
        .map(|t| {
            if t.id == id {
                let mut next = t.clone();
                next.job = job.clone();
                next
            } else {
                t.clone()
            }
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DueTimer {
    pub at: i64,
    pub text: String,
}

/// Alias matching the anonymous object name used in tests.
pub type Due = DueTimer;

pub fn due(l: &[Timer], now: i64) -> Vec<DueTimer> {
    l.iter()
        .filter(|t| {
            let cron = t.cron.as_deref().filter(|c| !c.is_empty());
            match (cron, t.set) {
                (Some(_), Some(set)) if set != 0 => now - set < CRON_WEEK_MS,
                _ => true,
            }
        })
        .filter_map(|t| {
            let cron = t.cron.as_deref().filter(|c| !c.is_empty());
            let at = match cron {
                Some(cron) => next_time(cron, now),
                None => t.at,
            }?;
            (at > now).then(|| DueTimer {
                at,
                text: t.text.clone(),
            })
        })
        .collect()
}

// ---------------------------------------------------------------- activity log

/// One row of the phone-activity log (`audit` table, `core/devices.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub at: i64,
    pub device: String,
    pub action: String,
    #[serde(default)]
    pub target: String,
}

impl ActivityEntry {
    /// One-line form for logs and diagnostics.
    pub fn format_line(&self) -> String {
        if self.target.is_empty() {
            format!("{} {}", self.device, self.action)
        } else {
            format!("{} {} {}", self.device, self.action, self.target)
        }
    }
}

pub fn format_activity(entry: &ActivityEntry) -> String {
    entry.format_line()
}

/// Filters applied to an activity list. `None` fields match everything.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ActivityFilter {
    pub device: Option<String>,
    pub action: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    /// Case-insensitive substring in the formatted line.
    pub needle: Option<String>,
}

impl ActivityFilter {
    pub fn matches(&self, e: &ActivityEntry) -> bool {
        if let Some(d) = self.device.as_deref() {
            if e.device != d {
                return false;
            }
        }
        if let Some(a) = self.action.as_deref() {
            if e.action != a {
                return false;
            }
        }
        if let Some(s) = self.since {
            if e.at < s {
                return false;
            }
        }
        if let Some(u) = self.until {
            if e.at > u {
                return false;
            }
        }
        if let Some(n) = self.needle.as_deref() {
            if !n.is_empty() && !e.format_line().to_lowercase().contains(&n.to_lowercase()) {
                return false;
            }
        }
        true
    }
}

/// Keep entries matching `filter`, preserving order.
pub fn filter_activity(entries: &[ActivityEntry], filter: &ActivityFilter) -> Vec<ActivityEntry> {
    entries
        .iter()
        .filter(|e| filter.matches(e))
        .cloned()
        .collect()
}

/// Fixed-capacity ring of recent activity entries (oldest to newest).
#[derive(Debug, Clone)]
pub struct ActivityRing {
    capacity: usize,
    items: VecDeque<ActivityEntry>,
}

impl ActivityRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            items: VecDeque::with_capacity(capacity),
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }

    /// Add an entry, returning the evicted oldest entry when the ring is full.
    pub fn push(&mut self, entry: ActivityEntry) -> Option<ActivityEntry> {
        if self.capacity == 0 {
            return Some(entry);
        }
        let evicted = if self.items.len() >= self.capacity {
            self.items.pop_front()
        } else {
            None
        };
        self.items.push_back(entry);
        evicted
    }

    pub fn iter(&self) -> impl Iterator<Item = &ActivityEntry> {
        self.items.iter()
    }

    /// Entries oldest to newest.
    pub fn entries(&self) -> Vec<ActivityEntry> {
        self.items.iter().cloned().collect()
    }

    /// Newest first, limited to `n` (same order as the SQLite `activity` query).
    pub fn recent(&self, n: usize) -> Vec<ActivityEntry> {
        self.items.iter().rev().take(n).cloned().collect()
    }

    pub fn filter(&self, filter: &ActivityFilter) -> Vec<ActivityEntry> {
        self.items
            .iter()
            .filter(|e| filter.matches(e))
            .cloned()
            .collect()
    }
}

/// Create the `audit` table if needed and drop entries older than 60 days.
pub fn init_activity(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS audit(at INTEGER, device TEXT, action TEXT, target TEXT)",
    )?;
    prune_activity(conn, now_ms() - AUDIT_RETENTION_MS)?;
    Ok(())
}

/// Record what a paired phone did, clipping the target to 200 characters.
pub fn record_activity(
    conn: &Connection,
    device: &str,
    action: &str,
    target: &str,
) -> rusqlite::Result<()> {
    let clipped: String = target.chars().take(AUDIT_TARGET_MAX).collect();
    conn.execute(
        "INSERT INTO audit(at, device, action, target) VALUES(?1,?2,?3,?4)",
        params![now_ms(), device, action, clipped],
    )?;
    Ok(())
}

/// Alias matching `record` in `core/devices.ts`.
pub fn record(conn: &Connection, device: &str, action: &str, target: &str) -> rusqlite::Result<()> {
    record_activity(conn, device, action, target)
}

/// Newest activity entries first, limited to `n` (default 60 in the TS door).
pub fn activity_log(conn: &Connection, n: usize) -> rusqlite::Result<Vec<ActivityEntry>> {
    let limit = n.min(i64::MAX as usize) as i64;
    let mut stmt =
        conn.prepare("SELECT at,device,action,target FROM audit ORDER BY at DESC LIMIT ?1")?;
    let rows = stmt.query_map(params![limit], |r| {
        Ok(ActivityEntry {
            at: r.get(0)?,
            device: r.get(1)?,
            action: r.get(2)?,
            target: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
        })
    })?;
    rows.collect()
}

/// Alias matching `activity` in `core/devices.ts`.
pub fn activity(conn: &Connection, n: usize) -> rusqlite::Result<Vec<ActivityEntry>> {
    activity_log(conn, n)
}

pub fn prune_activity(conn: &Connection, before: i64) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM audit WHERE at < ?1", params![before])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn local_ms(y: i32, mon0: i32, d: i32, h: i32, m: i32, s: i32) -> i64 {
        // SAFETY: tm is a plain C struct initialized to zero.
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        tm.tm_year = y - 1900;
        tm.tm_mon = mon0;
        tm.tm_mday = d;
        tm.tm_hour = h;
        tm.tm_min = m;
        tm.tm_sec = s;
        tm.tm_isdst = -1;
        // SAFETY: mktime reads and normalizes a valid tm pointer.
        let t = unsafe { libc::mktime(&mut tm) };
        t as i64 * 1000
    }

    fn call(name: &str, input: Value, id: &str) -> TimerCall {
        TimerCall::new(name, id, input)
    }

    fn entry(at: i64, device: &str, action: &str, target: &str) -> ActivityEntry {
        ActivityEntry {
            at,
            device: device.into(),
            action: action.into(),
            target: target.into(),
        }
    }

    #[test]
    fn next_time_of_a_schedule() {
        let t = local_ms(2026, 11, 23, 14, 5, 30); // a Wednesday
        let at = |d: i32, h: i32, m: i32| local_ms(2026, 11, d, h, m, 0);
        assert_eq!(next_time("*/15 * * * *", t), Some(at(23, 14, 15)));
        assert_eq!(next_time("5 14 * * *", t), Some(at(24, 14, 5)));
        assert_eq!(
            next_time("0 9 * * 1-5", at(25, 10, 0)),
            Some(at(28, 9, 0))
        );
        assert_eq!(next_time("0 9 * * 7", t), Some(at(27, 9, 0)));
        // either day counts
        assert_eq!(next_time("30 8 26,28 * 4", t), Some(at(24, 8, 30)));
        // more than eight days away
        assert_eq!(next_time("0 0 1 1 *", t), None);
        assert_eq!(next_time("nonsense", t), None);
    }

    #[test]
    fn cron_field_ranges_and_steps() {
        assert!(field("*/15", 45, 0, 59));
        assert!(!field("*/15", 46, 0, 59));
        assert!(field("1-5", 5, 0, 59));
        assert!(!field("1-5", 6, 0, 59));
        assert!(field("5/10", 25, 0, 59));
        assert!(field("1,3,7", 3, 0, 59));
        assert!(!field("bad", 3, 0, 59));
    }

    #[test]
    fn set_replaced_named_and_cancelled() {
        let t = local_ms(2026, 11, 23, 14, 5, 30);
        let at = |d: i32, h: i32, m: i32| local_ms(2026, 11, d, h, m, 0);
        let mut l = track(
            &[],
            &call(
                "ScheduleWakeup",
                json!({"delaySeconds": 20, "reason": "again"}),
                "t1",
            ),
            t,
        );
        assert_eq!(
            l,
            vec![Timer {
                id: "wake".into(),
                at: Some(t + 60_000),
                text: "again".into(),
                ..Default::default()
            }]
        );

        l = track(
            &l,
            &call(
                "ScheduleWakeup",
                json!({"delaySeconds": 600, "reason": "later"}),
                "t1",
            ),
            t,
        );
        assert_eq!(l.len(), 1);

        l = track(
            &l,
            &call(
                "CronCreate",
                json!({"cron": "0 * * * *", "recurring": true, "prompt": "check"}),
                "c1",
            ),
            t,
        );
        l = track(
            &l,
            &call(
                "CronCreate",
                json!({"cron": "20 14 * * *", "recurring": false, "prompt": "once"}),
                "c2",
            ),
            t,
        );
        l = named(&l, "c1", "Scheduled job ab12cd34 (hourly)");
        let times: Vec<i64> = due(&l, t).into_iter().map(|x| x.at).collect();
        assert_eq!(
            times,
            vec![t + 600_000, at(23, 15, 0), at(23, 14, 20)]
        );
        // the wake-up and the single one are over
        assert_eq!(due(&l, at(23, 14, 30)).len(), 1);

        l = track(&l, &call("CronDelete", json!({"id": "ab12cd34"}), "t1"), t);
        l = track(
            &l,
            &call("ScheduleWakeup", json!({"stop": true}), "t1"),
            t,
        );
        let texts: Vec<&str> = l.iter().map(|x| x.text.as_str()).collect();
        assert_eq!(texts, vec!["once"]);
    }

    #[test]
    fn timer_names_and_limits() {
        let t = local_ms(2026, 11, 23, 14, 5, 30);
        let l = track(
            &[],
            &call(
                "CronCreate",
                json!({"cron": "0 * * * *", "prompt": "x".repeat(200)}),
                "c1",
            ),
            t,
        );
        assert_eq!(l[0].text.chars().count(), 120);
        assert_eq!(l[0].set, Some(t));

        let named1 = named(&l, "c1", "Task ID: `ab-12_cd` ready");
        assert_eq!(named1[0].job.as_deref(), Some("ab-12_cd"));
        let cleared = named(&named1, "c1", "no job name here");
        assert_eq!(cleared[0].job, None);

        // At most 20 timers are kept, newest last.
        let mut many = Vec::new();
        for i in 0..25 {
            many = track(
                &many,
                &TimerCall::new(
                    "CronCreate",
                    format!("c{i}"),
                    json!({"cron": "0 * * * *", "prompt": format!("p{i}")}),
                ),
                t,
            );
        }
        assert_eq!(many.len(), 20);
        assert_eq!(many.first().unwrap().id, "c5");
        assert_eq!(many.last().unwrap().id, "c24");
    }

    #[test]
    fn shell_counts_from_ps_output() {
        let out = " 100 /bin/sh -c : shell-snapshots/snapshot-zsh-test.sh\n\
                   100 /bin/sh -c : shell-snapshots/snapshot-two.sh\n\
                   200 vim notes.md\n\
                   300 shell-snapshots/snapshot-other.sh\n";
        let counts = count_shells_from_ps(&[100, 200], out);
        assert_eq!(counts.get(&100), Some(&2));
        assert_eq!(counts.get(&200), Some(&0));
        assert!(!counts.contains_key(&300));
    }

    #[test]
    fn helper_json_overrides_requested_pids_only() {
        let counts = parse_helper_counts(&[10, 20], r#"{"10":3,"20":"bad","30":9}"#).unwrap();
        assert_eq!(counts.get(&10), Some(&3));
        assert_eq!(counts.get(&20), Some(&0));
        assert!(!counts.contains_key(&30));
        assert!(parse_helper_counts(&[10], "not json").is_none());
    }

    #[test]
    fn activity_format_filter_and_ring() {
        let e1 = entry(10, "phone", "send", "uid-1");
        let e2 = entry(20, "phone", "answer", "");
        let e3 = entry(30, "tablet", "send", "uid-2");
        assert_eq!(e1.format_line(), "phone send uid-1");
        assert_eq!(e2.format_line(), "phone answer");
        assert_eq!(format_activity(&e3), "tablet send uid-2");

        let filter = ActivityFilter {
            device: Some("phone".into()),
            action: None,
            since: Some(10),
            until: Some(20),
            needle: Some("answer".into()),
        };
        assert_eq!(
            filter_activity(&[e1.clone(), e2.clone(), e3.clone()], &filter),
            vec![e2.clone()]
        );

        let mut ring = ActivityRing::new(2);
        assert!(ring.push(e1.clone()).is_none());
        assert!(ring.push(e2.clone()).is_none());
        assert_eq!(ring.push(e3.clone()), Some(e1.clone()));
        assert_eq!(ring.len(), 2);
        assert_eq!(ring.entries(), vec![e2.clone(), e3.clone()]);
        assert_eq!(ring.recent(1), vec![e3.clone()]);
        assert_eq!(
            ring.filter(&ActivityFilter {
                device: Some("phone".into()),
                ..Default::default()
            }),
            vec![e2]
        );

        let mut zero = ActivityRing::new(0);
        assert_eq!(zero.push(e1.clone()), Some(e1));
        assert!(zero.is_empty());
    }

    #[test]
    fn sqlite_audit_helpers_record_list_and_prune() {
        let conn = Connection::open_in_memory().unwrap();
        init_activity(&conn).unwrap();
        let long_target = "x".repeat(250);
        record(&conn, "phone", "send", &long_target).unwrap();
        record_activity(&conn, "phone", "answer", "uid-1").unwrap();

        let rows = activity(&conn, 10).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.action == "answer" && r.target == "uid-1"));
        let sent = rows.iter().find(|r| r.action == "send").unwrap();
        assert_eq!(sent.target.chars().count(), 200);
        assert_eq!(activity_log(&conn, 1).unwrap().len(), 1);

        assert_eq!(prune_activity(&conn, now_ms() + 1_000).unwrap(), 2);
        assert!(activity_log(&conn, 10).unwrap().is_empty());
    }
}
