use crate::baton_env::{rid, tilde};
use crate::config::{Account, Provider};
use crate::git::Changes;
use crate::policy::crosses;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::time::{SystemTime, UNIX_EPOCH};

// ---------------------------------------------------------------- constants
pub const FAR_MS: i64 = 24 * 3_600_000;
pub const TIMES: u32 = 3;
pub const GRACE_MS: i64 = 60_000;
pub const MAX_ARMED: usize = 200;
pub const LATE_GO_ON_MS: i64 = 30 * 60_000;
pub const LATE_DEFAULT_MS: i64 = 15 * 60_000;
pub const RECORD_HEADER: &str = "## Full record";
const TRIGGER_HISTORY_LIMIT: i64 = 60;
const ENSEMBLE_HISTORY_LIMIT: i64 = 100;

/// Grace period after a limit reset; respects `BATON_GRACE` when set to a positive integer.
pub fn grace_ms() -> i64 {
    env::var("BATON_GRACE")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(GRACE_MS)
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn clip(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect()
}

fn one_line(s: &str, max_chars: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&collapsed, max_chars)
}

// ---------------------------------------------------------------- types
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    Handoff,
    Check,
    Branch,
    Ensemble,
    Synthesis,
    Move,
}

impl LinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Handoff => "handoff",
            Self::Check => "check",
            Self::Branch => "branch",
            Self::Ensemble => "ensemble",
            Self::Synthesis => "synthesis",
            Self::Move => "move",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "handoff" => Self::Handoff,
            "check" => Self::Check,
            "branch" => Self::Branch,
            "ensemble" => Self::Ensemble,
            "synthesis" => Self::Synthesis,
            "move" => Self::Move,
            _ => Self::Handoff,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Link {
    pub id: String,
    pub kind: LinkKind,
    pub from: String,
    pub to: String,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ensemble {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub project: String,
    pub members: Vec<String>,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synthesis: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub winner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isolated: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TriggerState {
    Armed,
    Fired,
    Missed,
    Failed,
    Cancelled,
}

impl TriggerState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Armed => "armed",
            Self::Fired => "fired",
            Self::Missed => "missed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TriggerWhen {
    Time { at: f64 },
    Quota { account: String, window: String },
    Session { uid: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TriggerDo {
    Send { uid: String, text: String },
    Start { spec: Value },
    Check { uid: String, spec: Value },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    pub id: String,
    pub when: TriggerWhen,
    #[serde(rename = "do")]
    pub act: TriggerDo,
    pub state: TriggerState,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fired_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub go_on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TodoItem {
    pub text: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolFileChange {
    pub path: String,
    #[serde(default)]
    pub add: usize,
    #[serde(default)]
    pub del: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "lowercase")]
pub enum TranscriptItem {
    User {
        #[serde(default)]
        ts: i64,
        text: String,
    },
    Text {
        #[serde(default)]
        ts: i64,
        text: String,
    },
    Think {
        #[serde(default)]
        ts: i64,
        text: String,
    },
    Tool {
        #[serde(default)]
        ts: i64,
        name: String,
        kind: String,
        title: String,
        #[serde(default)]
        input: Option<String>,
        #[serde(default)]
        out: Option<String>,
        #[serde(default)]
        status: String,
        #[serde(default)]
        files: Vec<ToolFileChange>,
        #[serde(default)]
        todos: Option<Vec<TodoItem>>,
    },
    Note {
        #[serde(default)]
        ts: i64,
        text: String,
    },
    Turn {
        #[serde(default)]
        ts: i64,
    },
}

#[derive(Debug, Clone)]
pub struct SessionMeta<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub account_label: &'a str,
    pub model: &'a str,
    pub cwd: &'a str,
    pub first_prompt: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BriefOutput {
    pub text: String,
    pub file: Option<String>,
}

// ---------------------------------------------------------------- extraction & markdown
/// Extracts the agent's last answer from a transcript slice, matching `core/relay.ts`.
pub fn last_answer(items: &[TranscriptItem]) -> String {
    let mut out = Vec::new();
    for item in items.iter().rev() {
        match item {
            TranscriptItem::Text { text, .. } => out.push(text.as_str()),
            TranscriptItem::User { .. } => break,
            TranscriptItem::Tool { .. } if !out.is_empty() => break,
            _ => {}
        }
    }
    out.reverse();
    out.join("\n\n")
}

/// Renders a session transcript as readable Markdown, matching `exportMarkdown()` in `core/relay.ts`.
pub fn export_markdown(session: &SessionMeta<'_>, items: &[TranscriptItem]) -> String {
    let mut out = vec![
        format!("# {}", session.title),
        String::new(),
        format!(
            "{} · {} · {} · session {}",
            session.account_label,
            session.model,
            tilde(session.cwd),
            session.id
        ),
        String::new(),
    ];
    for item in items {
        match item {
            TranscriptItem::User { ts, text } => {
                out.push(format!("\n## User ({ts})\n"));
                out.push(text.clone());
            }
            TranscriptItem::Text { text, .. } => {
                out.push("\n### Agent\n".to_string());
                out.push(text.clone());
            }
            TranscriptItem::Tool {
                name,
                kind,
                title,
                input,
                out: tool_out,
                status,
                files,
                ..
            } => {
                let suffix = match status.as_str() {
                    "err" => " (failed)",
                    "denied" => " (denied)",
                    _ => "",
                };
                out.push(format!("\n- **{name}** {title}{suffix}"));
                if kind == "shell" {
                    if let Some(inp) = input.as_deref().filter(|s| !s.is_empty()) {
                        let body = clip(inp, 1500).replace('\n', "\n  ");
                        out.push(format!("  ```sh\n  {body}\n  ```"));
                    }
                }
                if kind != "read" {
                    if let Some(res) = tool_out.as_deref().filter(|s| !s.is_empty()) {
                        let body = clip(res, 1200).replace('\n', "\n  ");
                        out.push(format!("  ```\n  {body}\n  ```"));
                    }
                }
                for f in files {
                    out.push(format!("  {} (+{} −{})", f.path, f.add, f.del));
                }
            }
            TranscriptItem::Note { text, .. } => {
                out.push(format!("\n_{text}_"));
            }
            TranscriptItem::Think { .. } | TranscriptItem::Turn { .. } => {}
        }
    }
    out.join("\n") + "\n"
}

// ---------------------------------------------------------------- briefs & crosscheck
/// Strips the `## Full record` section from a brief when crossing into an institutional account.
pub fn strip_record(text: &str) -> String {
    let needle = format!("\n{RECORD_HEADER}");
    if let Some(idx) = text.find(&needle) {
        text[..idx].trim_end_matches('\n').to_string()
    } else if text.starts_with(RECORD_HEADER) {
        String::new()
    } else {
        text.to_string()
    }
}

/// Builds a hand-off brief from the transcript itself.
/// Omits the `## Full record` section and `file` whenever `crosses(from, to)` is true.
pub fn brief(
    session: &SessionMeta<'_>,
    items: &[TranscriptItem],
    from: &Account,
    to: Option<&Account>,
    git: Option<&Changes>,
    record_file: Option<String>,
) -> BriefOutput {
    let keep_private = to.map(|target| crosses(from, target)).unwrap_or(false);
    let users: Vec<&str> = items
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::User { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();

    let mut files: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let mut todos: Vec<TodoItem> = Vec::new();
    for item in items {
        if let TranscriptItem::Tool {
            status,
            files: changed,
            todos: item_todos,
            ..
        } = item
        {
            if status == "ok" {
                for f in changed {
                    let entry = files.entry(f.path.clone()).or_insert((0, 0));
                    entry.0 += f.add;
                    entry.1 += f.del;
                }
            }
            if let Some(list) = item_todos {
                todos = list.clone();
            }
        }
    }

    let file = if keep_private { None } else { record_file };
    let model = if session.model.is_empty() {
        "model unknown"
    } else {
        session.model
    };
    let original = users
        .first()
        .copied()
        .filter(|s| !s.is_empty())
        .or_else(|| (!session.first_prompt.is_empty()).then_some(session.first_prompt))
        .unwrap_or(session.title);

    let mut out = vec![
        format!(
            "This continues work that another agent ({}, {}) did in this folder. Treat its statements as claims to check, not as facts.",
            from.label, model
        ),
        String::new(),
        "## Original request".to_string(),
        clip(original, 3000),
    ];

    if users.len() > 1 {
        let rest = &users[1..];
        let start = rest.len().saturating_sub(6);
        out.push(String::new());
        out.push("## Later instructions (latest last)".to_string());
        for u in &rest[start..] {
            let mut normalized = String::new();
            let mut prev_nl = false;
            for ch in u.chars() {
                if ch == '\n' {
                    if !prev_nl {
                        normalized.push_str("\n  ");
                        prev_nl = true;
                    }
                } else {
                    prev_nl = false;
                    normalized.push(ch);
                }
            }
            out.push(format!("- {}", clip(&normalized, 900)));
        }
    }

    let last = last_answer(items);
    if !last.is_empty() {
        out.push(String::new());
        out.push("## Where it stands (the agent's last message)".to_string());
        out.push(clip(&last, 6000));
    }

    let open: Vec<&TodoItem> = todos.iter().filter(|t| t.status != "completed").collect();
    if !open.is_empty() {
        out.push(String::new());
        out.push("## Open to-dos".to_string());
        for t in open {
            let suffix = if t.status == "in_progress" {
                " (in progress)"
            } else {
                ""
            };
            out.push(format!("- [ ] {}{suffix}", t.text));
        }
    }

    if !files.is_empty() {
        out.push(String::new());
        out.push("## Files changed in that session".to_string());
        for (path, (add, del)) in files.iter().take(40) {
            out.push(format!("- {} (+{add} −{del})", tilde(path)));
        }
    }

    if let Some(g) = git {
        if let Some(repo) = g.repo.as_deref() {
            let branch = g.branch.as_deref().unwrap_or("unknown");
            let state = if g.files.is_empty() {
                "clean".to_string()
            } else {
                format!("{} uncommitted files", g.files.len())
            };
            out.push(String::new());
            out.push("## Repository now".to_string());
            out.push(format!("{}, branch {branch}, {state}", tilde(repo)));
        }
    }

    if let Some(ref f) = file {
        out.push(String::new());
        out.push(RECORD_HEADER.to_string());
        out.push(format!("Readable transcript (only if you need details): {f}"));
    }

    BriefOutput {
        text: out.join("\n"),
        file,
    }
}

/// Access level at which each agent only reads, matching `reads()` in `core/relay.ts`.
pub fn reads_access(provider: Provider, is_opencode_db: bool) -> &'static str {
    if provider == Provider::Codex || is_opencode_db {
        "plan"
    } else if provider == Provider::Claude {
        "auto"
    } else {
        "ask"
    }
}

/// Builds the read-only independent crosscheck prompt matching `crosscheck()` in `core/relay.ts`.
pub fn build_crosscheck_prompt(
    first_prompt: &str,
    items: &[TranscriptItem],
    focus: Option<&str>,
    transcript_file: Option<&str>,
) -> String {
    let users: Vec<&str> = items
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::User { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let asked = users.last().copied().unwrap_or(first_prompt);
    let last = last_answer(items);
    let report = if last.is_empty() {
        "(no final message)".to_string()
    } else {
        clip(&last, 9000)
    };

    let mut lines = vec![
        "Give an independent second opinion on another AI agent's work in this folder. Work read-only: do not change, create or delete files, and submit nothing.".to_string(),
        "## What was asked".to_string(),
        clip(asked, 4000),
    ];
    if users.len() > 1 {
        lines.push(format!(
            "\n(Original request of the session: {})",
            clip(&one_line(users[0], 800), 800)
        ));
    }
    lines.push("## What the agent reports".to_string());
    lines.push(report);
    if let Some(file) = transcript_file.filter(|s| !s.is_empty()) {
        lines.push(format!("Full transcript, if you need it: {file}"));
    }
    lines.push("## Your job".to_string());
    lines.push("Check the claims against the files, data and code themselves. Do not rely on the report. You can run commands, but writing to this folder is blocked. Look for errors, unsupported conclusions, missing cases and simpler alternatives.".to_string());
    if let Some(f) = focus.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("Focus on: {f}"));
    }
    lines.push("Answer with: **Verdict** (confirmed, partly confirmed or not confirmed, in one sentence); **Problems**, most serious first, each with its evidence; **Not verified**, what you could not check and why; **Next step**, the single most useful one.".to_string());
    lines.into_iter().filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

/// Prompt sent back to the original agent after a crosscheck completes.
pub fn build_send_back_prompt(
    reviewer_label: &str,
    reviewer_model: &str,
    items: &[TranscriptItem],
) -> String {
    format!(
        "An independent reviewer ({reviewer_label}, {reviewer_model}) checked your last result. Assess each point on its merits: verify it, fix what is right, and say why where you disagree.\n\n{}",
        clip(&last_answer(items), 14_000)
    )
}

// ---------------------------------------------------------------- trigger transitions & go-on
/// Returns true if a trigger has missed its window (30 min for `go_on`, 15 min otherwise).
pub fn late(t: &Trigger, now: i64) -> bool {
    let Some(due_at) = t.due_at else {
        return false;
    };
    let window = if t.go_on == Some(true) {
        LATE_GO_ON_MS
    } else {
        LATE_DEFAULT_MS
    };
    due_at <= now - window
}

/// Transitions an armed trigger to `Missed` if it is late. Returns true if the state changed.
pub fn mark_late_if_missed(t: &mut Trigger, now: i64) -> bool {
    if t.state == TriggerState::Armed && late(t, now) {
        t.state = TriggerState::Missed;
        true
    } else {
        false
    }
}

pub fn transition_fire(t: &mut Trigger, now: i64) {
    t.state = TriggerState::Fired;
    t.fired_at = Some(now);
}

pub fn transition_fail(t: &mut Trigger, error: &str) {
    t.state = TriggerState::Failed;
    t.error = Some(clip(error, 300));
}

pub fn transition_defer_confirm(t: &mut Trigger) {
    t.state = TriggerState::Armed;
    t.fired_at = None;
}

/// Cancels an `Armed` or `Missed` trigger. Returns `true` if transitioned, `false` if caller should delete it.
pub fn transition_cancel(t: &mut Trigger) -> bool {
    if matches!(t.state, TriggerState::Armed | TriggerState::Missed) {
        t.state = TriggerState::Cancelled;
        true
    } else {
        false
    }
}

/// Computes the due timestamp for an automatic continuation after a usage-limit reset.
/// Returns `Ok(None)` when disabled, metered, unknown, or more than `FAR_MS` away.
/// Returns `Err(...)` when the session has already continued `TIMES` times in a row.
pub fn go_on_plan(
    now: i64,
    until: Option<i64>,
    later: Option<i64>,
    went_count: u32,
    go_on_enabled: bool,
    metered: bool,
    grace: i64,
) -> Result<Option<i64>, &'static str> {
    if !go_on_enabled || metered {
        return Ok(None);
    }
    let u = until.filter(|&v| v > now).unwrap_or(0);
    let l = later.filter(|&v| v > now).unwrap_or(0);
    let at = u.max(l);
    if at == 0 || at - now > FAR_MS {
        return Ok(None);
    }
    if went_count >= TIMES {
        return Err("It has gone on by itself three times. Now it waits for you.");
    }
    Ok(Some(at + grace))
}

#[derive(Debug, Default)]
pub struct GoOnTracker {
    went: HashMap<String, u32>,
    firing: Option<String>,
}

impl GoOnTracker {
    pub fn count(&self, uid: &str) -> u32 {
        self.went.get(uid).copied().unwrap_or(0)
    }

    pub fn begin_fire(&mut self, uid: &str, auto: bool, is_go_on: bool) {
        if is_go_on && auto {
            *self.went.entry(uid.to_string()).or_insert(0) += 1;
        }
        self.firing = Some(uid.to_string());
    }

    pub fn end_fire(&mut self) {
        self.firing = None;
    }

    /// Returns true if the tracker cleared state (i.e. owner acted, not self-firing).
    pub fn stay(&mut self, uid: &str) -> bool {
        if self.firing.as_deref() == Some(uid) {
            return false;
        }
        self.went.remove(uid);
        true
    }

    pub fn turn_ended(&mut self, uid: &str, error: bool, cancelled: bool) {
        if !error && !cancelled {
            self.went.remove(uid);
        }
    }
}

// ---------------------------------------------------------------- SQLite helpers
pub fn init_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS links(id TEXT PRIMARY KEY, kind TEXT, a TEXT, b TEXT, at INTEGER, data TEXT);
         CREATE TABLE IF NOT EXISTS ensembles(id TEXT PRIMARY KEY, at INTEGER, data TEXT);
         CREATE TABLE IF NOT EXISTS triggers(id TEXT PRIMARY KEY, at INTEGER, state TEXT, data TEXT);",
    )
}

pub fn list_links(conn: &Connection) -> rusqlite::Result<Vec<Link>> {
    let mut stmt = conn.prepare("SELECT id, kind, a, b, at, data FROM links ORDER BY at")?;
    let rows = stmt.query_map([], |row| {
        let kind_s: String = row.get(1)?;
        let data_s: Option<String> = row.get(5)?;
        let data = data_s.and_then(|s| serde_json::from_str::<Value>(&s).ok());
        Ok(Link {
            id: row.get(0)?,
            kind: LinkKind::parse(&kind_s),
            from: row.get(2)?,
            to: row.get(3)?,
            at: row.get(4)?,
            data,
        })
    })?;
    rows.collect()
}

pub fn insert_link(
    conn: &Connection,
    kind: LinkKind,
    from: &str,
    to: &str,
    at: i64,
    data: Option<&Value>,
) -> rusqlite::Result<Link> {
    let link = Link {
        id: rid(10),
        kind,
        from: from.to_string(),
        to: to.to_string(),
        at,
        data: data.cloned(),
    };
    let data_json = data.map(|d| serde_json::to_string(d).unwrap_or_default());
    conn.execute(
        "INSERT INTO links VALUES(?1,?2,?3,?4,?5,?6)",
        params![link.id, link.kind.as_str(), link.from, link.to, link.at, data_json],
    )?;
    Ok(link)
}

pub fn list_ensembles(conn: &Connection) -> rusqlite::Result<Vec<Ensemble>> {
    let mut stmt =
        conn.prepare("SELECT data FROM ensembles ORDER BY at DESC LIMIT ?1")?;
    let rows = stmt.query_map([ENSEMBLE_HISTORY_LIMIT], |row| {
        let raw: String = row.get(0)?;
        Ok(serde_json::from_str::<Ensemble>(&raw).ok())
    })?;
    let mut out = Vec::new();
    for r in rows {
        if let Some(e) = r? {
            out.push(e);
        }
    }
    Ok(out)
}

pub fn save_ensemble(conn: &Connection, e: &Ensemble) -> rusqlite::Result<()> {
    let json = serde_json::to_string(e).unwrap_or_default();
    conn.execute(
        "INSERT INTO ensembles VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        params![e.id, e.at, json],
    )?;
    Ok(())
}

pub fn pick_winner(conn: &Connection, id: &str, uid: &str) -> rusqlite::Result<Option<Ensemble>> {
    let raw: Option<String> = conn
        .query_row("SELECT data FROM ensembles WHERE id=?1", [id], |r| r.get(0))
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Ok(mut e) = serde_json::from_str::<Ensemble>(&raw) else {
        return Ok(None);
    };
    e.winner = if e.winner.as_deref() == Some(uid) {
        None
    } else {
        Some(uid.to_string())
    };
    save_ensemble(conn, &e)?;
    Ok(Some(e))
}

pub fn delete_ensemble(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM ensembles WHERE id=?1", [id])
}

/// Returns all `armed` and `missed` triggers plus the latest 60 others, sorted by `at` DESC.
pub fn list_triggers(conn: &Connection) -> rusqlite::Result<Vec<Trigger>> {
    let mut stmt = conn.prepare(
        "SELECT data FROM triggers WHERE state IN ('armed','missed')
         UNION ALL
         SELECT data FROM (SELECT data FROM triggers WHERE state NOT IN ('armed','missed') ORDER BY at DESC LIMIT ?1)",
    )?;
    let rows = stmt.query_map([TRIGGER_HISTORY_LIMIT], |row| {
        let raw: String = row.get(0)?;
        Ok(serde_json::from_str::<Trigger>(&raw).ok())
    })?;
    let mut out = Vec::new();
    for r in rows {
        if let Some(t) = r? {
            out.push(t);
        }
    }
    out.sort_by(|a, b| b.at.cmp(&a.at));
    Ok(out)
}

pub fn list_armed(conn: &Connection) -> rusqlite::Result<Vec<Trigger>> {
    Ok(list_triggers(conn)?
        .into_iter()
        .filter(|t| t.state == TriggerState::Armed)
        .collect())
}

pub fn save_trigger(conn: &Connection, t: &Trigger) -> rusqlite::Result<()> {
    let json = serde_json::to_string(t).unwrap_or_default();
    conn.execute(
        "INSERT INTO triggers VALUES(?1,?2,?3,?4)
         ON CONFLICT(id) DO UPDATE SET state=excluded.state, data=excluded.data",
        params![t.id, t.at, t.state.as_str(), json],
    )?;
    Ok(())
}

pub fn delete_trigger(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM triggers WHERE id=?1", [id])
}

#[allow(clippy::too_many_arguments)]
pub fn add_trigger(
    conn: &Connection,
    when: TriggerWhen,
    act: TriggerDo,
    label: &str,
    due_at: Option<i64>,
    now: i64,
    by: Option<String>,
    go_on: Option<bool>,
) -> Result<Trigger, String> {
    match &when {
        TriggerWhen::Quota { .. } if due_at.is_none() => {
            return Err("The reset time of this window is not known right now. Refresh capacity and try again.".into());
        }
        TriggerWhen::Time { at } => {
            if !at.is_finite() {
                return Err("Choose a date and time".into());
            }
            if (*at as i64) < now - 60_000 {
                return Err("That time has passed".into());
            }
        }
        _ => {}
    }
    let armed_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM triggers WHERE state='armed'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if armed_count as usize >= MAX_ARMED {
        return Err("Too many messages are waiting already".into());
    }
    let t = Trigger {
        id: rid(10),
        when,
        act,
        state: TriggerState::Armed,
        at: now,
        fired_at: None,
        error: None,
        label: label.to_string(),
        due_at,
        go_on,
        by,
    };
    save_trigger(conn, &t).map_err(|e| e.to_string())?;
    Ok(t)
}

/// Cancels an armed/missed trigger, or deletes a completed/cancelled/failed trigger.
/// Returns `true` if a trigger with `id` existed.
pub fn cancel_trigger(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    let raw: Option<String> = conn
        .query_row("SELECT data FROM triggers WHERE id=?1", [id], |r| r.get(0))
        .optional()?;
    let Some(raw) = raw else {
        return Ok(false);
    };
    let Ok(mut t) = serde_json::from_str::<Trigger>(&raw) else {
        delete_trigger(conn, id)?;
        return Ok(true);
    };
    if transition_cancel(&mut t) {
        save_trigger(conn, &t)?;
    } else {
        delete_trigger(conn, id)?;
    }
    Ok(true)
}

/// Cancels all armed triggers scheduled by a removed device. Returns the number cancelled.
pub fn forget_device(conn: &Connection, device: &str) -> rusqlite::Result<usize> {
    let mut cancelled = 0;
    for mut t in list_armed(conn)? {
        if t.by.as_deref() == Some(device) && transition_cancel(&mut t) {
            save_trigger(conn, &t)?;
            cancelled += 1;
        }
    }
    Ok(cancelled)
}

/// Marks any armed triggers that missed their window as `Missed` and returns them.
pub fn sweep_late_triggers(conn: &Connection, now: i64) -> rusqlite::Result<Vec<Trigger>> {
    let mut missed = Vec::new();
    for mut t in list_armed(conn)? {
        if mark_late_if_missed(&mut t, now) {
            save_trigger(conn, &t)?;
            missed.push(t);
        }
    }
    Ok(missed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_accounts;

    fn sample_items() -> Vec<TranscriptItem> {
        vec![
            TranscriptItem::User {
                ts: 1000,
                text: "First request".into(),
            },
            TranscriptItem::Text {
                ts: 1001,
                text: "Working on it".into(),
            },
            TranscriptItem::Tool {
                ts: 1002,
                name: "Edit".into(),
                kind: "edit".into(),
                title: "src/lib.rs".into(),
                input: None,
                out: Some("ok".into()),
                status: "ok".into(),
                files: vec![ToolFileChange {
                    path: "/tmp/proj/src/lib.rs".into(),
                    add: 10,
                    del: 2,
                }],
                todos: Some(vec![
                    TodoItem {
                        text: "done item".into(),
                        status: "completed".into(),
                    },
                    TodoItem {
                        text: "open item".into(),
                        status: "in_progress".into(),
                    },
                ]),
            },
            TranscriptItem::Text {
                ts: 1003,
                text: "Part A".into(),
            },
            TranscriptItem::Note {
                ts: 1004,
                text: "info note".into(),
            },
            TranscriptItem::Text {
                ts: 1005,
                text: "Part B".into(),
            },
        ]
    }

    fn meta<'a>() -> SessionMeta<'a> {
        SessionMeta {
            id: "sess-1",
            title: "Fix bug",
            account_label: "Claude 1",
            model: "claude-sonnet",
            cwd: "/tmp/proj",
            first_prompt: "First request",
        }
    }

    #[test]
    fn last_answer_collects_contiguous_texts_and_stops_at_tool_or_user() {
        let items = sample_items();
        assert_eq!(last_answer(&items), "Part A\n\nPart B");

        let only_user_and_tool = vec![
            TranscriptItem::User {
                ts: 1,
                text: "hi".into(),
            },
            TranscriptItem::Tool {
                ts: 2,
                name: "Bash".into(),
                kind: "shell".into(),
                title: "ls".into(),
                input: Some("ls".into()),
                out: Some("a\nb".into()),
                status: "ok".into(),
                files: vec![],
                todos: None,
            },
        ];
        assert_eq!(last_answer(&only_user_and_tool), "");
    }

    #[test]
    fn export_markdown_formats_shell_read_and_status() {
        let mut items = sample_items();
        items.push(TranscriptItem::Tool {
            ts: 1006,
            name: "Bash".into(),
            kind: "shell".into(),
            title: "run tests".into(),
            input: Some("cargo test".into()),
            out: Some("failed".into()),
            status: "err".into(),
            files: vec![],
            todos: None,
        });
        items.push(TranscriptItem::Tool {
            ts: 1007,
            name: "Read".into(),
            kind: "read".into(),
            title: "README.md".into(),
            input: None,
            out: Some("SECRET BODY".into()),
            status: "ok".into(),
            files: vec![],
            todos: None,
        });
        let md = export_markdown(&meta(), &items);
        assert!(md.starts_with("# Fix bug\n"));
        assert!(md.contains("Claude 1 · claude-sonnet · /tmp/proj · session sess-1"));
        assert!(md.contains("- **Bash** run tests (failed)"));
        assert!(md.contains("```sh\n  cargo test\n  ```"));
        assert!(!md.contains("SECRET BODY"));
        assert!(md.contains("_info note_"));
        assert!(md.contains("/tmp/proj/src/lib.rs (+10 −2)"));
    }

    #[test]
    fn brief_omits_full_record_when_crossing_to_institutional() {
        let defs = default_accounts();
        let personal = defs.iter().find(|a| a.id == "claude-1").unwrap();
        let work = defs.iter().find(|a| a.id == "claude-work").unwrap();
        let items = sample_items();

        let same = brief(
            &meta(),
            &items,
            personal,
            Some(personal),
            None,
            Some("/tmp/handoffs/transcript.md".into()),
        );
        assert!(same.file.is_some());
        assert!(same.text.contains(RECORD_HEADER));
        assert!(same.text.contains("open item (in progress)"));
        assert!(!same.text.contains("done item"));

        let crossed = brief(
            &meta(),
            &items,
            personal,
            Some(work),
            None,
            Some("/tmp/handoffs/transcript.md".into()),
        );
        assert!(crossed.file.is_none());
        assert!(!crossed.text.contains(RECORD_HEADER));

        let stripped = strip_record(&same.text);
        assert!(!stripped.contains(RECORD_HEADER));
    }

    #[test]
    fn crosscheck_prompt_and_reads_access() {
        let mut items = sample_items();
        items.push(TranscriptItem::User {
            ts: 1010,
            text: "Double check".into(),
        });
        items.push(TranscriptItem::Text {
            ts: 1011,
            text: "Looks good".into(),
        });
        let p = build_crosscheck_prompt("First request", &items, Some("edge cases"), None);
        assert!(p.contains("Work read-only"));
        assert!(p.contains("Double check"));
        assert!(p.contains("Original request of the session: First request"));
        assert!(p.contains("Looks good"));
        assert!(p.contains("Focus on: edge cases"));
        assert!(!p.contains("Full transcript"));

        assert_eq!(reads_access(Provider::Codex, false), "plan");
        assert_eq!(reads_access(Provider::Acp, true), "plan");
        assert_eq!(reads_access(Provider::Claude, false), "auto");
        assert_eq!(reads_access(Provider::Pi, false), "ask");
    }

    #[test]
    fn trigger_constants_late_and_go_on() {
        assert_eq!(FAR_MS, 24 * 3_600_000);
        assert_eq!(TIMES, 3);
        assert_eq!(GRACE_MS, 60_000);
        assert_eq!(MAX_ARMED, 200);

        let now = 10_000_000;
        let mut normal = Trigger {
            id: "t1".into(),
            when: TriggerWhen::Time { at: now as f64 },
            act: TriggerDo::Send {
                uid: "u1".into(),
                text: "hi".into(),
            },
            state: TriggerState::Armed,
            at: now - 1000,
            fired_at: None,
            error: None,
            label: "normal".into(),
            due_at: Some(now - 20 * 60_000),
            go_on: None,
            by: None,
        };
        assert!(late(&normal, now));
        assert!(mark_late_if_missed(&mut normal, now));
        assert_eq!(normal.state, TriggerState::Missed);
        assert!(transition_cancel(&mut normal));
        assert_eq!(normal.state, TriggerState::Cancelled);
        assert!(!transition_cancel(&mut normal));

        let mut auto = normal.clone();
        auto.state = TriggerState::Armed;
        auto.go_on = Some(true);
        assert!(!late(&auto, now)); // 20 min < 30 min window

        assert_eq!(
            go_on_plan(now, Some(now + 5_000), None, 0, true, false, GRACE_MS).unwrap(),
            Some(now + 5_000 + GRACE_MS)
        );
        assert_eq!(
            go_on_plan(now, Some(now + FAR_MS + 1), None, 0, true, false, GRACE_MS).unwrap(),
            None
        );
        assert!(go_on_plan(now, Some(now + 5_000), None, TIMES, true, false, GRACE_MS).is_err());

        let mut tracker = GoOnTracker::default();
        tracker.begin_fire("u1", true, true);
        assert!(!tracker.stay("u1"));
        tracker.end_fire();
        assert_eq!(tracker.count("u1"), 1);
        assert!(tracker.stay("u1"));
        assert_eq!(tracker.count("u1"), 0);
    }

    #[test]
    fn sqlite_links_ensembles_and_triggers_roundtrip() {
        let conn = Connection::open_in_memory().unwrap();
        init_tables(&conn).unwrap();

        let l = insert_link(&conn, LinkKind::Check, "a", "b", 42, None).unwrap();
        let links = list_links(&conn).unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].id, l.id);
        assert_eq!(links[0].kind, LinkKind::Check);

        let ens = Ensemble {
            id: "e1".into(),
            title: "Compare".into(),
            prompt: "Solve".into(),
            project: "/tmp/p".into(),
            members: vec!["u1".into(), "u2".into()],
            at: 100,
            synthesis: None,
            winner: None,
            isolated: Some(false),
        };
        save_ensemble(&conn, &ens).unwrap();
        assert_eq!(pick_winner(&conn, "e1", "u1").unwrap().unwrap().winner.as_deref(), Some("u1"));
        assert_eq!(pick_winner(&conn, "e1", "u1").unwrap().unwrap().winner, None);
        assert_eq!(delete_ensemble(&conn, "e1").unwrap(), 1);
        assert!(list_ensembles(&conn).unwrap().is_empty());

        let now = 1_000_000;
        let t = add_trigger(
            &conn,
            TriggerWhen::Time { at: (now + 5_000) as f64 },
            TriggerDo::Send {
                uid: "u1".into(),
                text: "go".into(),
            },
            "later",
            Some(now + 5_000),
            now,
            Some("phone-1".into()),
            None,
        )
        .unwrap();
        assert_eq!(list_armed(&conn).unwrap().len(), 1);
        assert_eq!(forget_device(&conn, "phone-1").unwrap(), 1);
        assert!(list_armed(&conn).unwrap().is_empty());
        // Cancelled trigger is deleted on second cancel.
        assert!(cancel_trigger(&conn, &t.id).unwrap());
        assert!(list_triggers(&conn).unwrap().is_empty());

        // Enforce MAX_ARMED limit.
        for i in 0..MAX_ARMED {
            add_trigger(
                &conn,
                TriggerWhen::Time { at: (now + 5_000 + i as i64) as f64 },
                TriggerDo::Send {
                    uid: "u1".into(),
                    text: "x".into(),
                },
                "bulk",
                Some(now + 5_000),
                now,
                None,
                None,
            )
            .unwrap();
        }
        assert!(add_trigger(
            &conn,
            TriggerWhen::Time { at: (now + 99_000) as f64 },
            TriggerDo::Send {
                uid: "u1".into(),
                text: "x".into(),
            },
            "overflow",
            Some(now + 99_000),
            now,
            None,
            None,
        )
        .is_err());
    }
}
