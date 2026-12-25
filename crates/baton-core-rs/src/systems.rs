//! Read-only Linux system monitors, mirroring the Linux parts of `core/systems.ts`.
//!
//! Every monitor only reads a state file, `/proc`, `/sys`, or a status command. Nothing starts,
//! stops, or changes a service. The Baton helper (`baton-sys`) is trusted only when it is a
//! private executable owned by the current user, in the same places `core/util.ts` looks.

use crate::baton_env::{agent_env, home_dir};
use crate::config::default_accounts;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const LINUX_UNITS: [(&str, &str, &str); 2] = [
    (
        "baton.service",
        "Baton coordinator",
        "systemd --user service",
    ),
    (
        "boot-update.timer",
        "Boot update check",
        "systemd --user timer",
    ),
];

pub const DISK_SOFT_GB: u64 = 50;
pub const DISK_HARD_GB: u64 = 30;

const COPY_CLUSTER_LOGIN: &str = "copy:ssh -fNM -S /tmp/cluster-%r.sock -o ControlPersist=10h -o ServerAliveInterval=30 -o ServerAliveCountMax=6 -o ForwardX11=no cluster";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MonitorState {
    Ok,
    Warn,
    Bad,
    Off,
    Info,
}

impl MonitorState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warn => "warn",
            Self::Bad => "bad",
            Self::Off => "off",
            Self::Info => "info",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ok" => Some(Self::Ok),
            "warn" => Some(Self::Warn),
            "bad" => Some(Self::Bad),
            "off" => Some(Self::Off),
            "info" => Some(Self::Info),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonitorAction {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Monitor {
    pub id: String,
    pub group: String,
    pub label: String,
    pub state: MonitorState,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<MonitorAction>,
}

impl Monitor {
    pub fn new(
        id: impl Into<String>,
        group: impl Into<String>,
        label: impl Into<String>,
        state: MonitorState,
        value: impl Into<String>,
        detail: Option<String>,
    ) -> Self {
        Self {
            id: id.into(),
            group: group.into(),
            label: label.into(),
            state,
            value: value.into(),
            detail,
            at: None,
            path: None,
            link: None,
            action: None,
        }
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunResult {
    pub code: i32,
    pub out: String,
    pub err: String,
    pub timed_out: bool,
    pub cut: bool,
}

/// Run a command in the clean agent environment with a hard timeout. Never panics.
pub async fn run_command(
    args: &[String],
    extra_env: &[(&str, Option<String>)],
    timeout_ms: u64,
    max_out: Option<usize>,
) -> RunResult {
    let Some(program) = args.first() else {
        return RunResult {
            code: 127,
            out: String::new(),
            err: "empty command".into(),
            timed_out: false,
            cut: false,
        };
    };
    let clean = agent_env(extra_env, None);
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(&args[1..])
        .env_clear()
        .envs(&clean)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let fut = cmd.output();
    match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
        Ok(Ok(output)) => {
            let mut out = String::from_utf8_lossy(&output.stdout).into_owned();
            let mut cut = false;
            if let Some(max) = max_out {
                if out.len() > max {
                    let mut end = max;
                    while end > 0 && !out.is_char_boundary(end) {
                        end -= 1;
                    }
                    out.truncate(end);
                    cut = true;
                }
            }
            RunResult {
                code: output.status.code().unwrap_or(1),
                out,
                err: String::from_utf8_lossy(&output.stderr).into_owned(),
                timed_out: false,
                cut,
            }
        }
        Ok(Err(e)) => RunResult {
            code: 127,
            out: String::new(),
            err: e.to_string(),
            timed_out: false,
            cut: false,
        },
        Err(_) => RunResult {
            code: 124,
            out: String::new(),
            err: String::new(),
            timed_out: true,
            cut: false,
        },
    }
}

async fn run_args(
    args: &[&str],
    extra_env: &[(&str, Option<String>)],
    timeout_ms: u64,
) -> RunResult {
    let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let extra = extra_env.to_vec();
    run_command(&owned, &extra, timeout_ms, None).await
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mtime_ms(path: &Path) -> Option<i64> {
    let md = fs::metadata(path).ok()?;
    let t = md.modified().ok()?;
    Some(t.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

/// Read at most the last `max_chars` characters, matching `text()` in `core/systems.ts`.
fn text(path: impl AsRef<Path>, max_chars: usize) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let s = String::from_utf8_lossy(&bytes).into_owned();
    let n = s.chars().count();
    if n > max_chars {
        Some(s.chars().skip(n - max_chars).collect())
    } else {
        Some(s)
    }
}

/// `clip()` from `core/util.ts`.
pub fn clip(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= n {
        return s.to_string();
    }
    if n == 0 {
        return String::new();
    }
    let mut head: String = chars[..n - 1].iter().collect();
    let trimmed = head.trim_end().len();
    head.truncate(trimmed);
    head.push('…');
    head
}

fn mins_at(t: Option<i64>, now: i64) -> f64 {
    match t {
        Some(ts) if ts != 0 => (now - ts) as f64 / 60_000.0,
        _ => f64::INFINITY,
    }
}

fn workspace(home: &Path) -> PathBuf {
    home.join("workspace")
}

fn inf(home: &Path) -> PathBuf {
    workspace(home).join("automation")
}

fn join_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

// ---------------------------------------------------------------- monitor parsing

/// Validate Baton helper rows exactly like `parse_monitors()` in `main.rs` and `core/systems.ts`.
pub fn parse_monitors(raw: &[u8]) -> Option<Value> {
    let monitors: Value = serde_json::from_slice(raw).ok()?;
    let rows = monitors.as_array()?;
    if rows.is_empty() {
        return None;
    }
    if !rows.iter().all(|m| {
        matches!(m["id"].as_str(), Some("mem" | "disk" | "power"))
            && matches!(m["state"].as_str(), Some("ok" | "warn" | "bad" | "info"))
            && ["group", "label", "value"]
                .iter()
                .all(|k| m[*k].is_string())
    }) {
        return None;
    }
    Some(monitors)
}

/// Parse the helper's monitor rows into typed values.
pub fn parse_monitor_rows(raw: &[u8]) -> Option<Vec<Monitor>> {
    let value = parse_monitors(raw)?;
    serde_json::from_value(value).ok()
}

// ---------------------------------------------------------------- Linux local host monitors

pub fn parse_meminfo_kb(text: &str, key: &str) -> Option<u64> {
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(key) {
            if rest.is_empty() || !rest.starts_with(char::is_whitespace) {
                continue;
            }
            let trimmed = rest.trim_start();
            let digits = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits == 0 {
                continue;
            }
            return trimmed[..digits].parse::<u64>().ok();
        }
    }
    None
}

pub fn parse_psi_avg10(text: &str, kind: &str) -> Option<f64> {
    let prefix = format!("{kind} ");
    for line in text.lines() {
        if !line.starts_with(&prefix) {
            continue;
        }
        let rest = &line[prefix.len()..];
        let Some(idx) = rest.find("avg10=") else {
            continue;
        };
        let after = &rest[idx + "avg10=".len()..];
        let n = after
            .bytes()
            .take_while(|b| b.is_ascii_digit() || *b == b'.')
            .count();
        if n == 0 {
            continue;
        }
        let v = after[..n].parse::<f64>().ok()?;
        return v.is_finite().then_some(v);
    }
    None
}

pub fn avail_pct(meminfo: &str) -> Option<u32> {
    let total = parse_meminfo_kb(meminfo, "MemTotal:")?;
    let avail = parse_meminfo_kb(meminfo, "MemAvailable:")?;
    if total == 0 || avail > total {
        return None;
    }
    Some(((avail as f64 / total as f64) * 100.0).round() as u32)
}

pub fn linux_mem(
    state_pct: Option<u32>,
    some10: Option<f64>,
    full10: Option<f64>,
) -> (MonitorState, String) {
    let state = match state_pct {
        None => MonitorState::Info,
        Some(p) if p < 5 || full10.is_some_and(|v| v >= 5.0) => MonitorState::Bad,
        Some(p) if p < 10 || some10.is_some_and(|v| v >= 10.0) => MonitorState::Warn,
        Some(_) => MonitorState::Ok,
    };
    let detail = match some10 {
        Some(s) => format!("PSI some {s}% · full {}% (10s)", full10.unwrap_or(0.0)),
        None => "Hibernated agents use no memory.".to_string(),
    };
    (state, detail)
}

pub fn free_gb_from_df(code: i32, out: &str) -> Option<u64> {
    if code != 0 {
        return None;
    }
    let line = out.lines().nth(1)?;
    let field = line.trim().split_whitespace().nth(3)?;
    let kb: i64 = field.parse().ok()?;
    if kb < 0 {
        None
    } else {
        Some((kb as u64) / 1_048_576)
    }
}

pub fn disk_monitor(free_gb: Option<u64>) -> Monitor {
    let state = match free_gb {
        None => MonitorState::Info,
        Some(g) if g < DISK_HARD_GB => MonitorState::Bad,
        Some(g) if g < DISK_SOFT_GB => MonitorState::Warn,
        Some(_) => MonitorState::Ok,
    };
    Monitor::new(
        "disk",
        "This Machine",
        "Free disk",
        state,
        free_gb
            .map(|g| format!("{g} GB"))
            .unwrap_or_else(|| "Unknown".into()),
        Some("Your floors: 50 GB soft, 30 GB hard.".into()),
    )
}

/// Read `/sys/class/power_supply` under `root` (injectable for tests).
pub fn read_power_monitor_at(root: &Path) -> Option<Monitor> {
    let mut names: Vec<String> = fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort();
    let ac = names
        .iter()
        .find(|n| n.to_ascii_lowercase().starts_with("ac"));
    let bat = names
        .iter()
        .find(|n| n.to_ascii_lowercase().starts_with("bat"));
    let online = ac.and_then(|n| text(root.join(n.as_str()).join("online"), 16));
    let online = online.as_deref().map(str::trim);
    let on_ac = match online {
        Some("1") => Some(true),
        Some("0") => Some(false),
        _ => None,
    };
    let raw = bat.and_then(|n| text(root.join(n.as_str()).join("capacity"), 16));
    let pct = raw.as_deref().map(str::trim).and_then(|v| {
        let ok = (1..=3).contains(&v.len())
            && v.bytes().all(|b| b.is_ascii_digit())
            && v.parse::<u32>().is_ok_and(|n| n <= 100);
        ok.then(|| v.to_string())
    });
    if on_ac.is_none() && pct.is_none() {
        return None;
    }
    let (state, value) = if on_ac == Some(true) {
        (MonitorState::Ok, "AC Power".to_string())
    } else if let Some(p) = pct {
        (MonitorState::Info, format!("Battery {p}%"))
    } else {
        (MonitorState::Info, "Battery".to_string())
    };
    Some(Monitor::new(
        "power",
        "This Machine",
        "Power",
        state,
        value,
        None,
    ))
}

// ---------------------------------------------------------------- trusted helper

pub fn trusted_helper(name: &str, sibling_dir: Option<&Path>, home: &Path) -> Option<PathBuf> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    // SAFETY: geteuid has no preconditions and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    let mut candidates = Vec::new();
    if let Some(dir) = sibling_dir {
        candidates.push(dir.join(name));
    }
    candidates.push(home.join(".local/bin").join(name));
    candidates.into_iter().find(|path| {
        path.is_absolute()
            && path.symlink_metadata().is_ok_and(|m| {
                m.is_file() && m.uid() == uid && m.mode() & 0o022 == 0 && m.mode() & 0o100 != 0
            })
    })
}

pub fn trusted_sys(sibling: &Path, home: &Path) -> Option<PathBuf> {
    trusted_helper("baton-sys", Some(sibling), home)
}

/// Linux host monitors: prefer the trusted `baton-sys` helper, then read `/proc`, `/sys` and `df`.
pub async fn linux_monitors_at(home: &Path) -> Vec<Monitor> {
    let sibling = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    if let Some(helper) = trusted_helper("baton-sys", sibling.as_deref(), home) {
        let args = vec![
            join_string(&helper),
            "system-status".to_string(),
            join_string(home),
        ];
        let r = run_command(&args, &[], 4000, None).await;
        if r.code == 0 && !r.cut && !r.timed_out {
            if let Some(rows) = parse_monitor_rows(r.out.as_bytes()) {
                return rows;
            }
        }
    }

    let home_arg = join_string(home);
    let df = run_args(
        &["/usr/bin/df", "-Pk", "--", &home_arg],
        &[("LC_ALL", Some("C".to_string()))],
        4000,
    )
    .await;
    let free = free_gb_from_df(df.code, &df.out);

    let mem_text = text("/proc/meminfo", 8000).unwrap_or_default();
    let psi_text = text("/proc/pressure/memory", 1000).unwrap_or_default();
    let pct = avail_pct(&mem_text);
    let some10 = parse_psi_avg10(&psi_text, "some");
    let full10 = parse_psi_avg10(&psi_text, "full");
    let (mem_state, mem_detail) = linux_mem(pct, some10, full10);

    let mut out = vec![
        Monitor::new(
            "mem",
            "This Machine",
            "Memory available",
            mem_state,
            pct.map(|p| format!("{p}%"))
                .unwrap_or_else(|| "Unknown".into()),
            Some(mem_detail),
        ),
        disk_monitor(free),
    ];
    if let Some(power) = read_power_monitor_at(Path::new("/sys/class/power_supply")) {
        out.push(power);
    }
    out
}

pub async fn linux_monitors() -> Vec<Monitor> {
    linux_monitors_at(&home_dir()).await
}

pub async fn linux() -> Vec<Monitor> {
    linux_monitors().await
}

pub async fn local_host() -> Vec<Monitor> {
    linux_monitors().await
}
// ---------------------------------------------------------------- systemd --user monitors

/// Turn one `systemctl --user is-active <unit>` result into a monitor, or skip it.
pub fn systemd_monitor(
    unit: &str,
    label: &str,
    detail: &str,
    status: &str,
    code: i32,
) -> Option<Monitor> {
    let st = status.trim();
    if st.is_empty() || st == "inactive" || code == 4 {
        return None;
    }
    let state = match st {
        "active" => MonitorState::Ok,
        "failed" => MonitorState::Bad,
        _ => MonitorState::Warn,
    };
    Some(Monitor::new(
        format!("sd:{unit}"),
        "Background jobs",
        label,
        state,
        st,
        Some(detail.to_string()),
    ))
}

pub async fn systemd_unit(
    systemctl: &Path,
    unit: &str,
    label: &str,
    detail: &str,
) -> Option<Monitor> {
    let bin = join_string(systemctl);
    let r = run_args(&[&bin, "--user", "is-active", unit], &[], 3000).await;
    systemd_monitor(unit, label, detail, &r.out, r.code)
}

/// Linux `jobs` monitor: `baton.service` and `boot-update.timer` from `systemd --user`.
pub async fn jobs() -> Vec<Monitor> {
    systemd_jobs().await
}

pub async fn systemd_jobs() -> Vec<Monitor> {
    let systemctl = Path::new("/usr/bin/systemctl");
    if !systemctl.exists() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (unit, label, detail) in LINUX_UNITS {
        if let Some(m) = systemd_unit(systemctl, unit, label, detail).await {
            out.push(m);
        }
    }
    out
}

// ---------------------------------------------------------------- dates and shared log monitors

fn parse_uint(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<i64>().ok()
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

/// Small ISO-8601 parser for log timestamps (`YYYY-MM-DDTHH:MM:SSZ` and friends).
pub fn parse_date_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date, time_rest) = if let Some((d, t)) = s.split_once('T').or_else(|| s.split_once(' ')) {
        (d, Some(t))
    } else {
        (s, None)
    };
    let mut dp = date.split('-');
    let y = parse_uint(dp.next()?)?;
    let m = parse_uint(dp.next()?)?;
    let d = parse_uint(dp.next()?)?;
    if dp.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let mut secs = days_from_civil(y, m, d) * 86_400;
    let mut millis = 0i64;
    if let Some(t) = time_rest {
        let (body, offset_secs) = if let Some(body) = t.strip_suffix('Z') {
            (body, 0)
        } else if let Some(idx) = t.rfind(|c| c == '+' || c == '-') {
            let (body, off) = t.split_at(idx);
            let sign = if off.starts_with('-') { -1 } else { 1 };
            let mut op = off[1..].split(':');
            let oh = parse_uint(op.next()?)?;
            let om = op.next().and_then(parse_uint).unwrap_or(0);
            if op.next().is_some() || oh > 23 || om > 59 {
                return None;
            }
            (body, sign * (oh * 3600 + om * 60))
        } else {
            (t, 0)
        };
        let mut tp = body.split(':');
        let hh = parse_uint(tp.next()?)?;
        let mm = parse_uint(tp.next()?)?;
        let ss_part = tp.next()?;
        if tp.next().is_some() || hh > 23 || mm > 59 {
            return None;
        }
        let (sec_str, frac) = match ss_part.split_once('.') {
            Some((a, b)) => (a, Some(b)),
            None => (ss_part, None),
        };
        let ss = parse_uint(sec_str)?;
        if ss > 60 {
            return None;
        }
        if let Some(f) = frac {
            if f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let mut digits = f.chars().take(3).collect::<String>();
            while digits.len() < 3 {
                digits.push('0');
            }
            millis = digits.parse::<i64>().ok()?;
        }
        secs += hh * 3600 + mm * 60 + ss;
        secs -= offset_secs;
    }
    Some(secs * 1000 + millis)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClusterJob {
    pub name: String,
    pub state: String,
    pub time: String,
}

/// Parse the `jobs=[...]` entries of a cluster keepalive log line.
pub fn parse_cluster_jobs(content: &str) -> Vec<ClusterJob> {
    let mut out = Vec::new();
    for token in content.split_whitespace() {
        let token = token.trim_matches(|c| c == '[' || c == ']');
        let mut parts = token.splitn(4, ':');
        let Some(_slot) = parts.next() else { continue };
        let Some(name) = parts.next() else { continue };
        let Some(state) = parts.next() else { continue };
        let Some(time) = parts.next() else { continue };
        if name.is_empty()
            || state.is_empty()
            || time.is_empty()
            || !state.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
        {
            continue;
        }
        out.push(ClusterJob {
            name: name.to_string(),
            state: state.to_string(),
            time: time.to_string(),
        });
    }
    out
}

fn jobs_field(line: &str) -> Vec<ClusterJob> {
    let Some(start) = line.find("jobs=[") else {
        return Vec::new();
    };
    let rest = &line[start + "jobs=[".len()..];
    let Some(end) = rest.rfind(']') else {
        return Vec::new();
    };
    parse_cluster_jobs(&rest[..end])
}

pub fn link_monitors_at(home: &Path, now: i64) -> Option<Vec<Monitor>> {
    let p = home.join("workspace/automation/cluster/state/cluster_keepalive.log");
    let s = text(&p, 8000)?;
    if s.is_empty() {
        return None;
    }
    let l = s.trim().split('\n').last().unwrap_or("");
    let first = l.split(' ').next().unwrap_or("");
    let at = parse_date_ms(first)
        .filter(|v| *v != 0)
        .or_else(|| mtime_ms(&p));
    let up = l.contains("master=up");
    let jobs = jobs_field(l);
    let running: Vec<&ClusterJob> = jobs.iter().filter(|j| j.state == "RUNNING").collect();
    let waiting: Vec<&ClusterJob> = jobs.iter().filter(|j| j.state == "PENDING").collect();
    let old = mins_at(at, now) > 50.0;
    let path = join_string(&p);

    let cluster = Monitor {
        detail: Some(if up {
            "Checked every 30 minutes by your keepalive job.".into()
        } else {
            "Only you can reopen it (one-time password).".into()
        }),
        at,
        path: Some(path.clone()),
        action: (!up).then(|| MonitorAction {
            id: COPY_CLUSTER_LOGIN.into(),
            label: "Copy login command".into(),
        }),
        ..Monitor::new(
            "cluster",
            "Compute",
            "Cluster connection",
            if old {
                MonitorState::Warn
            } else if up {
                MonitorState::Ok
            } else {
                MonitorState::Warn
            },
            if old {
                "No recent check"
            } else if up {
                "Open"
            } else {
                "Closed"
            },
            None,
        )
    };

    let mut lines = Vec::new();
    for j in &running {
        lines.push(format!("{}  {}", j.name, j.time));
    }
    for j in &waiting {
        lines.push(format!("{}  waiting", j.name));
    }
    let fresh_up = up && !old;
    let jobs_monitor = Monitor {
        detail: (!lines.is_empty()).then(|| lines.join("\n")),
        at,
        path: Some(path),
        ..Monitor::new(
            "jobs",
            "Compute",
            "Cluster jobs",
            if fresh_up {
                MonitorState::Info
            } else {
                MonitorState::Off
            },
            if fresh_up {
                format!("{} running · {} waiting", running.len(), waiting.len())
            } else {
                "Unknown".into()
            },
            None,
        )
    };
    Some(vec![cluster, jobs_monitor])
}

pub fn link_monitors(home: &Path) -> Option<Vec<Monitor>> {
    link_monitors_at(home, now_ms())
}

pub fn runs_monitor_at(home: &Path, _now: i64) -> Option<Monitor> {
    let d = home.join("workspace/automation/cluster/state");
    let p = d.join("run_watch.log");
    let s = text(&p, 8000)?;
    if s.is_empty() {
        return None;
    }
    let l = s
        .trim()
        .split('\n')
        .filter(|x| !x.contains(" channel "))
        .last()
        .unwrap_or("");
    let done = d.join("run_watch.DONE").exists();
    let upper = l.to_ascii_uppercase();
    let state = if done {
        MonitorState::Off
    } else if upper.contains("PROBLEM") || upper.contains("FAIL") {
        MonitorState::Warn
    } else {
        MonitorState::Ok
    };
    let detail = clip(&strip_run_prefix(l), 220);
    let at = parse_date_ms(l.split(' ').next().unwrap_or(""))
        .filter(|v| *v != 0)
        .or_else(|| mtime_ms(&p));
    Some(Monitor {
        detail: Some(detail),
        at,
        path: Some(join_string(&p)),
        ..Monitor::new(
            "runs",
            "Compute",
            "Run watcher",
            state,
            if done { "Finished" } else { "Watching" },
            None,
        )
    })
}

fn strip_run_prefix(line: &str) -> String {
    let rest = match line.find(|c: char| c.is_whitespace()) {
        Some(i) => line[i..].trim_start(),
        None => "",
    };
    rest.strip_prefix("EVENT ").unwrap_or(rest).to_string()
}

pub fn runs_monitor(home: &Path) -> Option<Monitor> {
    runs_monitor_at(home, now_ms())
}
// ---------------------------------------------------------------- backup / coordination / sync

fn parse_archives(s: &str) -> Option<(String, String)> {
    let mut idx = 0;
    while let Some(rel) = s[idx..].find("**") {
        let start = idx + rel + 2;
        let a_len = s[start..]
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if a_len == 0 {
            idx = start;
            continue;
        }
        let after_a = start + a_len;
        if let Some(rest) = s[after_a..].strip_prefix(" of ") {
            let b_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
            if b_len > 0 && rest[b_len..].starts_with(" archives") {
                return Some((s[start..after_a].to_string(), rest[..b_len].to_string()));
            }
        }
        idx = start;
    }
    None
}

fn parse_current_state(s: &str) -> Option<String> {
    let marker = "Current state: ";
    let start = s.find(marker)? + marker.len();
    let rest = &s[start..];
    let end = rest.find('\n')?;
    let mut line = &rest[..end];
    if line.is_empty() {
        return None;
    }
    if let Some(stripped) = line.strip_suffix('.') {
        line = stripped;
    }
    if line.is_empty() {
        return None;
    }
    Some(line.to_string())
}

pub fn drive_monitor(home: &Path) -> Option<Monitor> {
    let p = home.join("workspace/automation/backup/queue/STATUS.md");
    let s = text(&p, 60_000)?;
    if s.is_empty() {
        return None;
    }
    let runs = s.contains("Background process: running");
    let counts = parse_archives(&s);
    let st = parse_current_state(&s);
    let done = counts.as_ref().is_some_and(|(a, b)| a == b);
    let state = if done || runs {
        MonitorState::Ok
    } else {
        MonitorState::Warn
    };
    let value = counts
        .as_ref()
        .map(|(a, b)| format!("{a} of {b} archives"))
        .unwrap_or_else(|| "Unknown".into());
    let detail = if done {
        "All archives verified.".to_string()
    } else if runs {
        format!("Now: {}", st.unwrap_or_else(|| "undefined".into()))
    } else {
        "Not running. After a restart it must be started again.".to_string()
    };
    Some(Monitor {
        detail: Some(detail),
        at: mtime_ms(&p),
        path: Some(join_string(&p)),
        ..Monitor::new("drive", "Backups", "Drive backup queue", state, value, None)
    })
}

fn field_from(text: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}:");
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(&prefix) {
            let captured = rest.trim_start_matches(' ');
            if captured.is_empty() {
                continue;
            }
            return Some(captured.trim().to_string());
        }
    }
    None
}

pub fn lease_monitor_at(home: &Path, labels: &[(String, String)]) -> Option<Monitor> {
    let p = home.join("workspace/simulations/coordination/ACTIVE.md");
    let s = text(&p, 60_000)?;
    if s.is_empty() {
        return None;
    }
    let g = |k: &str| field_from(&s, k);
    let account = g("account");
    let found = account
        .as_deref()
        .and_then(|id| labels.iter().find(|(aid, _)| aid == id));
    let holder = g("holder");
    let since = g("since");
    let session = g("session");
    let active = g("status").as_deref() == Some("active");
    let value = found
        .map(|(_, label)| label.clone())
        .or_else(|| holder.clone())
        .unwrap_or_else(|| "Unknown".into());
    let mut parts = Vec::new();
    if let Some(h) = holder.as_deref().filter(|h| !h.is_empty()) {
        parts.push(h.to_string());
    }
    if let Some(since) = since.as_deref().filter(|s| !s.is_empty()) {
        parts.push(format!("since {since}"));
    }
    let detail = format!(
        "{}\nOnly the holder changes the shared repository.",
        parts.join(" · ")
    );
    let link = match (found, session.as_deref()) {
        (Some((id, _)), Some(s)) if !s.is_empty() => Some(format!("{id}:{s}")),
        _ => None,
    };
    Some(Monitor {
        detail: Some(detail),
        at: mtime_ms(&p),
        path: Some(join_string(&p)),
        link,
        ..Monitor::new(
            "lease",
            "Coordination",
            "Write lease",
            if active {
                MonitorState::Info
            } else {
                MonitorState::Warn
            },
            value,
            None,
        )
    })
}

pub fn lease_monitor(home: &Path) -> Option<Monitor> {
    let accs = default_accounts();
    let labels: Vec<(String, String)> = accs
        .iter()
        .map(|a| (a.id.clone(), a.label.clone()))
        .collect();
    lease_monitor_at(home, &labels)
}

pub fn camp_monitor(home: &Path) -> Option<Monitor> {
    let d = home.join("workspace/batch/control");
    if !d.exists() {
        return None;
    }
    let stop = d.join("STOP").exists();
    Some(Monitor {
        detail: stop.then(|| "The last batch is archived.".to_string()),
        path: Some(join_string(
            &home.join("workspace/automation/batch/README.md"),
        )),
        ..Monitor::new(
            "batch",
            "Coordination",
            "Agent batch",
            if stop {
                MonitorState::Off
            } else {
                MonitorState::Warn
            },
            if stop { "Closed" } else { "Not stopped" },
            None,
        )
    })
}

pub fn sync_monitor_for(code: i32) -> Monitor {
    Monitor {
        path: None,
        ..Monitor::new(
            "sync",
            "Agents",
            "Shared instructions",
            if code != 0 {
                MonitorState::Warn
            } else {
                MonitorState::Ok
            },
            if code != 0 { "Out of date" } else { "In sync" },
            Some(if code != 0 {
                "Run instructions/sync.sh to update every agent.".into()
            } else {
                "The compute block is current in every agent's global instructions.".into()
            }),
        )
    }
}

pub async fn sync_check_at(home: &Path) -> Option<Monitor> {
    let p = home.join("workspace/automation/instructions/sync.sh");
    if !p.exists() {
        return None;
    }
    let script = join_string(&p);
    let r = run_args(&["/bin/bash", &script, "--check"], &[], 15_000).await;
    let mut m = sync_monitor_for(r.code);
    m.path = Some(join_string(
        &home.join("workspace/automation/instructions/shared.md"),
    ));
    Some(m)
}

static SYNC_CACHE: OnceLock<Mutex<(String, i64, Option<Monitor>)>> = OnceLock::new();

pub async fn sync_monitor_at(home: &Path, now: i64) -> Option<Monitor> {
    let p = home.join("workspace/automation/instructions/sync.sh");
    if !p.exists() {
        return None;
    }
    let key = join_string(home);
    let cache = SYNC_CACHE.get_or_init(|| Mutex::new((String::new(), 0, None)));
    {
        let state = cache.lock().unwrap_or_else(|e| e.into_inner());
        if state.0 == key && now - state.1 <= 3_600_000 && state.2.is_some() {
            return state.2.clone();
        }
    }
    let m = sync_check_at(home).await;
    {
        let mut state = cache.lock().unwrap_or_else(|e| e.into_inner());
        *state = (key, now, m.clone());
    }
    m
}

// ---------------------------------------------------------------- custom user scripts

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckOutput {
    pub code: i32,
    pub out: String,
}

/// Run one of the owner's read-only check scripts and return its combined output.
pub async fn check_in(id: &str, home: &Path) -> Result<CheckOutput, String> {
    let inf = inf(home);
    let c: Vec<String> = match id {
        "compute" => vec![join_string(&inf.join("cluster/check.sh"))],
        "accounts" => vec![join_string(&inf.join("accounts/check.sh"))],
        "capacity" => vec![
            "/usr/bin/python3".into(),
            "-I".into(),
            join_string(&inf.join("accounts/capacity.py")),
            "report".into(),
        ],
        _ => return Err("Unknown check".into()),
    };
    let mut args = Vec::new();
    if c[0].ends_with(".sh") {
        args.push("/bin/bash".to_string());
    }
    args.extend(c);
    let r = run_command(&args, &[], 60_000, None).await;
    let mut out = r.out;
    if !r.err.is_empty() {
        out.push('\n');
        out.push_str(&r.err);
    }
    Ok(CheckOutput {
        code: r.code,
        out: out.trim().to_string(),
    })
}

pub async fn check(id: &str) -> Result<CheckOutput, String> {
    check_in(id, &home_dir()).await
}

// ---------------------------------------------------------------- refresh and single monitor check

async fn collect_monitors(home: &Path) -> Vec<Monitor> {
    let mut out = linux_monitors_at(home).await;
    if let Some(ms) = link_monitors(home) {
        out.extend(ms);
    }
    if let Some(m) = runs_monitor(home) {
        out.push(m);
    }
    if let Some(m) = lease_monitor(home) {
        out.push(m);
    }
    if let Some(m) = camp_monitor(home) {
        out.push(m);
    }
    if let Some(m) = drive_monitor(home) {
        out.push(m);
    }
    out.extend(systemd_jobs().await);
    if let Some(m) = sync_monitor_at(home, now_ms()).await {
        out.push(m);
    }
    out
}

pub async fn refresh_systems_at(home: &Path, max_ms: i64) -> Vec<Monitor> {
    let _ = max_ms;
    collect_monitors(home).await
}

static LAST: OnceLock<Mutex<(Vec<Monitor>, i64)>> = OnceLock::new();

/// Cached all-monitor refresh, matching `refreshSystems(max)` in `core/systems.ts`.
pub async fn refresh_systems(max_ms: i64) -> Vec<Monitor> {
    let home = home_dir();
    let cache = LAST.get_or_init(|| Mutex::new((Vec::new(), 0)));
    let now = now_ms();
    {
        let state = cache.lock().unwrap_or_else(|e| e.into_inner());
        if now - state.1 < max_ms && !state.0.is_empty() {
            return state.0.clone();
        }
    }
    let list = collect_monitors(&home).await;
    {
        let mut state = cache.lock().unwrap_or_else(|e| e.into_inner());
        *state = (list.clone(), now_ms());
    }
    list
}

pub fn monitors() -> Vec<Monitor> {
    LAST.get_or_init(|| Mutex::new((Vec::new(), 0)))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .0
        .clone()
}

/// Refresh exactly one monitor by id. This is the single-monitor check used by callers that
/// only care about one kind of state.
pub async fn check_monitor_at(id: &str, home: &Path) -> Option<Monitor> {
    match id {
        "mem" | "disk" | "power" => linux_monitors_at(home)
            .await
            .into_iter()
            .find(|m| m.id == id),
        "cluster" | "jobs" => {
            // `jobs` is the cluster job summary; systemd units have `sd:` ids.
            link_monitors(home).and_then(|ms| ms.into_iter().find(|m| m.id == id))
        }
        "runs" => runs_monitor(home),
        "drive" => drive_monitor(home),
        "lease" => lease_monitor(home),
        "batch" => camp_monitor(home),
        "sync" => sync_monitor_at(home, now_ms()).await,
        other if other.starts_with("sd:") => {
            let unit = &other[3..];
            let spec = LINUX_UNITS.iter().find(|(u, _, _)| *u == unit)?;
            let systemctl = Path::new("/usr/bin/systemctl");
            if !systemctl.exists() {
                return None;
            }
            systemd_unit(systemctl, spec.0, spec.1, spec.2).await
        }
        _ => None,
    }
}

pub async fn check_monitor(id: &str) -> Option<Monitor> {
    check_monitor_at(id, &home_dir()).await
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp(tag: &str) -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "baton-systems-test-{}-{}-{}",
            std::process::id(),
            tag,
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parse_monitors_requires_well_formed_rows() {
        let rows = serde_json::json!([
            {"id":"mem","state":"info","group":"This Machine","label":"Available","value":"Unknown"}
        ]);
        assert_eq!(
            parse_monitors(rows.to_string().as_bytes()),
            Some(rows.clone())
        );
        let typed = parse_monitor_rows(rows.to_string().as_bytes()).unwrap();
        assert_eq!(typed.len(), 1);
        assert_eq!(typed[0].state, MonitorState::Info);
        for bad in [
            b"[".as_slice(),
            br#"{}"#,
            br#"[]"#,
            br#"[null]"#,
            br#"[{"id":"disk","state":"ok"}]"#,
            br#"[{"id":"other","state":"ok","group":"g","label":"l","value":"v"}]"#,
            br#"[{"id":"mem","state":"off","group":"g","label":"l","value":"v"}]"#,
        ] {
            assert_eq!(
                parse_monitors(bad),
                None,
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
    }

    #[test]
    fn monitor_serializes_like_typescript() {
        let m = Monitor {
            detail: Some("why".into()),
            path: Some("/tmp/x".into()),
            ..Monitor::new(
                "disk",
                "This Machine",
                "Free disk",
                MonitorState::Warn,
                "40 GB",
                None,
            )
        };
        let v = m.to_value();
        assert_eq!(v["id"], "disk");
        assert_eq!(v["state"], "warn");
        assert_eq!(v["value"], "40 GB");
        assert_eq!(v["detail"], "why");
        assert_eq!(v["path"], "/tmp/x");
        assert!(v.get("action").is_none());
        assert!(v.get("at").is_none());
    }

    #[test]
    fn meminfo_and_psi_parsers() {
        let mem = "MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n";
        assert_eq!(parse_meminfo_kb(mem, "MemTotal:"), Some(16384000));
        assert_eq!(parse_meminfo_kb(mem, "MemAvailable:"), Some(8192000));
        assert_eq!(avail_pct(mem), Some(50));
        assert_eq!(
            parse_meminfo_kb("MemTotal: 16384000 kB\n", "MemTotal:"),
            Some(16384000)
        );
        assert_eq!(
            parse_meminfo_kb("MemTotal:16384000 kB\n", "MemTotal:"),
            None
        );

        let psi = "some avg10=1.25 avg60=0.50 avg300=0.10 total=100\nfull avg10=0.05 avg60=0.00 avg300=0.00 total=5\n";
        assert_eq!(parse_psi_avg10(psi, "some"), Some(1.25));
        assert_eq!(parse_psi_avg10(psi, "full"), Some(0.05));
        for bad in ["somewhere avg10=1", "some avg10=NaN", "some avg10=-1"] {
            assert_eq!(parse_psi_avg10(bad, "some"), None, "{bad}");
        }
    }

    #[test]
    fn linux_memory_thresholds_and_detail() {
        assert_eq!(linux_mem(None, None, None).0, MonitorState::Info);
        assert_eq!(linux_mem(Some(50), None, None).0, MonitorState::Ok);
        assert_eq!(
            linux_mem(Some(50), None, None).1,
            "Hibernated agents use no memory."
        );
        assert_eq!(
            linux_mem(Some(12), Some(9.5), Some(0.0)).0,
            MonitorState::Ok
        );
        assert_eq!(
            linux_mem(Some(12), Some(10.0), Some(0.0)).0,
            MonitorState::Warn
        );
        assert_eq!(
            linux_mem(Some(12), Some(1.0), Some(0.0)).0,
            MonitorState::Ok
        );
        assert_eq!(
            linux_mem(Some(12), Some(1.0), Some(5.0)).0,
            MonitorState::Bad
        );
        assert_eq!(
            linux_mem(Some(8), Some(1.0), Some(0.0)).0,
            MonitorState::Warn
        );
        assert_eq!(
            linux_mem(Some(4), Some(1.0), Some(0.0)).0,
            MonitorState::Bad
        );
        assert_eq!(
            linux_mem(Some(50), Some(10.0), Some(0.0)).1,
            "PSI some 10% · full 0% (10s)"
        );
        assert_eq!(
            linux_mem(Some(50), Some(1.5), None).1,
            "PSI some 1.5% · full 0% (10s)"
        );
    }

    #[test]
    fn df_free_disk_parsing_and_thresholds() {
        let df = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 20000000 60000000 25% /\n";
        assert_eq!(free_gb_from_df(0, df), Some(57));
        assert_eq!(free_gb_from_df(1, df), None);
        assert_eq!(free_gb_from_df(0, "Filesystem\n"), None);
        assert_eq!(disk_monitor(None).state, MonitorState::Info);
        assert_eq!(disk_monitor(None).value, "Unknown");
        assert_eq!(disk_monitor(Some(29)).state, MonitorState::Bad);
        assert_eq!(disk_monitor(Some(49)).state, MonitorState::Warn);
        assert_eq!(disk_monitor(Some(50)).state, MonitorState::Ok);
        assert_eq!(disk_monitor(Some(50)).value, "50 GB");
        assert_eq!(
            disk_monitor(Some(50)).detail.as_deref(),
            Some("Your floors: 50 GB soft, 30 GB hard.")
        );
    }

    #[test]
    fn power_supply_monitor_reads_ac_and_battery() {
        let dir = tmp("power");
        fs::create_dir_all(dir.join("ACAD")).unwrap();
        fs::create_dir_all(dir.join("BAT0")).unwrap();
        fs::write(dir.join("ACAD/online"), "1\n").unwrap();
        fs::write(dir.join("BAT0/capacity"), "73\n").unwrap();
        let m = read_power_monitor_at(&dir).unwrap();
        assert_eq!(m.id, "power");
        assert_eq!(m.group, "This Machine");
        assert_eq!(m.label, "Power");
        assert_eq!(m.state, MonitorState::Ok);
        assert_eq!(m.value, "AC Power");
        assert!(m.detail.is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn power_supply_battery_only_and_invalid_values() {
        let dir = tmp("battery");
        fs::create_dir_all(dir.join("BAT1")).unwrap();
        fs::write(dir.join("BAT1/capacity"), "42\n").unwrap();
        let m = read_power_monitor_at(&dir).unwrap();
        assert_eq!(m.state, MonitorState::Info);
        assert_eq!(m.value, "Battery 42%");

        fs::write(dir.join("BAT1/capacity"), "101\n").unwrap();
        assert_eq!(read_power_monitor_at(&dir), None);

        fs::create_dir_all(dir.join("AC")).unwrap();
        fs::write(dir.join("AC/online"), "0\n").unwrap();
        fs::write(dir.join("BAT1/capacity"), "42\n").unwrap();
        let m = read_power_monitor_at(&dir).unwrap();
        assert_eq!(m.state, MonitorState::Info);
        assert_eq!(m.value, "Battery 42%");
        fs::write(dir.join("AC/online"), "?\n").unwrap();
        assert_eq!(read_power_monitor_at(&dir).unwrap().value, "Battery 42%");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn systemd_units_and_state_mapping() {
        assert_eq!(LINUX_UNITS[0].0, "baton.service");
        assert_eq!(LINUX_UNITS[1].0, "boot-update.timer");
        assert!(LINUX_UNITS.iter().any(|(u, l, d)| {
            *u == "baton.service" && *l == "Baton coordinator" && *d == "systemd --user service"
        }));
        assert!(LINUX_UNITS.iter().any(|(u, l, d)| {
            *u == "boot-update.timer" && *l == "Boot update check" && *d == "systemd --user timer"
        }));

        let active = systemd_monitor(
            "baton.service",
            "Baton coordinator",
            "systemd --user service",
            " active\n",
            0,
        )
        .unwrap();
        assert_eq!(active.id, "sd:baton.service");
        assert_eq!(active.group, "Background jobs");
        assert_eq!(active.state, MonitorState::Ok);
        assert_eq!(active.value, "active");
        assert_eq!(active.detail.as_deref(), Some("systemd --user service"));

        let failed = systemd_monitor(
            "boot-update.timer",
            "Boot update check",
            "systemd --user timer",
            "failed",
            3,
        )
        .unwrap();
        assert_eq!(failed.state, MonitorState::Bad);
        let activating = systemd_monitor("x.service", "X", "d", "activating", 3).unwrap();
        assert_eq!(activating.state, MonitorState::Warn);

        assert_eq!(systemd_monitor("x", "X", "d", "", 0), None);
        assert_eq!(systemd_monitor("x", "X", "d", "inactive", 3), None);
        assert_eq!(systemd_monitor("x", "X", "d", "active", 4), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn systemd_unit_runs_status_command_and_skips_inactive() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp("systemctl");
        let bin = dir.join("systemctl");
        fs::write(
            &bin,
            "#!/bin/sh\ncase \"$3\" in\n  baton.service) echo active;;\n  boot-update.timer) echo failed; exit 3;;\n  *) echo inactive; exit 4;;\nesac\n",
        )
        .unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();

        let active = systemd_unit(
            &bin,
            "baton.service",
            "Baton coordinator",
            "systemd --user service",
        )
        .await
        .unwrap();
        assert_eq!(active.state, MonitorState::Ok);
        let failed = systemd_unit(
            &bin,
            "boot-update.timer",
            "Boot update check",
            "systemd --user timer",
        )
        .await
        .unwrap();
        assert_eq!(failed.state, MonitorState::Bad);
        assert!(systemd_unit(&bin, "missing.service", "Missing", "none")
            .await
            .is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn custom_user_scripts_and_unknown_check() {
        let home = tmp("check");
        let scripts = home.join("workspace/automation/accounts");
        fs::create_dir_all(&scripts).unwrap();
        let script = scripts.join("check.sh");
        fs::write(
            &script,
            "#!/bin/bash\necho out-line\necho err-line >&2\nexit 7\n",
        )
        .unwrap();
        let r = check_in("accounts", &home).await.unwrap();
        assert_eq!(r.code, 7);
        assert_eq!(r.out, "out-line\n\nerr-line");
        assert_eq!(check_in("nope", &home).await.unwrap_err(), "Unknown check");
        fs::remove_dir_all(&home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn trusted_helper_accepts_only_private_executables() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tmp("helper");
        let local = dir.join(".local/bin");
        fs::create_dir_all(&local).unwrap();
        let bin = local.join("baton-sys");
        fs::write(&bin, []).unwrap();
        let sibling = dir.join("baton-sys");
        symlink(&bin, &sibling).unwrap();
        for mode in [0o600, 0o777, 0o775] {
            fs::set_permissions(&bin, fs::Permissions::from_mode(mode)).unwrap();
            assert_eq!(trusted_sys(&dir, &dir), None);
        }
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(trusted_sys(&dir, &dir), Some(bin.clone()));
        assert_eq!(trusted_helper("../baton-sys", Some(&dir), &dir), None);
        fs::remove_file(&sibling).unwrap();
        fs::copy(&bin, &sibling).unwrap();
        assert_eq!(trusted_sys(&dir, &dir), Some(sibling));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn link_and_run_monitors_parse_logs() {
        let home = tmp("link");
        let state = home.join("workspace/automation/cluster/state");
        fs::create_dir_all(&state).unwrap();
        fs::write(
            state.join("cluster_keepalive.log"),
            "2026-01-01T00:00:00Z master=up jobs=[1:train:RUNNING:01:00:00 2:eval:PENDING:00:00:10 3:done:COMPLETED:02:00:00]\n",
        )
        .unwrap();
        let now = parse_date_ms("2026-01-01T00:10:00Z").unwrap();
        let ms = link_monitors_at(&home, now).unwrap();
        assert_eq!(ms.len(), 2);
        let cluster = &ms[0];
        assert_eq!(cluster.id, "cluster");
        assert_eq!(cluster.state, MonitorState::Ok);
        assert_eq!(cluster.value, "Open");
        assert!(cluster.action.is_none());
        assert_eq!(
            cluster.at,
            Some(parse_date_ms("2026-01-01T00:00:00Z").unwrap())
        );
        let jobs = &ms[1];
        assert_eq!(jobs.id, "jobs");
        assert_eq!(jobs.state, MonitorState::Info);
        assert_eq!(jobs.value, "1 running · 1 waiting");
        assert_eq!(
            jobs.detail.as_deref(),
            Some("train  01:00:00\neval  waiting")
        );

        let old = link_monitors_at(&home, now + 60 * 60_000).unwrap();
        assert_eq!(old[0].state, MonitorState::Warn);
        assert_eq!(old[0].value, "No recent check");
        assert!(old[0].action.is_none());
        assert_eq!(old[1].state, MonitorState::Off);
        assert_eq!(old[1].value, "Unknown");

        fs::write(
            state.join("cluster_keepalive.log"),
            "2026-01-01T00:00:00Z master=down jobs=[]\n",
        )
        .unwrap();
        let closed = link_monitors_at(&home, now).unwrap();
        assert_eq!(closed[0].value, "Closed");
        assert_eq!(closed[0].action.as_ref().unwrap().id, COPY_CLUSTER_LOGIN);
        assert_eq!(closed[1].state, MonitorState::Off);

        fs::write(
            state.join("run_watch.log"),
            "2026-01-01T00:00:00Z channel noise\n2026-01-01T00:05:00Z EVENT all clear\n",
        )
        .unwrap();
        let run = runs_monitor_at(&home, now).unwrap();
        assert_eq!(run.id, "runs");
        assert_eq!(run.state, MonitorState::Ok);
        assert_eq!(run.value, "Watching");
        assert_eq!(run.detail.as_deref(), Some("all clear"));
        assert_eq!(
            run.path.as_deref(),
            Some(join_string(&state.join("run_watch.log")).as_str())
        );
        fs::write(
            state.join("run_watch.log"),
            "2026-01-01T00:05:00Z PROBLEM failed\n",
        )
        .unwrap();
        assert_eq!(
            runs_monitor_at(&home, now).unwrap().state,
            MonitorState::Warn
        );
        fs::write(state.join("run_watch.DONE"), "").unwrap();
        let done = runs_monitor_at(&home, now).unwrap();
        assert_eq!(done.state, MonitorState::Off);
        assert_eq!(done.value, "Finished");
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn cluster_jobs_parser_ignores_invalid_tokens() {
        let jobs = parse_cluster_jobs("1:a:RUNNING:t1 2:b:PENDING:t2 bad:token 3:c:lower:t3");
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].name, "a");
        assert_eq!(jobs[0].state, "RUNNING");
        assert_eq!(jobs[1].name, "b");
        assert_eq!(jobs_field("master=up jobs=[1:a:RUNNING:t1]").len(), 1);
        assert!(jobs_field("master=up").is_empty());
    }

    #[test]
    fn drive_monitor_parses_status_markdown() {
        let home = tmp("drive");
        let dir = home.join("workspace/automation/backup/queue");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("STATUS.md");
        fs::write(
            &p,
            "Background process: running\n**3 of 10 archives** done\nCurrent state: copying files.\n",
        )
        .unwrap();
        let m = drive_monitor(&home).unwrap();
        assert_eq!(m.state, MonitorState::Ok);
        assert_eq!(m.value, "3 of 10 archives");
        assert_eq!(m.detail.as_deref(), Some("Now: copying files"));

        fs::write(&p, "**10 of 10 archives**\n").unwrap();
        let done = drive_monitor(&home).unwrap();
        assert_eq!(done.state, MonitorState::Ok);
        assert_eq!(done.value, "10 of 10 archives");
        assert_eq!(done.detail.as_deref(), Some("All archives verified."));

        fs::write(&p, "Nothing running\n").unwrap();
        let idle = drive_monitor(&home).unwrap();
        assert_eq!(idle.state, MonitorState::Warn);
        assert_eq!(idle.value, "Unknown");
        assert_eq!(
            idle.detail.as_deref(),
            Some("Not running. After a restart it must be started again.")
        );
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn lease_and_batch_monitors() {
        let home = tmp("lease");
        let coord = home.join("workspace/simulations/coordination");
        fs::create_dir_all(&coord).unwrap();
        fs::write(
            coord.join("ACTIVE.md"),
            "account: claude-1\nholder: alice\nstatus: active\nsince: yesterday\nsession: s1\n",
        )
        .unwrap();
        let labels = vec![("claude-1".to_string(), "Claude 1".to_string())];
        let m = lease_monitor_at(&home, &labels).unwrap();
        assert_eq!(m.state, MonitorState::Info);
        assert_eq!(m.value, "Claude 1");
        assert_eq!(m.link.as_deref(), Some("claude-1:s1"));
        assert_eq!(
            m.detail.as_deref(),
            Some("alice · since yesterday\nOnly the holder changes the shared repository.")
        );
        fs::write(coord.join("ACTIVE.md"), "holder: bob\nstatus: paused\n").unwrap();
        let paused = lease_monitor_at(&home, &labels).unwrap();
        assert_eq!(paused.state, MonitorState::Warn);
        assert_eq!(paused.value, "bob");
        assert_eq!(paused.link, None);

        assert!(camp_monitor(&home).is_none());
        let control = home.join("workspace/batch/control");
        fs::create_dir_all(&control).unwrap();
        let open = camp_monitor(&home).unwrap();
        assert_eq!(open.state, MonitorState::Warn);
        assert_eq!(open.value, "Not stopped");
        fs::write(control.join("STOP"), "").unwrap();
        let closed = camp_monitor(&home).unwrap();
        assert_eq!(closed.state, MonitorState::Off);
        assert_eq!(closed.value, "Closed");
        assert_eq!(
            closed.detail.as_deref(),
            Some("The last batch is archived.")
        );
        fs::remove_dir_all(&home).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sync_monitor_classifies_script_exit() {
        let home = tmp("sync");
        let dir = home.join("workspace/automation/instructions");
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("sync.sh");
        fs::write(&script, "#!/bin/bash\nexit 0\n").unwrap();
        let now = now_ms();
        let ok = sync_monitor_at(&home, now).await.unwrap();
        assert_eq!(ok.state, MonitorState::Ok);
        assert_eq!(ok.value, "In sync");
        assert_eq!(
            ok.path.as_deref(),
            Some(join_string(&dir.join("shared.md")).as_str())
        );

        fs::write(&script, "#!/bin/bash\nexit 3\n").unwrap();
        // Share the same home but force a cache miss by waiting less than an hour is not possible:
        // check the pure classifier as well as the script path.
        let bad = sync_monitor_for(3);
        assert_eq!(bad.state, MonitorState::Warn);
        assert_eq!(bad.value, "Out of date");
        assert_eq!(
            bad.detail.as_deref(),
            Some("Run instructions/sync.sh to update every agent.")
        );

        let home2 = tmp("sync2");
        let dir2 = home2.join("workspace/automation/instructions");
        fs::create_dir_all(&dir2).unwrap();
        fs::write(dir2.join("sync.sh"), "#!/bin/bash\nexit 2\n").unwrap();
        let stale = sync_monitor_at(&home2, now).await.unwrap();
        assert_eq!(stale.state, MonitorState::Warn);
        assert_eq!(stale.value, "Out of date");
        fs::remove_dir_all(&home).unwrap();
        fs::remove_dir_all(&home2).unwrap();
    }

    #[tokio::test]
    async fn single_monitor_check_returns_only_requested_monitor() {
        let home = tmp("single");
        let m = check_monitor_at("disk", &home).await.unwrap();
        assert_eq!(m.id, "disk");
        assert!(check_monitor_at("batch", &home).await.is_none());
        let unknown = check_monitor_at("not-a-monitor", &home).await;
        assert!(unknown.is_none());
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn date_parser_handles_utc_and_offsets() {
        assert_eq!(parse_date_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_date_ms("1970-01-01T02:00:00+02:00"), Some(0));
        assert_eq!(parse_date_ms("1970-01-01T00:00:00.500Z"), Some(500));
        assert_eq!(parse_date_ms("2026-01-01"), Some(1_767_225_600_000));
        assert_eq!(parse_date_ms("bad"), None);
    }

    #[test]
    fn clip_matches_util_ts() {
        assert_eq!(clip("hello", 10), "hello");
        assert_eq!(clip("hello world", 6), "hello…");
        assert_eq!(clip("abcdef", 1), "…");
        assert_eq!(clip("abcdef", 0), "");
    }
}
