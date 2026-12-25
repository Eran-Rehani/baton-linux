//! Deny-by-default phone RPC allowlist and outbound redaction, matching `core/remote.ts`.
//!
//! Everything not listed in [`RULES`] is refused. A phone cannot open terminals,
//! change settings or accounts, trust a folder, allow paid models, make lasting
//! permission rules, or raise an agent above the level the owner chose on the Mac.

use crate::baton_env::{expand, home_dir, tilde};
use crate::config::{Access, Account, Prefs};
use crate::devices::Scope;
use crate::policy::{is_metered, Verdict};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

/// A refusal that is part of normal use: shown on the phone, not logged as a fault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denied(pub String);

impl Denied {
    pub fn new(why: impl Into<String>) -> Self {
        Self(why.into())
    }
}

impl fmt::Display for Denied {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Denied {}

pub type Result<T> = std::result::Result<T, Denied>;

fn no<T>(why: impl Into<String>) -> Result<T> {
    Err(Denied::new(why))
}

const NULL: Value = Value::Null;

fn prop<'a>(v: &'a Value, key: &str) -> &'a Value {
    v.get(key).unwrap_or(&NULL)
}

fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn char_len(s: &str) -> usize {
    s.chars().count()
}

fn text(v: &Value, max: usize, what: &str) -> Result<String> {
    let s = v
        .as_str()
        .ok_or_else(|| Denied::new(format!("Missing: {what}")))?;
    if char_len(s) > max {
        return no(format!("Too long: {what}"));
    }
    Ok(s.to_string())
}

fn maybe(v: &Value, max: usize, what: &str) -> Result<Option<String>> {
    if v.is_null() || v.as_str() == Some("") {
        return Ok(None);
    }
    Ok(Some(text(v, max, what)?))
}

/// Nullish coalescing to an empty string, then the same bounds as `text`.
fn text_or_empty(v: &Value, max: usize, what: &str) -> Result<String> {
    if v.is_null() {
        Ok(String::new())
    } else {
        text(v, max, what)
    }
}

fn number_value(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

/// JavaScript-ish unary `+`: numbers, booleans, numeric strings, null and one-item arrays.
fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        Value::Null => Some(0.0),
        Value::Array(a) => {
            if a.is_empty() {
                Some(0.0)
            } else if a.len() == 1 {
                js_number(&a[0])
            } else {
                None
            }
        }
        Value::Object(_) => None,
    }
}

fn insert_opt(map: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(v) = value {
        map.insert(key.to_string(), v);
    }
}

// ---------------------------------------------------------------- remote snapshots

/// The slice of core state the phone door checks. Kept as JSON values for sessions,
/// caps, triggers and links, matching the wire shapes in `core/types.ts`.
#[derive(Debug, Clone, Default)]
pub struct RemoteState {
    pub prefs: Prefs,
    pub accounts: Vec<Account>,
    pub sessions: Vec<Value>,
    pub caps: HashMap<String, Value>,
    pub triggers: Vec<Value>,
    pub links: Vec<Value>,
}

impl RemoteState {
    pub fn session(&self, uid: &str) -> Option<&Value> {
        self.sessions
            .iter()
            .find(|s| s.get("uid").and_then(Value::as_str) == Some(uid))
    }

    pub fn account(&self, id: &str) -> Option<&Account> {
        self.accounts.iter().find(|a| a.id == id)
    }
}

// ---------------------------------------------------------------- permission levels

pub const LEVELS: [Access; 5] = [
    Access::Plan,
    Access::Ask,
    Access::Edits,
    Access::Auto,
    Access::Full,
];

pub fn access_str(a: Access) -> &'static str {
    match a {
        Access::Plan => "plan",
        Access::Ask => "ask",
        Access::Edits => "edits",
        Access::Auto => "auto",
        Access::Full => "full",
    }
}

pub fn access_index(a: Access) -> usize {
    match a {
        Access::Plan => 0,
        Access::Ask => 1,
        Access::Edits => 2,
        Access::Auto => 3,
        Access::Full => 4,
    }
}

pub fn index_of_access(s: &str) -> Option<usize> {
    LEVELS.iter().position(|a| access_str(*a) == s)
}

/// The highest level a phone may give: what the owner set as this agent's default
/// on the Mac, at least "ask", never full access. Always in `[1..=3]`.
pub fn top(id: &str, prefs: &Prefs) -> usize {
    let idx = prefs
        .defaults
        .get(id)
        .and_then(|d| d.access)
        .map(access_index)
        .unwrap_or(1);
    idx.max(1).min(3)
}

/// Always a definite level: what is left out would be filled in by the core with
/// the owner's own default, which may be full access.
pub fn access(id: &str, v: &Value, prefs: &Prefs) -> Result<&'static str> {
    if v.is_null() || v.as_str() == Some("") {
        let def = prefs
            .defaults
            .get(id)
            .and_then(|d| d.access)
            .map(access_index)
            .unwrap_or(1);
        let n = top(id, prefs).min(def);
        return Ok(access_str(LEVELS[n]));
    }
    let s = v
        .as_str()
        .ok_or_else(|| Denied::new("Unknown permission level"))?;
    let n = index_of_access(s).ok_or_else(|| Denied::new("Unknown permission level"))?;
    if n > top(id, prefs) {
        return no("Choose this permission level on the Mac");
    }
    Ok(access_str(LEVELS[n]))
}

// ---------------------------------------------------------------- rule table

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Spawns {
    No,
    One,
    Members,
}

#[derive(Debug, Clone, Copy)]
pub struct Rule {
    pub name: &'static str,
    /// Changes something: needs the "act" right and is written to the activity list.
    pub act: bool,
    /// Starts agents, now or later: limited more tightly.
    pub spawns: Spawns,
    /// Calls per minute, when lower than the general limit.
    pub max: Option<usize>,
}

impl Rule {
    const fn read(name: &'static str, max: Option<usize>) -> Self {
        Self {
            name,
            act: false,
            spawns: Spawns::No,
            max,
        }
    }

    const fn act(name: &'static str, spawns: Spawns, max: Option<usize>) -> Self {
        Self {
            name,
            act: true,
            spawns,
            max,
        }
    }
}

use Spawns::{Members, No, One};

/// The complete allowlist. Order matches `RULES` in `core/remote.ts`.
pub const RULES: &[Rule] = &[
    Rule::read("hello", None),
    Rule::read("boot", Some(30)),
    Rule::read("open", None),
    Rule::read("close", None),
    Rule::read("earlier", None),
    Rule::read("subagent", Some(30)),
    Rule::read("result", None),
    Rule::read("search", Some(60)),
    Rule::read("insights", Some(20)),
    Rule::read("quotaHistory", None),
    Rule::read("rank", None),
    Rule::read("caps", Some(12)),
    Rule::read("changes", Some(30)),
    Rule::read("files", Some(120)),
    Rule::read("folder", None),
    Rule::read("presence", None),
    Rule::read("refreshQuota", Some(3)),
    Rule::read("systems", Some(6)),
    Rule::read("machines", Some(12)),
    Rule::read("machineJob", Some(20)),
    Rule::read("machineLog", Some(20)),
    Rule::act("machineWatch", No, None),
    Rule::act("send", No, Some(20)),
    Rule::act("start", One, None),
    Rule::act("answer", No, None),
    Rule::act("configure", No, None),
    Rule::act("interrupt", No, None),
    Rule::act("release", No, None),
    Rule::act("unqueue", No, None),
    Rule::act("branch", One, None),
    Rule::act("takeover", One, None),
    Rule::act("pin", No, None),
    Rule::act("archive", No, None),
    Rule::act("rename", No, None),
    Rule::act("annotate", No, None),
    Rule::act("read", No, None),
    Rule::act("unread", No, None),
    Rule::read("brief", Some(20)),
    Rule::act("handoff", One, None),
    Rule::act("crosscheck", One, None),
    Rule::act("sendBack", No, None),
    Rule::act("ensemble", Members, None),
    Rule::act("synthesize", One, None),
    Rule::act("winner", No, None),
    Rule::act("dropEnsemble", No, None),
    Rule::act("trigger", One, None),
    Rule::act("cancelTrigger", No, None),
    Rule::act("fireTrigger", One, None),
];

/// All 48 methods a phone may ask for. Everything else is denied.
pub fn allowed() -> Vec<&'static str> {
    RULES.iter().map(|r| r.name).collect()
}

pub const ALLOWED_METHODS: &[&str] = &[
    "hello",
    "boot",
    "open",
    "close",
    "earlier",
    "subagent",
    "result",
    "search",
    "insights",
    "quotaHistory",
    "rank",
    "caps",
    "changes",
    "files",
    "folder",
    "presence",
    "refreshQuota",
    "systems",
    "machines",
    "machineJob",
    "machineLog",
    "machineWatch",
    "send",
    "start",
    "answer",
    "configure",
    "interrupt",
    "release",
    "unqueue",
    "branch",
    "takeover",
    "pin",
    "archive",
    "rename",
    "annotate",
    "read",
    "unread",
    "brief",
    "handoff",
    "crosscheck",
    "sendBack",
    "ensemble",
    "synthesize",
    "winner",
    "dropEnsemble",
    "trigger",
    "cancelTrigger",
    "fireTrigger",
];

pub fn allowed_methods() -> &'static [&'static str] {
    ALLOWED_METHODS
}

pub fn rule(method: &str) -> Option<&'static Rule> {
    RULES.iter().find(|r| r.name == method)
}

pub fn is_allowed(method: &str) -> bool {
    rule(method).is_some()
}

// ---------------------------------------------------------------- checking what comes in

fn session_uid(state: &RemoteState, v: &Value) -> Result<String> {
    let uid = text(v, 200, "session")?;
    if state.session(&uid).is_some() {
        Ok(uid)
    } else {
        no("This session no longer exists")
    }
}

fn agent_from<'a>(state: &'a RemoteState, v: &Value) -> Result<&'a Account> {
    let id = text(v, 60, "agent")?;
    let a = state
        .account(&id)
        .ok_or_else(|| Denied::new("This agent is not available"))?;
    if a.enabled && a.installed == Some(true) {
        Ok(a)
    } else {
        no("This agent is not available")
    }
}

pub fn agent<'a>(state: &'a RemoteState, v: &Value) -> Result<&'a Account> {
    agent_from(state, v)
}

/// Only folders in which agents have worked before. New places are opened on the
/// Mac, where the trust question is asked.
pub fn check_folder(v: &Value, sessions: &[Value]) -> Result<String> {
    let p = expand(&text(v, 1000, "folder")?)
        .to_string_lossy()
        .to_string();
    if !p.starts_with('/') {
        return no("Choose a folder");
    }
    if folder_trusted(&p, sessions) {
        Ok(p)
    } else {
        no("Open a new folder on the Mac first")
    }
}

/// Imported or automated sessions confer no trust in their folder.
pub fn folder_trusted(path: &str, sessions: &[Value]) -> bool {
    sessions.iter().any(|s| {
        let origin = s.get("origin").and_then(Value::as_str);
        if origin == Some("import") || origin == Some("automated") {
            return false;
        }
        s.get("cwd").and_then(Value::as_str) == Some(path)
            || s.get("project").and_then(Value::as_str) == Some(path)
    })
}

/// A session into which a phone may put work. What costs money or runs without
/// any question is continued on the Mac.
pub fn open_uid(state: &RemoteState, v: &Value) -> Result<String> {
    let uid = session_uid(state, v)?;
    let s = state
        .session(&uid)
        .ok_or_else(|| Denied::new("This session no longer exists"))?;
    if s.get("access").and_then(Value::as_str) == Some("full") {
        return no(
            "This session has full access. Lower its level first, or continue it on the Mac.",
        );
    }
    if let Some(a) = state.account(prop(s, "account").as_str().unwrap_or("")) {
        let mut model = prop(s, "model")
            .as_str()
            .filter(|m| !m.is_empty())
            .map(String::from);
        if model.is_none() && a.metered.as_ref().is_some_and(|m| !m.is_empty()) {
            model = state
                .caps
                .get(&a.id)
                .and_then(|c| c.get("defaultModel"))
                .and_then(Value::as_str)
                .filter(|m| !m.is_empty())
                .map(String::from);
        }
        if is_metered(a, model.as_deref()) {
            return no("This session's model bills per token. Continue it on the Mac.");
        }
    }
    Ok(uid)
}

pub fn model_for(state: &RemoteState, a: &Account, v: &Value) -> Result<Option<String>> {
    let Some(m) = maybe(v, 120, "model")? else {
        return Ok(None);
    };
    if is_metered(a, Some(&m)) {
        return no("This model bills per token. Use it on the Mac.");
    }
    let known = state
        .caps
        .get(&a.id)
        .and_then(|c| c.get("models"))
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter()
                .any(|x| x.get("id").and_then(Value::as_str) == Some(m.as_str()))
        });
    let is_default = state
        .prefs
        .defaults
        .get(&a.id)
        .and_then(|d| d.model.as_deref())
        == Some(m.as_str());
    if known || is_default {
        Ok(Some(m))
    } else {
        no("Unknown model")
    }
}

fn pictures(v: &Value) -> Result<Option<Value>> {
    let Some(arr) = v.as_array() else {
        return Ok(None);
    };
    if arr.is_empty() {
        return Ok(None);
    }
    let mut out = Vec::new();
    for item in arr.iter().take(8) {
        let path = text(prop(item, "path"), 400, "image")?;
        let mime = text(prop(item, "mime"), 40, "image")?;
        let name = maybe(prop(item, "name"), 120, "image")?;
        let mut m = Map::new();
        m.insert("path".into(), json!(path));
        m.insert("mime".into(), json!(mime));
        insert_opt(&mut m, "name", name.map(Value::String));
        out.push(Value::Object(m));
    }
    Ok(Some(Value::Array(out)))
}

/// Of all questions the core may ask, only the owner's own reserve can be
/// answered on a phone.
fn yes(v: &Value) -> Result<Vec<String>> {
    let list = v.as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mut out = Vec::new();
    for item in list.iter().take(6) {
        let k = text(item, 200, "confirmation")?;
        if k.starts_with("reserve:") {
            out.push(k);
        }
    }
    Ok(out)
}

fn spec(state: &RemoteState, p: &Value) -> Result<Map<String, Value>> {
    let a = agent_from(state, prop(p, "account"))?;
    let mut out = Map::new();
    out.insert("account".into(), json!(a.id));
    insert_opt(
        &mut out,
        "model",
        model_for(state, a, prop(p, "model"))?.map(Value::String),
    );
    insert_opt(
        &mut out,
        "effort",
        maybe(prop(p, "effort"), 20, "effort")?.map(Value::String),
    );
    out.insert(
        "access".into(),
        json!(access(&a.id, prop(p, "access"), &state.prefs)?),
    );
    out.insert("confirm".into(), json!(yes(prop(p, "confirm"))?));
    Ok(out)
}

const PROMPT: usize = 60_000;

/// The buttons a phone offers. Lasting rules and higher levels are given on the Mac.
pub fn choices(account: &str, pending: &Value, prefs: &Prefs) -> Vec<Value> {
    let pending_type = pending.get("type").and_then(Value::as_str).unwrap_or("");
    let list = pending
        .get("choices")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let top_n = top(account, prefs) as i32;
    let mut kept: Vec<Value> = Vec::new();
    for c in list {
        let kind = c.get("kind").and_then(Value::as_str).unwrap_or("");
        let id = c.get("id").and_then(Value::as_str).unwrap_or("");
        let lasting = js_truthy(c.get("lasting").unwrap_or(&NULL));
        let level: i32 = if pending_type == "plan" && id.starts_with("plan:") {
            index_of_access(&id[5..]).map(|n| n as i32).unwrap_or(-1)
        } else if kind == "always" || lasting {
            99
        } else {
            0
        };
        if kind == "deny" || level <= top_n {
            kept.push(c.clone());
        }
    }
    if kept
        .iter()
        .any(|c| c.get("kind").and_then(Value::as_str) == Some("allow"))
    {
        return kept;
    }
    if let Some(first) = kept
        .iter_mut()
        .find(|c| c.get("kind").and_then(Value::as_str) != Some("deny"))
    {
        if let Some(o) = first.as_object_mut() {
            o.insert("kind".into(), json!("allow"));
        }
    }
    kept
}

pub fn choices_for(account: &str, pending: &Value, prefs: &Prefs) -> Vec<Value> {
    choices(account, pending, prefs)
}

fn answer_clean(state: &RemoteState, p: &Value) -> Result<Value> {
    let uid = session_uid(state, prop(p, "uid"))?;
    let s = state
        .session(&uid)
        .ok_or_else(|| Denied::new("This session no longer exists"))?;
    let pid = prop(p, "id")
        .as_str()
        .ok_or_else(|| Denied::new("This was already answered"))?;
    let q = s
        .get("pending")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter()
                .find(|x| x.get("id").and_then(Value::as_str) == Some(pid))
        })
        .cloned()
        .ok_or_else(|| Denied::new("This was already answered"))?;
    let ans = prop(p, "answer");
    let a = if ans.is_object() { ans } else { &NULL };
    let c = text(prop(a, "choice"), 200, "answer")?;
    let say = maybe(prop(a, "text"), 8000, "text")?;
    let confirm = yes(prop(p, "confirm"))?;
    let qid = q.get("id").cloned().unwrap_or(Value::Null);

    if c == "deny" {
        let mut answer = Map::new();
        answer.insert("choice".into(), json!(c));
        insert_opt(&mut answer, "text", say.map(Value::String));
        return Ok(json!({
            "uid": uid,
            "id": qid,
            "answer": Value::Object(answer),
            "confirm": confirm,
        }));
    }
    if q.get("type").and_then(Value::as_str) == Some("question") {
        if c != "ok" {
            return no("Unknown answer");
        }
        let given = prop(a, "answers");
        let given = if given.is_object() { given } else { &NULL };
        let mut answers = Map::new();
        let questions = q
            .get("questions")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        for x in questions {
            let key = prop(x, "id").as_str().unwrap_or("");
            let gv = prop(given, key);
            let val = if gv.is_null() {
                String::new()
            } else {
                text(gv, 8000, "answer")?
            };
            answers.insert(key.to_string(), json!(val));
        }
        return Ok(json!({
            "uid": uid,
            "id": qid,
            "answer": { "choice": c, "answers": Value::Object(answers) },
            "confirm": confirm,
        }));
    }
    let account = prop(s, "account").as_str().unwrap_or("");
    let valid = choices(account, &q, &state.prefs)
        .iter()
        .any(|x| x.get("id").and_then(Value::as_str) == Some(c.as_str()));
    if !valid {
        return no("Choose this on the Mac");
    }
    let mut answer = Map::new();
    answer.insert("choice".into(), json!(c));
    insert_opt(&mut answer, "text", say.map(Value::String));
    Ok(json!({
        "uid": uid,
        "id": qid,
        "answer": Value::Object(answer),
        "confirm": confirm,
    }))
}

fn trigger_clean(state: &RemoteState, p: &Value) -> Result<Value> {
    let d = prop(p, "do");
    if d.get("type").and_then(Value::as_str) != Some("send") {
        return no("Only messages can be scheduled from a phone");
    }
    let w = prop(p, "when");
    let uid = open_uid(state, prop(d, "uid"))?;
    let wt = prop(w, "type").as_str();
    let when = if wt == Some("time")
        && matches!(prop(w, "at"), Value::Number(_))
        && prop(w, "at").as_f64().is_some_and(f64::is_finite)
    {
        let at = prop(w, "at").as_f64().unwrap_or(0.0);
        json!({ "type": "time", "at": number_value(at) })
    } else if wt == Some("quota") {
        let account = agent_from(state, prop(w, "account"))?.id.clone();
        let window = text(prop(w, "window"), 60, "window")?;
        json!({ "type": "quota", "account": account, "window": window })
    } else if wt == Some("session") {
        let suid = session_uid(state, prop(w, "uid"))?;
        json!({ "type": "session", "uid": suid })
    } else {
        return no("Choose when to send it");
    };
    let body = text(prop(d, "text"), PROMPT, "message")?;
    let label = text_or_empty(prop(p, "label"), 200, "label")?;
    Ok(json!({
        "when": when,
        "do": { "type": "send", "uid": uid, "text": body },
        "label": label,
    }))
}

/// Clean and validate one phone request. No limiter or side effects are involved;
/// `authorize` and `run_with` add the deny-by-default allowlist and rate limits.
pub fn clean(state: &RemoteState, method: &str, p: &Value, scope: Scope) -> Result<Value> {
    let prefs = &state.prefs;
    let Some(rule) = rule(method) else {
        return no("This works on the Mac only");
    };
    if rule.act && scope != Scope::Act {
        return no("This phone may only look");
    }
    match method {
        "hello" => Ok(json!({})),
        "boot" => Ok(json!({})),
        "open" | "close" | "result" | "changes" | "interrupt" | "release" | "takeover" | "read"
        | "unread" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            Ok(json!({ "uid": uid }))
        }
        "earlier" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let before = text(prop(p, "before"), 200, "position")?;
            let until = maybe(prop(p, "until"), 200, "position")?;
            let mut m = Map::new();
            m.insert("uid".into(), json!(uid));
            m.insert("before".into(), json!(before));
            insert_opt(&mut m, "until", until.map(Value::String));
            Ok(Value::Object(m))
        }
        "subagent" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let agent = text(prop(p, "agent"), 200, "agent")?;
            Ok(json!({ "uid": uid, "agent": agent }))
        }
        "search" => {
            let q = text(prop(p, "q"), 200, "search")?;
            Ok(json!({ "q": q }))
        }
        "insights" => {
            let n = js_number(prop(p, "days"));
            let days = match n {
                Some(v) if v == 7.0 || v == 30.0 || v == 90.0 => number_value(v),
                _ => json!(0),
            };
            Ok(json!({ "days": days }))
        }
        "quotaHistory" => {
            let account = agent_from(state, prop(p, "account"))?.id.clone();
            let raw = js_number(prop(p, "hours")).unwrap_or(f64::NAN);
            let hours = if !raw.is_finite() || raw == 0.0 {
                24.0
            } else {
                raw
            };
            let hours = hours.max(1.0).min(24.0 * 14.0);
            Ok(json!({ "account": account, "hours": number_value(hours) }))
        }
        "rank" => {
            let cwd = text(prop(p, "cwd"), 1000, "folder")?;
            Ok(json!({ "cwd": cwd }))
        }
        "caps" => {
            let account = agent_from(state, prop(p, "account"))?.id.clone();
            Ok(json!({ "account": account }))
        }
        "files" => {
            let cwd = check_folder(prop(p, "cwd"), &state.sessions)?;
            let qv = prop(p, "q");
            let q = if qv.is_null() {
                String::new()
            } else {
                text(qv, 200, "search")?
            };
            Ok(json!({ "cwd": cwd, "q": q }))
        }
        "folder" => {
            let path = check_folder(prop(p, "path"), &state.sessions)?;
            Ok(json!({ "path": path }))
        }
        "presence" => {
            let uid = if prop(p, "uid").is_null() || scope != Scope::Act {
                Value::Null
            } else {
                Value::String(text(prop(p, "uid"), 200, "session")?)
            };
            let focused = matches!(prop(p, "focused"), Value::Bool(true));
            Ok(json!({ "uid": uid, "focused": focused }))
        }
        "refreshQuota" | "systems" | "machines" => Ok(json!({})),
        "machineJob" | "machineLog" => {
            let id = text(prop(p, "id"), 60, "machine")?;
            let job = text(prop(p, "job"), 40, "job")?;
            Ok(json!({ "id": id, "job": job }))
        }
        "machineWatch" => {
            let id = text(prop(p, "id"), 60, "machine")?;
            let job = text(prop(p, "job"), 80, "job")?;
            let on = matches!(prop(p, "on"), Value::Bool(true));
            Ok(json!({ "id": id, "job": job, "on": on }))
        }
        "send" => {
            let uid = open_uid(state, prop(p, "uid"))?;
            let body = text(prop(p, "text"), PROMPT, "message")?;
            let images = pictures(prop(p, "images"))?;
            let mode = if prop(p, "mode").as_str() == Some("queue") {
                "queue"
            } else {
                "steer"
            };
            let confirm = yes(prop(p, "confirm"))?;
            let mut m = Map::new();
            m.insert("uid".into(), json!(uid));
            m.insert("text".into(), json!(body));
            insert_opt(&mut m, "images", images);
            m.insert("mode".into(), json!(mode));
            m.insert("confirm".into(), json!(confirm));
            Ok(Value::Object(m))
        }
        "start" => {
            let mut m = spec(state, p)?;
            let cwd = check_folder(prop(p, "cwd"), &state.sessions)?;
            let prompt = text(prop(p, "prompt"), PROMPT, "message")?;
            let images = pictures(prop(p, "images"))?;
            let worktree = matches!(prop(p, "worktree"), Value::Bool(true));
            m.insert("cwd".into(), json!(cwd));
            m.insert("prompt".into(), json!(prompt));
            insert_opt(&mut m, "images", images);
            m.insert("worktree".into(), json!(worktree));
            Ok(Value::Object(m))
        }
        "answer" => answer_clean(state, p),
        "configure" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let s = state
                .session(&uid)
                .ok_or_else(|| Denied::new("This session no longer exists"))?;
            let aid = prop(s, "account").as_str().unwrap_or("");
            let a = state
                .account(aid)
                .ok_or_else(|| Denied::new("This agent is not available"))?;
            let set_in = prop(p, "set");
            let set_obj = if set_in.is_object() { set_in } else { &NULL };
            let mut set = Map::new();
            if let Some(v) = set_obj.as_object().and_then(|o| o.get("model")) {
                match model_for(state, a, v)? {
                    Some(model) => {
                        set.insert("model".into(), json!(model));
                    }
                    None => return no("Choose a model"),
                }
            }
            if let Some(v) = set_obj.as_object().and_then(|o| o.get("effort")) {
                match maybe(v, 20, "effort")? {
                    Some(effort) => {
                        set.insert("effort".into(), json!(effort));
                    }
                    None => return no("Choose an effort"),
                }
            }
            if let Some(v) = set_obj.as_object().and_then(|o| o.get("access")) {
                if !js_truthy(v) {
                    return no("Choose a permission level");
                }
                let lvl = access(&a.id, v, prefs)?;
                set.insert("access".into(), json!(lvl));
            }
            Ok(json!({ "uid": uid, "set": Value::Object(set) }))
        }
        "unqueue" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let id = text(prop(p, "id"), 80, "message")?;
            Ok(json!({ "uid": uid, "id": id }))
        }
        "branch" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let s = state
                .session(&uid)
                .ok_or_else(|| Denied::new("This session no longer exists"))?;
            let account = prop(s, "account").as_str().unwrap_or("");
            let access_val = prop(s, "access");
            let level_str = if js_truthy(access_val) {
                access_val.as_str().unwrap_or("")
            } else {
                "ask"
            };
            let idx = index_of_access(level_str).map(|n| n as i32).unwrap_or(-1);
            let level = idx.max(0) as usize;
            let level = level.min(top(account, prefs));
            let prompt = maybe(prop(p, "prompt"), PROMPT, "message")?;
            let mut confirm = if prop(s, "origin").as_str() == Some("import") {
                yes(prop(p, "confirm"))?
            } else {
                let mut c = vec![format!(
                    "folder:{}|{}",
                    account,
                    prop(s, "cwd").as_str().unwrap_or("")
                )];
                c.extend(yes(prop(p, "confirm"))?);
                c
            };
            let mut over = Map::new();
            over.insert("access".into(), json!(access_str(LEVELS[level])));
            over.insert("confirm".into(), json!(std::mem::take(&mut confirm)));
            let mut m = Map::new();
            m.insert("uid".into(), json!(uid));
            insert_opt(&mut m, "prompt", prompt.map(Value::String));
            m.insert("over".into(), Value::Object(over));
            Ok(Value::Object(m))
        }
        "pin" | "archive" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let v = matches!(prop(p, "v"), Value::Bool(true));
            Ok(json!({ "uid": uid, "v": v }))
        }
        "rename" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let title = text(prop(p, "title"), 200, "title")?;
            Ok(json!({ "uid": uid, "title": title }))
        }
        "annotate" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let note = text(prop(p, "note"), 5000, "note")?;
            Ok(json!({ "uid": uid, "note": note }))
        }
        "brief" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let account_val = prop(p, "account");
            let account = if js_truthy(account_val) {
                Some(agent_from(state, account_val)?.id.clone())
            } else {
                None
            };
            let mut m = Map::new();
            m.insert("uid".into(), json!(uid));
            insert_opt(&mut m, "account", account.map(Value::String));
            Ok(Value::Object(m))
        }
        "handoff" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let mut m = spec(state, p)?;
            let mode = if prop(p, "mode").as_str() == Some("move") {
                "move"
            } else {
                "brief"
            };
            let body = maybe(prop(p, "text"), 100_000, "brief")?;
            let instruction = maybe(prop(p, "instruction"), PROMPT, "instruction")?;
            m.insert("uid".into(), json!(uid));
            m.insert("mode".into(), json!(mode));
            insert_opt(&mut m, "text", body.map(Value::String));
            insert_opt(&mut m, "instruction", instruction.map(Value::String));
            Ok(Value::Object(m))
        }
        "crosscheck" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let mut no_access = p.clone();
            if let Some(o) = no_access.as_object_mut() {
                o.remove("access");
            }
            let mut m = spec(state, &no_access)?;
            let focus = maybe(prop(p, "focus"), 5000, "focus")?;
            m.insert("uid".into(), json!(uid));
            insert_opt(&mut m, "focus", focus.map(Value::String));
            Ok(Value::Object(m))
        }
        "sendBack" => {
            let uid = session_uid(state, prop(p, "uid"))?;
            let link = state.links.iter().find(|x| {
                x.get("to").and_then(Value::as_str) == Some(uid.as_str())
                    && x.get("kind").and_then(Value::as_str) == Some("check")
            });
            if let Some(l) = link {
                open_uid(state, prop(l, "from"))?;
            }
            let confirm = yes(prop(p, "confirm"))?;
            Ok(json!({ "uid": uid, "confirm": confirm }))
        }
        "ensemble" => {
            let prompt = text(prop(p, "prompt"), PROMPT, "message")?;
            let images = pictures(prop(p, "images"))?;
            let cwd = check_folder(prop(p, "cwd"), &state.sessions)?;
            let isolate = matches!(prop(p, "isolate"), Value::Bool(true));
            let members_in = prop(p, "members");
            let raw_members = members_in.as_array().map(Vec::as_slice).unwrap_or(&[]);
            let mut members = Vec::new();
            for m in raw_members.iter().take(5) {
                let mut s = spec(state, m)?;
                s.remove("confirm");
                members.push(Value::Object(s));
            }
            let confirm = yes(prop(p, "confirm"))?;
            let mut out = Map::new();
            out.insert("prompt".into(), json!(prompt));
            insert_opt(&mut out, "images", images);
            out.insert("cwd".into(), json!(cwd));
            out.insert("isolate".into(), json!(isolate));
            out.insert("members".into(), Value::Array(members));
            out.insert("confirm".into(), json!(confirm));
            Ok(Value::Object(out))
        }
        "synthesize" => {
            let id = text(prop(p, "id"), 40, "comparison")?;
            let mut no_access = p.clone();
            if let Some(o) = no_access.as_object_mut() {
                o.remove("access");
            }
            let mut m = Map::new();
            m.insert("id".into(), json!(id));
            m.extend(spec(state, &no_access)?);
            let instruction = maybe(prop(p, "instruction"), 5000, "text")?;
            insert_opt(&mut m, "instruction", instruction.map(Value::String));
            Ok(Value::Object(m))
        }
        "winner" => {
            let id = text(prop(p, "id"), 40, "comparison")?;
            let uid = session_uid(state, prop(p, "uid"))?;
            Ok(json!({ "id": id, "uid": uid }))
        }
        "dropEnsemble" => {
            let id = text(prop(p, "id"), 40, "comparison")?;
            Ok(json!({ "id": id }))
        }
        "trigger" => trigger_clean(state, p),
        "cancelTrigger" => {
            let id = text(prop(p, "id"), 40, "message")?;
            Ok(json!({ "id": id }))
        }
        "fireTrigger" => {
            let id = text(prop(p, "id"), 40, "message")?;
            let trigger = state.triggers.iter().find(|x| {
                if x.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                    return false;
                }
                let st = x.get("state").and_then(Value::as_str);
                st == Some("armed")
                    || (st == Some("missed") && js_truthy(x.get("goOn").unwrap_or(&NULL)))
            });
            let Some(t) = trigger else {
                return no("This message is no longer waiting");
            };
            if t.get("do")
                .and_then(|d| d.get("type"))
                .and_then(Value::as_str)
                != Some("send")
            {
                return no("This message is no longer waiting");
            }
            let d = prop(t, "do");
            open_uid(state, prop(d, "uid"))?;
            let confirm = yes(prop(p, "confirm"))?;
            Ok(json!({ "id": id, "confirm": confirm }))
        }
        _ => no("This works on the Mac only"),
    }
}

// ---------------------------------------------------------------- limits

const KEYS: usize = 300;
const REMEMBER: i64 = 24 * 3600_000;

#[derive(Debug, Clone)]
struct OnceEntry {
    at: i64,
    result: std::result::Result<Value, Denied>,
}

/// Sliding-window rate limiter plus the at-most-once answer cache for acting calls.
#[derive(Debug, Clone, Default)]
pub struct RateLimiter {
    seen: HashMap<String, Vec<i64>>,
    once: HashMap<String, VecDeque<(String, OnceEntry)>>,
}

impl RateLimiter {
    /// At most `limit` calls in `window_ms`, per key. `now` is in milliseconds.
    pub fn under_at(&mut self, key: &str, limit: usize, window_ms: i64, now: i64) -> bool {
        let list = self.seen.entry(key.to_string()).or_default();
        list.retain(|x| *x > now - window_ms);
        if list.len() >= limit {
            return false;
        }
        list.push(now);
        true
    }

    pub fn under(&mut self, key: &str, limit: usize, window_ms: i64) -> bool {
        self.under_at(key, limit, window_ms, now_ms())
    }

    pub fn reset(&mut self) {
        self.seen.clear();
        self.once.clear();
    }

    pub fn cached_once(&self, device: &str, key: &str) -> Option<Result<Value>> {
        self.once
            .get(device)
            .and_then(|q| q.iter().find(|(k, _)| k == key))
            .map(|(_, e)| e.result.clone())
    }

    fn remember_once(
        &mut self,
        device: &str,
        key: &str,
        result: std::result::Result<Value, Denied>,
        now: i64,
    ) {
        let q = self.once.entry(device.to_string()).or_default();
        q.push_back((key.to_string(), OnceEntry { at: now, result }));
        // The oldest come first in a Map in core/remote.ts; here in a deque.
        while q.len() > KEYS
            || q.front()
                .is_some_and(|(_, e)| now.saturating_sub(e.at) > REMEMBER)
        {
            q.pop_front();
        }
    }
}

fn spawn_count(rule: &Rule, q: &Value) -> usize {
    match rule.spawns {
        Spawns::No => 0,
        Spawns::One => 1,
        Spawns::Members => q
            .get("members")
            .and_then(Value::as_array)
            .map(|a| a.len())
            .unwrap_or(0),
    }
}

fn too_many<T>() -> Result<T> {
    no("Too many requests. Wait a moment.")
}

/// Check the allowlist, rights, and the general limit, returning the rule.
fn begin(
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    now: i64,
) -> Result<Rule> {
    let Some(r) = rule(method) else {
        return no("This works on the Mac only");
    };
    let r = *r;
    if r.act && scope != Scope::Act {
        return no("This phone may only look");
    }
    if !limiter.under_at(device_id, 600, 60_000, now) {
        return too_many();
    }
    Ok(r)
}

fn after_global(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    r: Rule,
    method: &str,
    params: &Value,
    now: i64,
) -> Result<Value> {
    if let Some(max) = r.max {
        if !limiter.under_at(&format!("{device_id}:{method}"), max, 60_000, now) {
            return too_many();
        }
    }
    let q = clean(state, method, params, scope)?;
    for _ in 0..spawn_count(&r, &q) {
        if !limiter.under_at(&format!("{device_id}:*"), 15, 600_000, now) {
            return too_many();
        }
    }
    Ok(q)
}

/// Check the allowlist, rights, and limits, returning the cleaned parameters.
pub fn authorize(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    params: &Value,
) -> Result<Value> {
    authorize_at(state, limiter, device_id, scope, method, params, now_ms())
}

pub fn authorize_at(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    params: &Value,
    now: i64,
) -> Result<Value> {
    let r = begin(limiter, device_id, scope, method, now)?;
    after_global(state, limiter, device_id, scope, r, method, params, now)
}

/// The target of an acting call for the activity list on the Mac.
pub fn audit_target(q: &Value) -> String {
    for key in ["uid", "account", "id"] {
        if let Some(s) = q.get(key).and_then(Value::as_str) {
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

fn run_after_global<F, A>(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    r: Rule,
    method: &str,
    params: &Value,
    now: i64,
    dispatch: F,
    mut audit: A,
) -> Result<Value>
where
    F: FnOnce(&str, &Value) -> Result<Value>,
    A: FnMut(&str, &str, &str),
{
    let q = after_global(state, limiter, device_id, scope, r, method, params, now)?;
    if r.act && method != "read" && method != "unread" {
        let target = audit_target(&q);
        audit(device_id, method, &target);
    }
    let v = dispatch(method, &q)?;
    Ok(shape(state, method, v, scope))
}

/// Run a request of a phone: known, permitted, within the limits, with cleaned
/// values; the result is trimmed for the phone. Acting calls with a key run once
/// per device and key, even when the connection repeated them.
pub fn run_with<F>(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    params: &Value,
    key: Option<&str>,
    dispatch: F,
) -> Result<Value>
where
    F: FnOnce(&str, &Value) -> Result<Value>,
{
    run_with_at(
        state,
        limiter,
        device_id,
        scope,
        method,
        params,
        key,
        now_ms(),
        dispatch,
        |_, _, _| {},
    )
}

/// Like [`run_with`], recording acting calls (other than `read`/`unread`) as the
/// Mac's activity list does.
pub fn run_with_audit<F, A>(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    params: &Value,
    key: Option<&str>,
    dispatch: F,
    audit: A,
) -> Result<Value>
where
    F: FnOnce(&str, &Value) -> Result<Value>,
    A: FnMut(&str, &str, &str),
{
    run_with_at(
        state,
        limiter,
        device_id,
        scope,
        method,
        params,
        key,
        now_ms(),
        dispatch,
        audit,
    )
}

/// A deterministic variant of [`run_with`] for tests and simulations.
pub fn run_with_at<F, A>(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    params: &Value,
    key: Option<&str>,
    now: i64,
    dispatch: F,
    audit: A,
) -> Result<Value>
where
    F: FnOnce(&str, &Value) -> Result<Value>,
    A: FnMut(&str, &str, &str),
{
    let r = begin(limiter, device_id, scope, method, now)?;
    if r.act {
        if let Some(k) = key.filter(|k| !k.is_empty()) {
            if let Some(prev) = limiter.cached_once(device_id, k) {
                return prev;
            }
            // A call that was sent again gets its first answer. It is looked up
            // before the narrower limits, which it has passed already. The
            // inner run repeats the general checks, as core/remote.ts does.
            let res = match begin(limiter, device_id, scope, method, now) {
                Ok(inner) => run_after_global(
                    state, limiter, device_id, scope, inner, method, params, now, dispatch, audit,
                ),
                Err(e) => Err(e),
            };
            limiter.remember_once(device_id, k, res.clone(), now);
            return res;
        }
    }
    run_after_global(
        state, limiter, device_id, scope, r, method, params, now, dispatch, audit,
    )
}

// ---------------------------------------------------------------- what a phone gets to see

const MAX_OUT: usize = 6000;
const MAX_DIFF: usize = 20_000;

fn map_array(r: &Value, f: impl Fn(&Value) -> Value) -> Value {
    match r.as_array() {
        Some(a) => Value::Array(a.iter().map(f).collect()),
        None => r.clone(),
    }
}

/// Truncate tool output, input and diffs. Requests for a decision are never shortened.
pub fn item_for_phone(i: &Value) -> Value {
    if i.get("k").and_then(Value::as_str) != Some("tool") {
        return i.clone();
    }
    let Some(obj) = i.as_object() else {
        return i.clone();
    };
    let mut o = obj.clone();
    if let Some(out) = o.get("out").and_then(Value::as_str).map(str::to_string) {
        let len = char_len(&out);
        if !out.is_empty() && len > MAX_OUT {
            let old = o
                .get("outCut")
                .and_then(Value::as_f64)
                .filter(|n| *n != 0.0)
                .unwrap_or(0.0);
            let cut = old.max(len as f64);
            let prefix: String = out.chars().take(MAX_OUT).collect();
            o.insert("outCut".into(), number_value(cut));
            o.insert("out".into(), json!(format!("{prefix}\n…")));
        }
    }
    if let Some(input) = o.get("input").and_then(Value::as_str).map(str::to_string) {
        if !input.is_empty() && char_len(&input) > MAX_OUT {
            let prefix: String = input.chars().take(MAX_OUT).collect();
            o.insert("input".into(), json!(format!("{prefix}\n…")));
        }
    }
    if let Some(files) = o.get("files").and_then(Value::as_array).cloned() {
        let any_big = files.iter().any(|f| {
            f.get("diff")
                .and_then(Value::as_str)
                .is_some_and(|d| char_len(d) > MAX_DIFF)
        });
        if any_big {
            let mapped: Vec<Value> = files
                .into_iter()
                .map(|f| {
                    let big = f
                        .get("diff")
                        .and_then(Value::as_str)
                        .is_some_and(|d| char_len(d) > MAX_DIFF);
                    if !big {
                        return f;
                    }
                    let Some(mut fo) = f.as_object().cloned() else {
                        return f;
                    };
                    let diff = fo
                        .get("diff")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    fo.insert("diff".into(), json!(truncate_diff(&diff)));
                    Value::Object(fo)
                })
                .collect();
            o.insert("files".into(), Value::Array(mapped));
        }
    }
    Value::Object(o)
}

pub fn item(i: &Value) -> Value {
    item_for_phone(i)
}

fn truncate_diff(diff: &str) -> String {
    let chars: Vec<char> = diff.chars().collect();
    if chars.is_empty() {
        return "\n⋯".to_string();
    }
    let limit = MAX_DIFF.min(chars.len().saturating_sub(1));
    let mut found = None;
    let mut idx = limit;
    loop {
        if chars[idx] == '\n' {
            found = Some(idx);
            break;
        }
        if idx == 0 {
            break;
        }
        idx -= 1;
    }
    let end = match found {
        Some(i) => i,
        None => chars.len() - 1,
    };
    let prefix: String = chars[..end].iter().collect();
    format!("{prefix}\n⋯")
}

/// Remove the appended full record from a brief.
pub fn strip_full_record(s: &str) -> String {
    let needle = "## Full record";
    let mut search = 0usize;
    while search < s.len() {
        let Some(rel) = s[search..].find(needle) else {
            break;
        };
        let idx = search + rel;
        if idx > 0 && s.as_bytes()[idx - 1] == b'\n' {
            let mut start = idx;
            while start > 0 && s.as_bytes()[start - 1] == b'\n' {
                start -= 1;
            }
            return s[..start].to_string();
        }
        search = idx + needle.len();
    }
    s.to_string()
}

fn relevant(s: &Value) -> bool {
    let origin = s.get("origin").and_then(Value::as_str).unwrap_or("");
    let status = s.get("status").and_then(Value::as_str).unwrap_or("");
    origin != "automated" || status != "idle" || js_truthy(s.get("pinned").unwrap_or(&NULL))
}

/// What a phone may see of a session: no path or pid, choices filtered.
pub fn for_phone(s: &Value, prefs: &Prefs) -> Value {
    let Some(obj) = s.as_object() else {
        return s.clone();
    };
    let mut m = obj.clone();
    m.remove("path");
    m.remove("pid");
    let account = m
        .get("account")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if let Some(pending) = m.get("pending").cloned() {
        if let Some(items) = pending.as_array() {
            let mapped: Vec<Value> = items
                .iter()
                .map(|p| {
                    let mut p = p.clone();
                    let ch = choices(&account, &p, prefs);
                    if let Some(po) = p.as_object_mut() {
                        po.insert("choices".into(), Value::Array(ch));
                    }
                    p
                })
                .collect();
            m.insert("pending".into(), Value::Array(mapped));
        } else {
            m.insert("pending".into(), pending);
        }
    }
    Value::Object(m)
}

pub fn for_phone_session(s: &Value, prefs: &Prefs) -> Value {
    for_phone(s, prefs)
}

pub fn open_shape(r: &Value, prefs: &Prefs) -> Value {
    let Some(obj) = r.as_object() else {
        return r.clone();
    };
    let mut m = obj.clone();
    if let Some(session) = m.get("session").cloned() {
        let redacted = if js_truthy(&session) {
            for_phone(&session, prefs)
        } else {
            session
        };
        m.insert("session".into(), redacted);
    }
    if let Some(items) = m.get("items").cloned() {
        m.insert("items".into(), map_array(&items, item_for_phone));
    }
    Value::Object(m)
}

pub fn earlier_shape(r: &Value) -> Value {
    let Some(obj) = r.as_object() else {
        return r.clone();
    };
    let mut m = obj.clone();
    if let Some(items) = m.get("items").cloned() {
        m.insert("items".into(), map_array(&items, item_for_phone));
    }
    Value::Object(m)
}

pub fn subagent_shape(r: &Value) -> Value {
    let Some(arr) = r.as_array() else {
        return r.clone();
    };
    let start = arr.len().saturating_sub(200);
    Value::Array(arr[start..].iter().map(item_for_phone).collect())
}

/// Shape the core's answer for the phone, per method.
pub fn shape(state: &RemoteState, method: &str, r: Value, _scope: Scope) -> Value {
    match method {
        "boot" => boot_for_phone(&r, &state.prefs),
        "open" => open_shape(&r, &state.prefs),
        "earlier" => earlier_shape(&r),
        "subagent" => subagent_shape(&r),
        "caps" => Value::Null,
        "systems" => map_array(&r, monitor),
        "machines" => map_array(&r, computer),
        "brief" => {
            let text = r.get("text").and_then(Value::as_str).unwrap_or("");
            json!({ "text": strip_full_record(text) })
        }
        "trigger" => {
            let mut m = Map::new();
            if let Some(v) = r.get("dueAt") {
                m.insert("dueAt".into(), v.clone());
            }
            Value::Object(m)
        }
        _ => r,
    }
}

// ---------------------------------------------------------------- outbound redaction

/// The account fields a phone may see: no config paths, args, metering list or
/// policy rules; bin and terminal are cleared.
pub fn person(a: &Value) -> Value {
    let Some(src) = a.as_object() else {
        return json!({ "bin": "", "terminal": "" });
    };
    let mut m = Map::new();
    for key in [
        "id",
        "provider",
        "label",
        "badge",
        "color",
        "family",
        "group",
        "enabled",
        "installed",
        "history",
    ] {
        if let Some(v) = src.get(key) {
            m.insert(key.into(), v.clone());
        }
    }
    if let Some(note) = src
        .get("policy")
        .and_then(|p| p.get("note"))
        .and_then(Value::as_str)
        .filter(|n| !n.is_empty())
    {
        m.insert("policy".into(), json!({ "note": note }));
    }
    m.insert("bin".into(), json!(""));
    m.insert("terminal".into(), json!(""));
    Value::Object(m)
}

/// Monitor path and action stay on the Mac.
pub fn monitor(m: &Value) -> Value {
    let Some(src) = m.as_object() else {
        return m.clone();
    };
    let mut out = src.clone();
    out.remove("path");
    out.remove("action");
    Value::Object(out)
}

/// Machines seen by a phone cannot offer shells or file access.
pub fn computer(m: &Value) -> Value {
    let Some(src) = m.as_object() else {
        return m.clone();
    };
    let mut out = src.clone();
    out.insert("can".into(), json!({ "shells": [], "files": false }));
    Value::Object(out)
}

/// Owner-only settings never leave the Mac.
pub fn settings(p: &Value) -> Value {
    let mut out = match p.as_object() {
        Some(o) => o.clone(),
        None => Map::new(),
    };
    out.insert("policyOk".into(), json!({}));
    out.insert("allowMetered".into(), json!(false));
    Value::Object(out)
}

/// Filter what an agent has reported as able to do: levels above the phone's cap
/// and pay-per-token models are removed.
pub fn abilities(id: &str, c: &Value, prefs: &Prefs) -> Value {
    if c.is_null() {
        return Value::Null;
    }
    let Some(src) = c.as_object() else {
        return c.clone();
    };
    let mut out = src.clone();
    let cap = top(id, prefs) as i32;
    if let Some(access) = out.get("access").and_then(Value::as_array).cloned() {
        let filtered: Vec<Value> = access
            .into_iter()
            .filter(|x| {
                let idx = x
                    .as_str()
                    .and_then(index_of_access)
                    .map(|n| n as i32)
                    .unwrap_or(-1);
                idx <= cap
            })
            .collect();
        out.insert("access".into(), Value::Array(filtered));
    }
    if let Some(models) = out.get("models").and_then(Value::as_array).cloned() {
        let filtered: Vec<Value> = models
            .into_iter()
            .filter(|m| !js_truthy(m.get("metered").unwrap_or(&NULL)))
            .collect();
        out.insert("models".into(), Value::Array(filtered));
    }
    Value::Object(out)
}

/// Only triggers that send messages are shown to a phone.
pub fn messages(list: &[Value]) -> Vec<Value> {
    list.iter()
        .filter(|t| {
            t.get("do")
                .and_then(|d| d.get("type"))
                .and_then(Value::as_str)
                == Some("send")
        })
        .cloned()
        .collect()
}

/// The boot snapshot as a phone may see it.
pub fn boot_for_phone(b: &Value, prefs: &Prefs) -> Value {
    let links_val = b.get("links").cloned().unwrap_or_else(|| json!([]));
    let mut keep = HashSet::new();
    if let Some(links) = links_val.as_array() {
        for l in links {
            for key in ["from", "to"] {
                if let Some(s) = l.get(key).and_then(Value::as_str) {
                    keep.insert(s.to_string());
                }
            }
        }
    }
    let source_sessions = b
        .get("sessions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let relevant_list: Vec<&Value> = source_sessions.iter().filter(|s| relevant(s)).collect();
    let sessions: Vec<Value> = relevant_list
        .iter()
        .enumerate()
        .filter(|(n, s)| {
            *n < 400
                || js_truthy(s.get("pinned").unwrap_or(&NULL))
                || s.get("status").and_then(Value::as_str) != Some("idle")
                || s.get("uid")
                    .and_then(Value::as_str)
                    .is_some_and(|u| keep.contains(u))
        })
        .map(|(_, s)| for_phone(s, prefs))
        .collect();
    let accounts: Vec<Value> = b
        .get("accounts")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(person).collect())
        .unwrap_or_default();
    let caps = match b.get("caps").and_then(Value::as_object) {
        Some(o) => {
            let mut cm = Map::new();
            for (k, v) in o {
                cm.insert(k.clone(), abilities(k, v, prefs));
            }
            Value::Object(cm)
        }
        None => json!({}),
    };
    let triggers = Value::Array(messages(
        b.get("triggers")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]),
    ));
    let systems = map_array(b.get("systems").unwrap_or(&json!([])), monitor);
    let machines = map_array(b.get("machines").unwrap_or(&json!([])), computer);
    let home = b
        .get("home")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| home_dir().to_string_lossy().to_string());
    let mut out = Map::new();
    if let Some(v) = b.get("version") {
        out.insert("version".into(), v.clone());
    }
    out.insert("home".into(), json!(home));
    out.insert("accounts".into(), Value::Array(accounts));
    out.insert("sessions".into(), Value::Array(sessions));
    out.insert("caps".into(), caps);
    out.insert(
        "quotas".into(),
        b.get("quotas").cloned().unwrap_or_else(|| json!([])),
    );
    out.insert("prefs".into(), settings(b.get("prefs").unwrap_or(&NULL)));
    out.insert("links".into(), links_val);
    out.insert(
        "ensembles".into(),
        b.get("ensembles").cloned().unwrap_or_else(|| json!([])),
    );
    out.insert("triggers".into(), triggers);
    out.insert("systems".into(), systems);
    out.insert("machines".into(), machines);
    out.insert(
        "watches".into(),
        b.get("watches").cloned().unwrap_or_else(|| json!([])),
    );
    out.insert(
        "indexing".into(),
        b.get("indexing").cloned().unwrap_or(Value::Bool(false)),
    );
    Value::Object(out)
}

/// An event as this phone may see it, or `None`.
pub fn event(e: &Value, subs: &HashSet<String>, prefs: &Prefs) -> Option<Value> {
    let t = e.get("t").and_then(Value::as_str)?;
    match t {
        "sessions" => {
            let list: Vec<Value> = e
                .get("list")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[])
                .iter()
                .filter(|s| relevant(s))
                .map(|s| for_phone(s, prefs))
                .collect();
            if list.is_empty() {
                None
            } else {
                Some(json!({ "t": "sessions", "list": list }))
            }
        }
        "items" => {
            let uid = e.get("uid").and_then(Value::as_str)?;
            if !subs.contains(uid) {
                return None;
            }
            let Some(obj) = e.as_object() else {
                return None;
            };
            let mut m = obj.clone();
            if let Some(items) = m.get("items").cloned() {
                m.insert("items".into(), map_array(&items, item_for_phone));
            }
            Some(Value::Object(m))
        }
        "drop" | "reset" => {
            let uid = e.get("uid").and_then(Value::as_str)?;
            if subs.contains(uid) {
                Some(e.clone())
            } else {
                None
            }
        }
        "gone" | "badge" | "quotas" | "links" | "watches" | "ensembles" | "indexing" | "toast" => {
            Some(e.clone())
        }
        "notify" => {
            if js_truthy(e.get("seen").unwrap_or(&NULL)) {
                None
            } else {
                Some(e.clone())
            }
        }
        "caps" => {
            let account = e.get("account").and_then(Value::as_str).unwrap_or("");
            Some(json!({
                "t": "caps",
                "account": e.get("account").cloned().unwrap_or(Value::Null),
                "caps": abilities(account, e.get("caps").unwrap_or(&NULL), prefs),
            }))
        }
        "prefs" => Some(json!({
            "t": "prefs",
            "prefs": settings(e.get("prefs").unwrap_or(&NULL)),
        })),
        "accounts" => {
            let list: Vec<Value> = e
                .get("list")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[])
                .iter()
                .map(person)
                .collect();
            Some(json!({ "t": "accounts", "list": list }))
        }
        "triggers" => {
            let list = messages(
                e.get("list")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
            );
            Some(json!({ "t": "triggers", "list": list }))
        }
        "systems" => Some(json!({
            "t": "systems",
            "list": map_array(e.get("list").unwrap_or(&json!([])), monitor),
        })),
        "machines" => Some(json!({
            "t": "machines",
            "list": map_array(e.get("list").unwrap_or(&json!([])), computer),
        })),
        _ => None,
    }
}

pub fn event_for_phone(e: &Value, subs: &HashSet<String>, prefs: &Prefs) -> Option<Value> {
    event(e, subs, prefs)
}

/// A refusal from the core that mentions anything besides the owner's reserve
/// has to be answered on the Mac.
pub fn refusal_message(v: &Verdict) -> Option<Denied> {
    let items = v.confirm.as_ref()?;
    items
        .iter()
        .find(|x| !x.key.starts_with("reserve:"))
        .map(|x| Denied::new(format!("{} Answer this on the Mac.", x.title)))
}

/// For the activity list on the Mac.
pub fn described(target: &str, state: &RemoteState) -> String {
    described_in(target, &state.sessions)
}

pub fn described_in(target: &str, sessions: &[Value]) -> String {
    if let Some(s) = sessions
        .iter()
        .find(|s| s.get("uid").and_then(Value::as_str) == Some(target))
    {
        if let Some(title) = s.get("title").and_then(Value::as_str) {
            if !title.is_empty() {
                return title.to_string();
            }
        }
    }
    if target.starts_with('/') {
        tilde(target)
    } else {
        target.to_string()
    }
}

// ---------------------------------------------------------------- TS-aligned aliases

/// Alias for [`check_folder`], matching the helper name in `core/remote.ts`.
pub fn folder(v: &Value, sessions: &[Value]) -> Result<String> {
    check_folder(v, sessions)
}

/// Alias for [`session_uid`].
pub fn session(state: &RemoteState, v: &Value) -> Result<String> {
    session_uid(state, v)
}

/// Alias for [`open_uid`].
pub fn open(state: &RemoteState, v: &Value) -> Result<String> {
    open_uid(state, v)
}

/// Alias for [`model_for`].
pub fn model(state: &RemoteState, a: &Account, v: &Value) -> Result<Option<String>> {
    model_for(state, a, v)
}

/// Choices for a session object rather than a bare account id.
pub fn choices_of(session: &Value, pending: &Value, prefs: &Prefs) -> Vec<Value> {
    let account = session.get("account").and_then(Value::as_str).unwrap_or("");
    choices(account, pending, prefs)
}

/// Alias for [`run_with`], matching the name in `core/remote.ts`.
pub fn run<F>(
    state: &RemoteState,
    limiter: &mut RateLimiter,
    device_id: &str,
    scope: Scope,
    method: &str,
    params: &Value,
    key: Option<&str>,
    dispatch: F,
) -> Result<Value>
where
    F: FnOnce(&str, &Value) -> Result<Value>,
{
    run_with(
        state, limiter, device_id, scope, method, params, key, dispatch,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AccountGroup, Provider};

    fn prefs(access: Option<Access>) -> Prefs {
        let mut p = Prefs::default();
        let mut d = crate::config::AccountDefault::default();
        d.access = access;
        p.defaults.insert("claude-1".into(), d);
        p
    }

    fn account(id: &str, metered: Option<Vec<&str>>) -> Account {
        Account {
            id: id.into(),
            provider: Provider::Claude,
            label: "Claude".into(),
            badge: "Claude".into(),
            color: "#f80".into(),
            family: "anthropic".into(),
            group: AccountGroup::Personal,
            enabled: true,
            config_dir: Some("/private/config".into()),
            account_file: Some("/private/auth.json".into()),
            bin: "/usr/local/bin/claude".into(),
            args: Some(vec!["--dangerously".into()]),
            quota_key: Some("quota-key".into()),
            history: Some("history-id".into()),
            policy: Some(crate::config::PolicyRule {
                allow: Some(vec!["/work".into()]),
                deny: Some(vec!["/secret".into()]),
                ask: None,
                note: Some("Work only".into()),
            }),
            metered: metered.map(|v| v.into_iter().map(String::from).collect()),
            terminal: "/Applications/Terminal.app".into(),
            installed: Some(true),
        }
    }

    fn session(uid: &str, cwd: &str) -> Value {
        json!({
            "uid": uid,
            "account": "claude-1",
            "id": "native-1",
            "cwd": cwd,
            "project": cwd,
            "title": "A title",
            "preview": "preview",
            "firstPrompt": "first",
            "model": "good-model",
            "effort": "high",
            "access": "ask",
            "origin": "baton",
            "status": "idle",
            "pinned": false,
            "path": "/private/session.jsonl",
            "pid": 1234,
            "pending": []
        })
    }

    fn state() -> RemoteState {
        let mut caps = HashMap::new();
        caps.insert(
            "claude-1".into(),
            json!({
                "models": [
                    {"id": "good-model", "metered": false},
                    {"id": "paid/big", "metered": true}
                ],
                "commands": [],
                "access": ["plan", "ask", "edits", "auto", "full"],
                "at": 1,
                "defaultModel": "good-model"
            }),
        );
        RemoteState {
            prefs: prefs(None),
            accounts: vec![account("claude-1", Some(vec!["paid/"]))],
            sessions: vec![
                session("s1", "/work/repo"),
                {
                    let mut s = session("full", "/work/repo");
                    s["access"] = json!("full");
                    s
                },
                {
                    let mut s = session("paid", "/work/repo");
                    s["model"] = json!("paid/big");
                    s
                },
            ],
            caps,
            triggers: vec![],
            links: vec![],
        }
    }

    fn ok<T: std::fmt::Debug>(r: Result<T>) -> T {
        r.expect("expected success")
    }

    fn denied<T: std::fmt::Debug>(r: Result<T>) -> String {
        r.expect_err("expected refusal").0
    }

    fn pending(kind: &str, choices: Vec<Value>) -> Value {
        json!({ "id": "p1", "type": kind, "choices": choices })
    }

    #[test]
    fn allowlist_has_every_method_and_metadata_matches() {
        assert_eq!(allowed().len(), 48);
        assert_eq!(allowed(), ALLOWED_METHODS);
        assert_eq!(allowed().len(), RULES.len());
        assert_eq!(allowed().len(), ALLOWED_METHODS.len());
        for name in [
            "hello",
            "boot",
            "open",
            "folder",
            "presence",
            "caps",
            "brief",
            "machineWatch",
            "send",
            "start",
            "answer",
            "configure",
            "branch",
            "handoff",
            "crosscheck",
            "sendBack",
            "ensemble",
            "synthesize",
            "winner",
            "dropEnsemble",
            "trigger",
            "cancelTrigger",
            "fireTrigger",
        ] {
            assert!(is_allowed(name), "{name} should be allowed");
        }
        for name in [
            "terminal",
            "shell",
            "settingsSet",
            "prefs",
            "accountAdd",
            "connectionAdd",
            "mcp",
            "trustFolder",
            "pair",
            "phonesOn",
            "phonesOff",
            "remoteSettings",
            "projectAdd",
            "machineExec",
            "machineFiles",
        ] {
            assert!(!is_allowed(name), "{name} must stay closed");
            assert_eq!(
                denied(clean(&state(), name, &json!({}), Scope::Act)),
                "This works on the Mac only"
            );
        }

        let boot = rule("boot").unwrap();
        assert!(!boot.act);
        assert_eq!(boot.max, Some(30));
        assert_eq!(boot.spawns, Spawns::No);

        let send = rule("send").unwrap();
        assert!(send.act);
        assert_eq!(send.max, Some(20));
        assert_eq!(send.spawns, Spawns::No);

        for name in [
            "start",
            "branch",
            "takeover",
            "handoff",
            "crosscheck",
            "synthesize",
            "trigger",
            "fireTrigger",
        ] {
            let r = rule(name).unwrap();
            assert!(r.act, "{name}");
            assert_eq!(r.spawns, Spawns::One, "{name}");
        }
        assert_eq!(rule("ensemble").unwrap().spawns, Spawns::Members);

        for name in [
            "machineWatch",
            "send",
            "answer",
            "configure",
            "interrupt",
            "release",
            "unqueue",
            "pin",
            "archive",
            "rename",
            "annotate",
            "read",
            "unread",
            "sendBack",
            "winner",
            "dropEnsemble",
            "cancelTrigger",
        ] {
            let r = rule(name).unwrap();
            assert!(r.act, "{name}");
            assert_eq!(r.spawns, Spawns::No, "{name}");
        }
        assert_eq!(
            allowed().iter().filter(|m| rule(m).unwrap().act).count(),
            26
        );
    }

    #[test]
    fn permission_levels_are_capped_and_defaults_are_definite() {
        let mut p = Prefs::default();
        assert_eq!(top("claude-1", &p), 1);
        p.defaults.insert(
            "claude-1".into(),
            crate::config::AccountDefault {
                access: Some(Access::Plan),
                ..Default::default()
            },
        );
        assert_eq!(top("claude-1", &p), 1);
        assert_eq!(ok(access("claude-1", &Value::Null, &p)), "plan");
        assert_eq!(ok(access("claude-1", &json!(""), &p)), "plan");
        assert_eq!(
            denied(access("claude-1", &json!("edits"), &p)),
            "Choose this permission level on the Mac"
        );

        let p = prefs(Some(Access::Full));
        assert_eq!(top("claude-1", &p), 3);
        assert_eq!(ok(access("claude-1", &Value::Null, &p)), "auto");
        assert_eq!(ok(access("claude-1", &json!("auto"), &p)), "auto");
        assert_eq!(ok(access("claude-1", &json!("edits"), &p)), "edits");
        assert_eq!(
            denied(access("claude-1", &json!("full"), &p)),
            "Choose this permission level on the Mac"
        );
        assert_eq!(
            denied(access("claude-1", &json!("nope"), &p)),
            "Unknown permission level"
        );
        assert_eq!(
            denied(access("claude-1", &json!(2), &p)),
            "Unknown permission level"
        );

        let p = prefs(Some(Access::Edits));
        assert_eq!(top("claude-1", &p), 2);
        assert_eq!(ok(access("claude-1", &Value::Null, &p)), "edits");
        assert_eq!(
            denied(access("claude-1", &json!("auto"), &p)),
            "Choose this permission level on the Mac"
        );
        assert_eq!(ok(access("claude-1", &json!("plan"), &p)), "plan");

        let p = prefs(Some(Access::Auto));
        assert_eq!(top("claude-1", &p), 3);
        assert_eq!(ok(access("claude-1", &Value::Null, &p)), "auto");
    }

    #[test]
    fn choices_drop_lasting_rules_and_high_plans_then_promote() {
        let p = prefs(Some(Access::Edits)); // cap = edits (index 2)

        let permission = pending(
            "permission",
            vec![
                json!({"id": "ok", "kind": "allow", "label": "Allow"}),
                json!({"id": "always", "kind": "always", "label": "Always"}),
                json!({"id": "lasting", "kind": "allow", "lasting": true, "label": "For session"}),
                json!({"id": "deny", "kind": "deny", "label": "Deny"}),
            ],
        );
        let kept = choices("claude-1", &permission, &p);
        let ids: Vec<_> = kept.iter().map(|c| c["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["ok", "deny"]);
        assert_eq!(kept[0]["kind"], "allow");

        let plan = pending(
            "plan",
            vec![
                json!({"id": "plan:full", "kind": "allow", "label": "Full"}),
                json!({"id": "plan:auto", "kind": "allow", "label": "Auto"}),
                json!({"id": "plan:edits", "kind": "allow", "label": "Edits"}),
                json!({"id": "plan:ask", "kind": "allow", "label": "Ask"}),
                json!({"id": "plan:plan", "kind": "allow", "label": "Plan"}),
                json!({"id": "deny", "kind": "deny", "label": "Deny"}),
            ],
        );
        let kept = choices("claude-1", &plan, &p);
        let ids: Vec<_> = kept.iter().map(|c| c["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["plan:edits", "plan:ask", "plan:plan", "deny"]);

        // If no allow button survives, the first non-deny becomes allow, even if
        // its original kind was "always" under a plan-shaped id.
        let only_always = pending(
            "plan",
            vec![
                json!({"id": "plan:edits", "kind": "always", "label": "Always"}),
                json!({"id": "deny", "kind": "deny", "label": "Deny"}),
            ],
        );
        let kept = choices("claude-1", &only_always, &p);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0]["kind"], "allow");
        assert_eq!(kept[1]["kind"], "deny");

        // Deny is always kept, even with a forbidden plan id.
        let deny_full = pending("plan", vec![json!({"id": "plan:full", "kind": "deny"})]);
        let kept = choices("claude-1", &deny_full, &p);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["kind"], "deny");
    }

    #[test]
    fn folders_are_trusted_only_from_human_sessions() {
        let sessions = vec![
            json!({"cwd": "/work/one", "origin": "import"}),
            json!({"cwd": "/work/two", "origin": "automated"}),
            json!({"project": "/work/three", "origin": "baton"}),
            json!({"cwd": "/work/four", "origin": ""}),
        ];
        assert_eq!(
            denied(folder(&json!("/work/one"), &sessions)),
            "Open a new folder on the Mac first"
        );
        assert_eq!(
            denied(folder(&json!("/work/two"), &sessions)),
            "Open a new folder on the Mac first"
        );
        assert_eq!(ok(folder(&json!("/work/three"), &sessions)), "/work/three");
        assert_eq!(ok(folder(&json!("/work/four"), &sessions)), "/work/four");
        assert_eq!(
            denied(folder(&json!("/work/unknown"), &sessions)),
            "Open a new folder on the Mac first"
        );
        assert_eq!(denied(folder(&json!(""), &sessions)), "Choose a folder");
        assert_eq!(
            denied(folder(&json!("relative/path"), &sessions)),
            "Choose a folder"
        );
        assert_eq!(denied(folder(&json!(null), &sessions)), "Missing: folder");
        let long = format!("/{}", "a".repeat(1005));
        assert_eq!(denied(folder(&json!(long), &sessions)), "Too long: folder");
    }

    #[test]
    fn clean_reports_missing_and_too_long_text() {
        let mut st = state();
        assert_eq!(
            denied(clean(
                &st,
                "send",
                &json!({"uid": "s1", "text": 5}),
                Scope::Act
            )),
            "Missing: message"
        );
        let huge = "x".repeat(PROMPT + 1);
        assert_eq!(
            denied(clean(
                &st,
                "send",
                &json!({"uid": "s1", "text": huge.clone()}),
                Scope::Act
            )),
            "Too long: message"
        );
        // 60,000 characters is still allowed.
        let ok_body = "x".repeat(PROMPT);
        let q = ok(clean(
            &st,
            "send",
            &json!({"uid": "s1", "text": ok_body}),
            Scope::Act,
        ));
        assert_eq!(q["text"].as_str().unwrap().len(), PROMPT);

        assert_eq!(
            denied(clean(
                &st,
                "send",
                &json!({"uid": "nope", "text": "x"}),
                Scope::Act
            )),
            "This session no longer exists"
        );
        st.sessions.push(session("noacct", "/work/repo"));
        st.sessions.last_mut().unwrap()["account"] = json!("missing");
        // No account means no metering check, but the session still opens.
        assert_eq!(ok(open(&st, &json!("noacct"))), "noacct");

        st.accounts[0].enabled = false;
        assert_eq!(
            denied(clean(&st, "start", &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "access": "ask"}).as_object().map(|_| json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "access": "ask"})).unwrap(), Scope::Act)),
            "This agent is not available"
        );
        st.accounts[0].enabled = true;
        st.accounts[0].installed = Some(false);
        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x"}),
                Scope::Act
            )),
            "This agent is not available"
        );
    }

    #[test]
    fn confirmations_only_keep_reserves() {
        let st = state();
        let q = ok(clean(
            &st,
            "start",
            &json!({
                "account": "claude-1",
                "cwd": "/work/repo",
                "prompt": "go",
                "confirm": ["trust:/work/repo", "reserve:weekly", "metered:paid/x", "reserve:five"]
            }),
            Scope::Act,
        ));
        assert_eq!(q["confirm"], json!(["reserve:weekly", "reserve:five"]));
        // Only the first six are looked at; a bad seventh is ignored.
        let q = ok(clean(
            &st,
            "start",
            &json!({
                "account": "claude-1",
                "cwd": "/work/repo",
                "prompt": "go",
                "confirm": ["reserve:a", "reserve:b", "reserve:c", "reserve:d", "reserve:e", "reserve:f", 9]
            }),
            Scope::Act,
        ));
        assert_eq!(q["confirm"].as_array().unwrap().len(), 6);
        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "go", "confirm": ["ok", 5]}),
                Scope::Act
            )),
            "Missing: confirmation"
        );
    }

    #[test]
    fn start_spec_is_validated_and_capped() {
        let mut st = state();
        let q = ok(clean(
            &st,
            "start",
            &json!({
                "account": "claude-1",
                "model": "good-model",
                "effort": "high",
                "cwd": "/work/repo",
                "prompt": "hello",
                "images": [
                    {"path": "/tmp/a.png", "mime": "image/png", "name": "a"},
                    {"path": "/tmp/b.png", "mime": "image/png"}
                ],
                "worktree": true,
                "confirm": ["reserve:r"]
            }),
            Scope::Act,
        ));
        assert_eq!(q["account"], "claude-1");
        assert_eq!(q["model"], "good-model");
        assert_eq!(q["effort"], "high");
        assert_eq!(q["access"], "ask"); // omitted default with no pref -> ask
        assert_eq!(q["cwd"], "/work/repo");
        assert_eq!(q["prompt"], "hello");
        assert_eq!(q["images"][0]["name"], "a");
        assert!(q["images"][1].get("name").is_none());
        assert_eq!(q["worktree"], true);
        assert_eq!(q["confirm"], json!(["reserve:r"]));

        let q = ok(clean(
            &st,
            "start",
            &json!({
                "account": "claude-1",
                "cwd": "/work/repo",
                "prompt": "hi",
                "images": (0..10).map(|n| json!({"path": format!("/tmp/{n}.png"), "mime": "image/png"})).collect::<Vec<_>>(),
                "worktree": "yes"
            }),
            Scope::Act,
        ));
        assert_eq!(q["images"].as_array().unwrap().len(), 8);
        assert_eq!(q["worktree"], false);

        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "model": "paid/big"}),
                Scope::Act
            )),
            "This model bills per token. Use it on the Mac."
        );
        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "model": "mystery"}),
                Scope::Act
            )),
            "Unknown model"
        );
        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "access": "full"}),
                Scope::Act
            )),
            "Choose this permission level on the Mac"
        );
        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/unknown", "prompt": "x"}),
                Scope::Act
            )),
            "Open a new folder on the Mac first"
        );
        assert_eq!(
            denied(clean(
                &st,
                "start",
                &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "images": [{"path": 4, "mime": "image/png"}]}),
                Scope::Act
            )),
            "Missing: image"
        );

        // A default model in prefs is accepted even when caps do not list it.
        let mut d = crate::config::AccountDefault::default();
        d.model = Some("default-only".into());
        st.prefs.defaults.insert("claude-1".into(), d);
        let q = ok(clean(
            &st,
            "start",
            &json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x", "model": "default-only"}),
            Scope::Act,
        ));
        assert_eq!(q["model"], "default-only");
    }

    #[test]
    fn opening_and_sending_respect_access_and_metering() {
        let st = state();
        assert_eq!(
            ok(clean(
                &st,
                "send",
                &json!({"uid": "s1", "text": "hi"}),
                Scope::Act
            ))["mode"],
            "steer"
        );
        let q = ok(clean(
            &st,
            "send",
            &json!({"uid": "s1", "text": "hi", "mode": "queue"}),
            Scope::Act,
        ));
        assert_eq!(q["mode"], "queue");
        assert_eq!(
            denied(clean(
                &st,
                "send",
                &json!({"uid": "full", "text": "hi"}),
                Scope::Act
            )),
            "This session has full access. Lower its level first, or continue it on the Mac."
        );
        assert_eq!(
            denied(clean(
                &st,
                "send",
                &json!({"uid": "paid", "text": "hi"}),
                Scope::Act
            )),
            "This session's model bills per token. Continue it on the Mac."
        );
        assert_eq!(
            denied(clean(
                &st,
                "trigger",
                &json!({"when": {"type": "time", "at": 10}, "do": {"type": "send", "uid": "full", "text": "x"}}),
                Scope::Act
            )),
            "This session has full access. Lower its level first, or continue it on the Mac."
        );
    }

    #[test]
    fn configure_refuses_empty_and_over_cap_values() {
        let mut st = state();
        st.prefs = prefs(Some(Access::Edits));
        let q = ok(clean(
            &st,
            "configure",
            &json!({"uid": "s1", "set": {"access": "ask", "effort": "low", "model": "good-model"}}),
            Scope::Act,
        ));
        assert_eq!(
            q,
            json!({"uid": "s1", "set": {"model": "good-model", "effort": "low", "access": "ask"}})
        );
        assert_eq!(
            denied(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {"access": ""}}),
                Scope::Act
            )),
            "Choose a permission level"
        );
        assert_eq!(
            denied(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {"access": null}}),
                Scope::Act
            )),
            "Choose a permission level"
        );
        assert_eq!(
            denied(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {"access": "auto"}}),
                Scope::Act
            )),
            "Choose this permission level on the Mac"
        );
        assert_eq!(
            denied(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {"effort": ""}}),
                Scope::Act
            )),
            "Choose an effort"
        );
        assert_eq!(
            denied(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {"model": null}}),
                Scope::Act
            )),
            "Choose a model"
        );
        assert_eq!(
            denied(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {"model": "paid/big"}}),
                Scope::Act
            )),
            "This model bills per token. Use it on the Mac."
        );
        // Empty set keeps working.
        assert_eq!(
            ok(clean(
                &st,
                "configure",
                &json!({"uid": "s1", "set": {}}),
                Scope::Act
            )),
            json!({"uid": "s1", "set": {}})
        );
    }

    #[test]
    fn branch_reasks_for_folder_and_trust_but_import_does_not() {
        let mut st = state();
        st.prefs = prefs(Some(Access::Full));
        let q = ok(clean(
            &st,
            "branch",
            &json!({"uid": "s1", "prompt": "again", "confirm": ["reserve:r", "trust:/work/repo"]}),
            Scope::Act,
        ));
        assert_eq!(q["uid"], "s1");
        assert_eq!(q["prompt"], "again");
        assert_eq!(q["over"]["access"], "ask");
        assert_eq!(
            q["over"]["confirm"],
            json!(["folder:claude-1|/work/repo", "reserve:r"])
        );

        // Session at full access is clamped to the phone's cap (3 -> auto).
        let q = ok(clean(&st, "branch", &json!({"uid": "full"}), Scope::Act));
        assert_eq!(q["over"]["access"], "auto");
        assert!(q.get("prompt").is_none());

        let mut imported = session("imp", "/work/repo");
        imported["origin"] = json!("import");
        imported["access"] = json!("edits");
        st.sessions.push(imported);
        let q = ok(clean(
            &st,
            "branch",
            &json!({"uid": "imp", "confirm": ["trust:/work/repo", "reserve:r"]}),
            Scope::Act,
        ));
        assert_eq!(q["over"]["access"], "edits");
        assert_eq!(q["over"]["confirm"], json!(["reserve:r"]));
    }

    #[test]
    fn answers_respect_pending_rules_and_question_shapes() {
        let mut st = state();
        let perm = pending(
            "permission",
            vec![
                json!({"id": "ok", "kind": "allow"}),
                json!({"id": "always", "kind": "always"}),
                json!({"id": "deny", "kind": "deny"}),
            ],
        );
        st.sessions[0]["pending"] = json!([perm]);
        assert_eq!(
            denied(clean(
                &st,
                "answer",
                &json!({"uid": "s1", "id": "gone", "answer": {"choice": "deny"}}),
                Scope::Act
            )),
            "This was already answered"
        );
        let q = ok(clean(
            &st,
            "answer",
            &json!({"uid": "s1", "id": "p1", "answer": {"choice": "deny", "text": "later"}}),
            Scope::Act,
        ));
        assert_eq!(q["answer"], json!({"choice": "deny", "text": "later"}));
        assert_eq!(q["confirm"], json!([]));
        assert_eq!(
            denied(clean(
                &st,
                "answer",
                &json!({"uid": "s1", "id": "p1", "answer": {"choice": "always"}}),
                Scope::Act
            )),
            "Choose this on the Mac"
        );
        assert_eq!(
            denied(clean(
                &st,
                "answer",
                &json!({"uid": "s1", "id": "p1", "answer": {"choice": "v0"}}),
                Scope::Act
            )),
            "Choose this on the Mac"
        );
        let q = ok(clean(
            &st,
            "answer",
            &json!({"uid": "s1", "id": "p1", "answer": {"choice": "ok", "text": "yes"}}),
            Scope::Act,
        ));
        assert_eq!(q["answer"], json!({"choice": "ok", "text": "yes"}));

        let question = json!({
            "id": "q1",
            "type": "question",
            "questions": [
                {"id": "first", "question": "One?"},
                {"id": "second", "question": "Two?"}
            ],
            "choices": [{"id": "ok", "kind": "allow"}]
        });
        st.sessions[0]["pending"] = json!([question]);
        assert_eq!(
            denied(clean(
                &st,
                "answer",
                &json!({"uid": "s1", "id": "q1", "answer": {"choice": "deny2"}}),
                Scope::Act
            )),
            "Unknown answer"
        );
        let q = ok(clean(
            &st,
            "answer",
            &json!({"uid": "s1", "id": "q1", "answer": {"choice": "ok", "answers": {"first": "A"}}}),
            Scope::Act,
        ));
        assert_eq!(
            q["answer"],
            json!({"choice": "ok", "answers": {"first": "A", "second": ""}})
        );
    }

    #[test]
    fn triggers_validate_when_and_targets() {
        let mut st = state();
        let q = ok(clean(
            &st,
            "trigger",
            &json!({
                "when": {"type": "time", "at": 1234.5},
                "do": {"type": "send", "uid": "s1", "text": "later"},
                "label": null
            }),
            Scope::Act,
        ));
        assert_eq!(
            q,
            json!({
                "when": {"type": "time", "at": 1234.5},
                "do": {"type": "send", "uid": "s1", "text": "later"},
                "label": ""
            })
        );

        let q = ok(clean(
            &st,
            "trigger",
            &json!({"when": {"type": "quota", "account": "claude-1", "window": "five"}, "do": {"type": "send", "uid": "s1", "text": "x"}}),
            Scope::Act,
        ));
        assert_eq!(
            q["when"],
            json!({"type": "quota", "account": "claude-1", "window": "five"})
        );
        let q = ok(clean(
            &st,
            "trigger",
            &json!({"when": {"type": "session", "uid": "s1"}, "do": {"type": "send", "uid": "s1", "text": "x"}}),
            Scope::Act,
        ));
        assert_eq!(q["when"], json!({"type": "session", "uid": "s1"}));

        assert_eq!(
            denied(clean(
                &st,
                "trigger",
                &json!({"when": {"type": "time", "at": 1}, "do": {"type": "start", "spec": {}}}),
                Scope::Act
            )),
            "Only messages can be scheduled from a phone"
        );
        assert_eq!(
            denied(clean(
                &st,
                "trigger",
                &json!({"when": {"type": "time", "at": "123"}, "do": {"type": "send", "uid": "s1", "text": "x"}}),
                Scope::Act
            )),
            "Choose when to send it"
        );
        assert_eq!(
            denied(clean(
                &st,
                "trigger",
                &json!({"when": {"type": "session", "uid": "missing"}, "do": {"type": "send", "uid": "s1", "text": "x"}}),
                Scope::Act
            )),
            "This session no longer exists"
        );

        st.triggers = vec![
            json!({"id": "a", "state": "armed", "do": {"type": "send", "uid": "s1", "text": "x"}}),
            json!({"id": "m", "state": "missed", "goOn": true, "do": {"type": "send", "uid": "s1", "text": "x"}}),
            json!({"id": "n", "state": "missed", "do": {"type": "send", "uid": "s1", "text": "x"}}),
            json!({"id": "b", "state": "armed", "do": {"type": "start", "spec": {}}}),
            json!({"id": "f", "state": "fired", "do": {"type": "send", "uid": "s1", "text": "x"}}),
        ];
        assert_eq!(
            ok(clean(
                &st,
                "fireTrigger",
                &json!({"id": "a", "confirm": ["reserve:r"]}),
                Scope::Act
            ))["confirm"],
            json!(["reserve:r"])
        );
        assert!(clean(&st, "fireTrigger", &json!({"id": "m"}), Scope::Act).is_ok());
        assert_eq!(
            denied(clean(&st, "fireTrigger", &json!({"id": "n"}), Scope::Act)),
            "This message is no longer waiting"
        );
        assert_eq!(
            denied(clean(&st, "fireTrigger", &json!({"id": "b"}), Scope::Act)),
            "This message is no longer waiting"
        );
        assert_eq!(
            denied(clean(&st, "fireTrigger", &json!({"id": "f"}), Scope::Act)),
            "This message is no longer waiting"
        );
    }

    #[test]
    fn ensemble_and_sendback_shapes_are_exact() {
        let mut st = state();
        st.prefs = prefs(Some(Access::Edits));
        let q = ok(clean(
            &st,
            "ensemble",
            &json!({
                "prompt": "compare",
                "cwd": "/work/repo",
                "isolate": true,
                "members": [
                    {"account": "claude-1", "access": "edits", "confirm": ["reserve:x"]},
                    {"account": "claude-1", "model": "good-model"},
                    {"account": "claude-1"},
                    {"account": "claude-1"},
                    {"account": "claude-1"},
                    {"account": "claude-1"}
                ],
                "confirm": ["reserve:r", "trust:/work/repo"]
            }),
            Scope::Act,
        ));
        assert_eq!(q["members"].as_array().unwrap().len(), 5);
        assert!(q["members"][0].get("confirm").is_none());
        assert_eq!(q["members"][0]["access"], "edits");
        assert_eq!(q["confirm"], json!(["reserve:r"]));
        assert_eq!(q["isolate"], true);
        // Spawn count comes from the cleaned member list (5).
        assert_eq!(spawn_count(rule("ensemble").unwrap(), &q), 5);

        // sendBack validates the source only when a check link exists.
        let q = ok(clean(
            &st,
            "sendBack",
            &json!({"uid": "s1", "confirm": ["reserve:r"]}),
            Scope::Act,
        ));
        assert_eq!(q, json!({"uid": "s1", "confirm": ["reserve:r"]}));
        st.links = vec![json!({"kind": "check", "from": "full", "to": "s1"})];
        assert_eq!(
            denied(clean(&st, "sendBack", &json!({"uid": "s1"}), Scope::Act)),
            "This session has full access. Lower its level first, or continue it on the Mac."
        );

        // membership spec errors propagate
        assert_eq!(
            denied(clean(
                &st,
                "ensemble",
                &json!({"prompt": "x", "cwd": "/work/repo", "members": [{"account": "missing"}]}),
                Scope::Act
            )),
            "This agent is not available"
        );
    }

    #[test]
    fn output_redaction_truncates_tools_and_diffs() {
        let out = "a".repeat(6005);
        let input = "b".repeat(6005);
        let diff = format!("{}\n{}", "line\n".repeat(5000), "tail");
        let small_diff = format!("{}\n{}", "ok\n".repeat(5000), "small");
        let item = json!({
            "k": "tool",
            "out": out,
            "outCut": 10,
            "input": input,
            "files": [
                {"path": "big", "diff": diff},
                {"path": "small", "diff": small_diff}
            ]
        });
        let red = item_for_phone(&item);
        let out_red = red["out"].as_str().unwrap();
        assert_eq!(out_red.chars().count(), 6002); // 6000 + "\n…"
        assert!(out_red.ends_with("\n…"));
        assert_eq!(red["outCut"], json!(6005));
        let input_red = red["input"].as_str().unwrap();
        assert!(input_red.ends_with("\n…"));
        assert_eq!(input_red.chars().count(), 6002);
        let big = red["files"][0]["diff"].as_str().unwrap();
        assert!(big.ends_with("\n⋯"));
        assert!(big.chars().count() <= 20_002);
        assert!(red["files"][1]["diff"].as_str().unwrap().ends_with("small"));

        // No newline in the first 20,000 characters: JS slice(0, -1) drops only
        // the last character of the whole diff.
        let no_nl = "x".repeat(20_010);
        let red = item_for_phone(&json!({"k": "tool", "files": [{"diff": no_nl, "path": "one"}]}));
        assert_eq!(
            red["files"][0]["diff"].as_str().unwrap().chars().count(),
            20_011
        ); // 20009 + "\n⋯"
        assert!(red["files"][0]["diff"].as_str().unwrap().ends_with("x\n⋯"));

        // Existing outCut can only grow.
        let red = item_for_phone(&json!({"k": "tool", "out": "z".repeat(6001), "outCut": 9000}));
        assert_eq!(red["outCut"], json!(9000));
        // Short values and non-tool items are untouched.
        let untouched = json!({"k": "text", "out": "x".repeat(7000), "path": "/keep", "pid": 1});
        assert_eq!(item_for_phone(&untouched), untouched);
        let red = item_for_phone(&json!({"k": "tool", "out": "x".repeat(6000)}));
        assert_eq!(red["out"].as_str().unwrap().len(), 6000);
        assert!(red.get("outCut").is_none());
    }

    #[test]
    fn sessions_events_and_briefs_strip_private_data() {
        let st = state();
        let mut s = session("s1", "/work/repo");
        s["pending"] = json!([pending(
            "permission",
            vec![
                json!({"id": "ok", "kind": "allow"}),
                json!({"id": "always", "kind": "always"}),
                json!({"id": "deny", "kind": "deny"})
            ]
        )]);
        let red = for_phone(&s, &st.prefs);
        assert!(red.get("path").is_none());
        assert!(red.get("pid").is_none());
        assert_eq!(red["pending"][0]["choices"].as_array().unwrap().len(), 2);
        assert_eq!(red["pending"][0]["choices"][0]["id"], "ok");
        assert_eq!(red["pending"][0]["choices"][1]["id"], "deny");

        // open shape redacts the session and truncates items.
        let open = open_shape(
            &json!({
                "session": s,
                "items": [{"k": "text", "text": "hi"}, {"k": "tool", "out": "y".repeat(6001)}],
                "more": true
            }),
            &st.prefs,
        );
        assert!(open["session"].get("path").is_none());
        assert_eq!(
            open["items"][1]["out"].as_str().unwrap().chars().count(),
            6002
        );
        assert_eq!(open["more"], true);

        let earlier =
            earlier_shape(&json!({"items": [{"k": "tool", "out": "y".repeat(6001)}], "total": 1}));
        assert_eq!(
            earlier["items"][0]["out"].as_str().unwrap().chars().count(),
            6002
        );
        let many: Vec<Value> = (0..250).map(|n| json!({"k": "text", "text": n})).collect();
        let tail = subagent_shape(&Value::Array(many));
        assert_eq!(tail.as_array().unwrap().len(), 200);
        assert_eq!(tail[0]["text"], 50);

        // brief shape returns only text and strips the appended record.
        let shaped = shape(
            &st,
            "brief",
            json!({"text": "Answer\n\n## Full record\nsecret things", "uid": "s1", "extra": 1}),
            Scope::View,
        );
        assert_eq!(shaped, json!({"text": "Answer"}));
        let shaped = shape(
            &st,
            "brief",
            json!({"text": "No\nrecord\n## Full record later\nnext"}),
            Scope::View,
        );
        assert_eq!(shaped, json!({"text": "No\nrecord"}));
        // Header without a preceding newline stays.
        assert_eq!(strip_full_record("## Full record"), "## Full record");
        // Trigger shape keeps only dueAt.
        assert_eq!(
            shape(
                &st,
                "trigger",
                json!({"id": "t", "dueAt": 55, "secret": 1}),
                Scope::Act
            ),
            json!({"dueAt": 55})
        );
        assert_eq!(
            shape(&st, "caps", json!({"models": []}), Scope::View),
            Value::Null
        );
        assert_eq!(
            shape(
                &st,
                "open",
                json!({"session": null, "items": []}),
                Scope::View
            ),
            json!({"session": null, "items": []})
        );
    }

    #[test]
    fn outbound_redaction_helpers_keep_only_private_fields_out() {
        let acct = person(&json!({
            "id": "claude-1",
            "provider": "claude",
            "label": "Claude",
            "badge": "Claude",
            "color": "#f80",
            "family": "anthropic",
            "group": "personal",
            "enabled": true,
            "installed": true,
            "history": "h",
            "configDir": "/private/config",
            "accountFile": "/private/auth.json",
            "args": ["--dangerously"],
            "bin": "/usr/local/bin/claude",
            "terminal": "/Terminal.app",
            "policy": {"note": "Work only", "allow": ["/secret"], "deny": []}
        }));
        assert_eq!(acct["bin"], "");
        assert_eq!(acct["terminal"], "");
        assert_eq!(acct["policy"], json!({"note": "Work only"}));
        for key in ["configDir", "accountFile", "args", "metered", "quotaKey"] {
            assert!(acct.get(key).is_none(), "{key} leaked");
        }
        let acct = person(&json!({"id": "x", "policy": {"note": "", "deny": ["/"]}}));
        assert!(acct.get("policy").is_none());

        let mon = monitor(
            &json!({"id": "m", "label": "Disk", "path": "/private", "action": {"id": "open"}, "state": "ok"}),
        );
        assert_eq!(mon, json!({"id": "m", "label": "Disk", "state": "ok"}));
        let mach = computer(
            &json!({"id": "mac", "name": "Mac", "can": {"shells": ["rm"], "files": true}, "host": "h"}),
        );
        assert_eq!(mach["can"], json!({"shells": [], "files": false}));
        assert_eq!(mach["host"], "h");
        let prefs_out = settings(
            &json!({"hibernateMin": 10, "policyOk": {"/secret": true}, "allowMetered": true, "keepAwake": true}),
        );
        assert_eq!(prefs_out["policyOk"], json!({}));
        assert_eq!(prefs_out["allowMetered"], false);
        assert_eq!(prefs_out["keepAwake"], true);

        let prefs = prefs(Some(Access::Edits)); // cap = edits (2)
        let caps = abilities(
            "claude-1",
            &json!({
                "access": ["plan", "ask", "edits", "auto", "full", "weird"],
                "models": [
                    {"id": "free", "metered": false},
                    {"id": "paid", "metered": true},
                    {"id": "maybe", "metered": "yes"}
                ],
                "commands": []
            }),
            &prefs,
        );
        assert_eq!(caps["access"], json!(["plan", "ask", "edits", "weird"])); // unknown index -1 <= cap, as in TS
        assert_eq!(caps["models"], json!([{"id": "free", "metered": false}]));
        assert_eq!(abilities("claude-1", &Value::Null, &prefs), Value::Null);

        let sends = messages(&[
            json!({"id": "a", "do": {"type": "send"}}),
            json!({"id": "b", "do": {"type": "start"}}),
            json!({"id": "c", "do": {"type": "check"}}),
        ]);
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["id"], "a");
    }

    #[test]
    fn boot_and_event_redact_every_outbound_surface() {
        let st = state();
        let mut sessions = vec![
            json!({"uid": "human", "account": "claude-1", "title": "H", "origin": "baton", "status": "idle", "pinned": false, "cwd": "/work", "project": "/work", "path": "/private", "pid": 1, "pending": []}),
            json!({"uid": "auto-idle", "account": "claude-1", "title": "AI", "origin": "automated", "status": "idle", "pinned": false, "cwd": "/work", "project": "/work", "pending": []}),
            json!({"uid": "auto-busy", "account": "claude-1", "title": "AB", "origin": "automated", "status": "working", "pinned": false, "cwd": "/work", "project": "/work", "pending": []}),
            json!({"uid": "auto-pinned", "account": "claude-1", "title": "AP", "origin": "automated", "status": "idle", "pinned": true, "cwd": "/work", "project": "/work", "pending": []}),
        ];
        sessions[0]["pending"] = json!([pending(
            "permission",
            vec![
                json!({"id": "ok", "kind": "allow"}),
                json!({"id": "always", "kind": "always"}),
                json!({"id": "deny", "kind": "deny"})
            ]
        )]);
        let b = json!({
            "version": "1.0",
            "home": "/Users/owner",
            "accounts": [{
                "id": "claude-1", "provider": "claude", "label": "Claude", "badge": "C", "color": "#f80",
                "family": "anthropic", "group": "personal", "enabled": true, "installed": true,
                "configDir": "/private", "accountFile": "/private/auth", "args": ["--dangerous"],
                "bin": "/bin/claude", "terminal": "/Terminal", "policy": {"note": "note", "allow": ["/secret"]},
                "metered": ["paid/"]
            }],
            "sessions": sessions,
            "caps": {
                "claude-1": {
                    "models": [{"id": "free", "metered": false}, {"id": "paid", "metered": true}],
                    "access": ["plan", "ask", "edits", "auto", "full"],
                    "commands": [], "at": 1
                }
            },
            "quotas": [{"account": "claude-1"}],
            "prefs": {"hibernateMin": 10, "policyOk": {"/secret": true}, "allowMetered": true, "keepAwake": true},
            "links": [{"kind": "check", "from": "human", "to": "tofu"}],
            "ensembles": [{"id": "e"}],
            "triggers": [
                {"id": "send", "do": {"type": "send"}},
                {"id": "start", "do": {"type": "start"}}
            ],
            "connections": [{"url": "https://secret.example"}],
            "systems": [{"id": "sys", "path": "/private", "action": {"id": "a"}, "label": "S"}],
            "machines": [{"id": "mac", "can": {"shells": ["x"], "files": true}}],
            "watches": [{"job": "j"}],
            "indexing": false,
            "pid": 999
        });
        let out = boot_for_phone(&b, &st.prefs);
        assert_eq!(out["home"], "/Users/owner");
        assert_eq!(out["version"], "1.0");
        let ids: Vec<_> = out["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["uid"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["human", "auto-busy", "auto-pinned"]);
        assert!(out["sessions"][0].get("path").is_none());
        assert!(out["sessions"][0].get("pid").is_none());
        assert_eq!(
            out["sessions"][0]["pending"][0]["choices"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(out["accounts"][0]["bin"], "");
        assert_eq!(out["accounts"][0]["terminal"], "");
        assert!(out["accounts"][0].get("configDir").is_none());
        assert!(out["accounts"][0].get("args").is_none());
        assert!(out["caps"]["claude-1"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["metered"] != true));
        assert!(out["caps"]["claude-1"]["access"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a != "full"));
        assert_eq!(out["prefs"]["policyOk"], json!({}));
        assert_eq!(out["prefs"]["allowMetered"], false);
        assert_eq!(out["triggers"].as_array().unwrap().len(), 1);
        assert!(out["systems"][0].get("path").is_none());
        assert!(out["systems"][0].get("action").is_none());
        assert_eq!(
            out["machines"][0]["can"],
            json!({"shells": [], "files": false})
        );
        assert!(out.get("connections").is_none());
        assert!(out.get("pid").is_none());
        assert_eq!(out["indexing"], false);
        assert_eq!(out["links"], b["links"]);
        assert_eq!(out["quotas"], b["quotas"]);
        assert_eq!(out["watches"], b["watches"]);

        // Event redaction follows subscriptions and redacts the same surfaces.
        let mut subs = HashSet::new();
        assert_eq!(
            event(
                &json!({"t": "sessions", "list": [{"uid": "a", "origin": "automated", "status": "idle", "pinned": false}]}),
                &subs,
                &st.prefs
            ),
            None
        );
        let ev = event(&json!({"t": "sessions", "list": [{"uid": "a", "origin": "baton", "status": "idle", "pinned": false, "account": "claude-1", "path": "/p", "pending": []}]}), &subs, &st.prefs).unwrap();
        assert_eq!(ev["list"][0]["uid"], "a");
        assert!(ev["list"][0].get("path").is_none());

        let items =
            json!({"t": "items", "uid": "a", "items": [{"k": "tool", "out": "x".repeat(6001)}]});
        assert_eq!(event(&items, &subs, &st.prefs), None);
        subs.insert("a".into());
        let ev = event(&items, &subs, &st.prefs).unwrap();
        assert_eq!(
            ev["items"][0]["out"].as_str().unwrap().chars().count(),
            6002
        );

        let drop = json!({"t": "drop", "uid": "a"});
        assert_eq!(event(&drop, &subs, &st.prefs), Some(drop.clone()));
        assert_eq!(
            event(&json!({"t": "drop", "uid": "other"}), &subs, &st.prefs),
            None
        );
        assert_eq!(
            event(&json!({"t": "toast", "msg": "x"}), &subs, &st.prefs),
            Some(json!({"t": "toast", "msg": "x"}))
        );
        assert_eq!(
            event(
                &json!({"t": "notify", "seen": true, "uid": "a"}),
                &subs,
                &st.prefs
            ),
            None
        );
        assert_eq!(
            event(
                &json!({"t": "notify", "seen": false, "uid": "a"}),
                &subs,
                &st.prefs
            ),
            Some(json!({"t": "notify", "seen": false, "uid": "a"}))
        );
        assert_eq!(event(&json!({"t": "caps", "account": "claude-1", "caps": {"models": [{"id": "p", "metered": true}], "access": ["full"]}}), &subs, &st.prefs).unwrap()["caps"]["models"], json!([]));
        assert_eq!(
            event(
                &json!({"t": "prefs", "prefs": {"policyOk": {"/x": true}, "allowMetered": true}}),
                &subs,
                &st.prefs
            )
            .unwrap()["prefs"],
            json!({"policyOk": {}, "allowMetered": false})
        );
        assert_eq!(event(&json!({"t": "accounts", "list": [{"id": "x", "bin": "/b", "terminal": "/t", "args": []}]}), &subs, &st.prefs).unwrap()["list"][0]["bin"], "");
        assert_eq!(event(&json!({"t": "triggers", "list": [{"do": {"type": "start"}}, {"do": {"type": "send"}}]}), &subs, &st.prefs).unwrap()["list"].as_array().unwrap().len(), 1);
        assert!(event(
            &json!({"t": "systems", "list": [{"id": "s", "path": "/p", "action": {}}]}),
            &subs,
            &st.prefs
        )
        .unwrap()["list"][0]
            .get("path")
            .is_none());
        assert_eq!(event(&json!({"t": "machines", "list": [{"id": "m", "can": {"files": true, "shells": ["x"]}}]}), &subs, &st.prefs).unwrap()["list"][0]["can"], json!({"shells": [], "files": false}));
        assert_eq!(event(&json!({"t": "unknown"}), &subs, &st.prefs), None);
    }

    #[test]
    fn refusal_messages_and_activity_titles() {
        let v = Verdict {
            ok: false,
            confirm: Some(vec![
                crate::policy::ConfirmItem {
                    key: "reserve:five".into(),
                    title: "Reserve".into(),
                    text: "".into(),
                },
                crate::policy::ConfirmItem {
                    key: "folder:claude-1|/x".into(),
                    title: "Trust this folder".into(),
                    text: "".into(),
                },
                crate::policy::ConfirmItem {
                    key: "metered:paid".into(),
                    title: "Second".into(),
                    text: "".into(),
                },
            ]),
            refuse: None,
        };
        assert_eq!(
            refusal_message(&v).unwrap().0,
            "Trust this folder Answer this on the Mac."
        );
        let only_reserve = Verdict {
            ok: false,
            confirm: Some(vec![crate::policy::ConfirmItem {
                key: "reserve:five".into(),
                title: "Reserve".into(),
                text: "".into(),
            }]),
            refuse: None,
        };
        assert!(refusal_message(&only_reserve).is_none());
        assert!(refusal_message(&Verdict {
            ok: false,
            confirm: None,
            refuse: None
        })
        .is_none());

        let st = state();
        assert_eq!(described("s1", &st), "A title");
        assert_eq!(described("/work/repo", &st), "/work/repo");
        let home = home_dir().to_string_lossy().to_string();
        let child = format!("{home}/child");
        assert_eq!(described_in(&child, &[]), "~/child");
        assert_eq!(described_in(&home, &[]), "~");
        assert_eq!(
            described_in("sess", &[json!({"uid": "sess", "title": ""})]),
            "sess"
        );
    }

    #[test]
    fn rate_limiter_slides_the_window_per_key() {
        let mut lim = RateLimiter::default();
        assert!(lim.under_at("d", 2, 1000, 100));
        assert!(lim.under_at("d", 2, 1000, 200));
        assert!(!lim.under_at("d", 2, 1000, 300));
        // At exactly t - window the old entry expires (strictly greater).
        assert!(lim.under_at("d", 2, 1000, 1100)); // 100 expired, 200 + 1100
        assert!(!lim.under_at("d", 2, 1000, 1101));
        assert!(lim.under_at("d", 2, 1000, 1201)); // 200 expired, 1100 + 1201
        assert!(lim.under_at("other", 1, 1000, 100));
        assert!(!lim.under_at("other", 1, 1000, 100));
        lim.reset();
        assert!(lim.under_at("d", 1, 1000, 100));
    }

    #[test]
    fn general_per_method_and_spawn_limits_apply_per_device() {
        let st = state();
        let mut lim = RateLimiter::default();
        let t = 1_000_000;

        // General limit: 600 calls per minute per device.
        for _ in 0..600 {
            ok(authorize_at(
                &st,
                &mut lim,
                "d1",
                Scope::View,
                "hello",
                &json!({}),
                t,
            ));
        }
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d1",
                Scope::View,
                "hello",
                &json!({}),
                t
            )),
            "Too many requests. Wait a moment."
        );
        ok(authorize_at(
            &st,
            &mut lim,
            "d2",
            Scope::View,
            "hello",
            &json!({}),
            t,
        ));
        // After the window passes, the device is allowed again.
        ok(authorize_at(
            &st,
            &mut lim,
            "d1",
            Scope::View,
            "hello",
            &json!({}),
            t + 60_000,
        ));

        // Per-method max: boot 30/min, refreshQuota 3/min.
        let mut lim = RateLimiter::default();
        for _ in 0..30 {
            ok(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::View,
                "boot",
                &json!({}),
                t,
            ));
        }
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::View,
                "boot",
                &json!({}),
                t
            )),
            "Too many requests. Wait a moment."
        );
        for _ in 0..3 {
            ok(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::View,
                "refreshQuota",
                &json!({}),
                t,
            ));
        }
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::View,
                "refreshQuota",
                &json!({}),
                t
            )),
            "Too many requests. Wait a moment."
        );
        // The per-method check is before clean, so a bad argument still reports the limit.
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::View,
                "refreshQuota",
                &json!({}),
                t
            )),
            "Too many requests. Wait a moment."
        );

        // Spawn limit: 15 per 10 minutes. trigger spawns one.
        let mut lim = RateLimiter::default();
        let trigger = json!({"when": {"type": "time", "at": 1}, "do": {"type": "send", "uid": "s1", "text": "x"}});
        for _ in 0..15 {
            ok(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::Act,
                "trigger",
                &trigger,
                t,
            ));
        }
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::Act,
                "trigger",
                &trigger,
                t
            )),
            "Too many requests. Wait a moment."
        );
        // Spawn tokens are per device.
        ok(authorize_at(
            &st,
            &mut lim,
            "other",
            Scope::Act,
            "trigger",
            &trigger,
            t,
        ));
        // 9 minutes 59 seconds later still limited; 10 minutes later freed.
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::Act,
                "trigger",
                &trigger,
                t + 599_000
            )),
            "Too many requests. Wait a moment."
        );
        ok(authorize_at(
            &st,
            &mut lim,
            "d",
            Scope::Act,
            "trigger",
            &trigger,
            t + 600_000,
        ));

        // ensemble consumes one token per member, and a failed group keeps the
        // tokens it already took (matching the loop in core/remote.ts).
        let mut lim = RateLimiter::default();
        let five = json!({
            "prompt": "x",
            "cwd": "/work/repo",
            "members": vec![json!({"account": "claude-1"}); 5]
        });
        for _ in 0..2 {
            ok(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::Act,
                "ensemble",
                &five,
                t,
            )); // 10 tokens
        }
        let over = json!({
            "prompt": "x",
            "cwd": "/work/repo",
            "members": vec![json!({"account": "claude-1"}); 6]
        });
        // Only 5 members are cleaned, so 5 tokens fit exactly... wait 10 used,
        // 5 left, so this succeeds. Then any further spawn is denied.
        ok(authorize_at(
            &st,
            &mut lim,
            "d",
            Scope::Act,
            "ensemble",
            &over,
            t,
        ));
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "d",
                Scope::Act,
                "ensemble",
                &json!({"prompt": "x", "cwd": "/work/repo", "members": [{"account": "claude-1"}]}),
                t
            )),
            "Too many requests. Wait a moment."
        );
    }

    #[test]
    fn act_methods_need_act_scope_and_denials_do_not_spend_limits() {
        let st = state();
        let mut lim = RateLimiter::default();
        let t = 1000;
        for method in [
            "send",
            "start",
            "answer",
            "configure",
            "pin",
            "trigger",
            "fireTrigger",
            "read",
            "machineWatch",
        ] {
            assert_eq!(
                denied(authorize_at(
                    &st,
                    &mut lim,
                    "view",
                    Scope::View,
                    method,
                    &json!({}),
                    t
                )),
                "This phone may only look",
                "{method}"
            );
        }
        assert!(
            lim.seen.is_empty(),
            "denials before the limit check must not spend tokens"
        );
        assert_eq!(
            denied(authorize_at(
                &st,
                &mut lim,
                "view",
                Scope::View,
                "terminal",
                &json!({}),
                t
            )),
            "This works on the Mac only"
        );
        assert!(lim.seen.is_empty());
        // Reads such as boot and presence work for a view phone.
        ok(authorize_at(
            &st,
            &mut lim,
            "view",
            Scope::View,
            "boot",
            &json!({}),
            t,
        ));
        let q = ok(authorize_at(
            &st,
            &mut lim,
            "view",
            Scope::View,
            "presence",
            &json!({"uid": "s1", "focused": true}),
            t,
        ));
        assert_eq!(q, json!({"uid": null, "focused": true}));
        let q = ok(authorize_at(
            &st,
            &mut lim,
            "act",
            Scope::Act,
            "presence",
            &json!({"uid": "s1", "focused": true}),
            t,
        ));
        assert_eq!(q, json!({"uid": "s1", "focused": true}));
        // Direct clean also enforces the same refusal.
        assert_eq!(
            denied(clean(&st, "pin", &json!({"uid": "s1"}), Scope::View)),
            "This phone may only look"
        );
        assert_eq!(
            denied(clean(&st, "unknown", &json!({}), Scope::Act)),
            "This works on the Mac only"
        );
    }

    #[test]
    fn keyed_acting_calls_run_once_per_device_and_key() {
        let st = state();
        let mut lim = RateLimiter::default();
        let t = 1000;
        let calls = std::cell::Cell::new(0);
        fn go(
            st: &RemoteState,
            lim: &mut RateLimiter,
            calls: &std::cell::Cell<i32>,
            t: i64,
            device: &str,
            key: Option<&str>,
            method: &str,
            params: Value,
        ) -> Result<Value> {
            run_with_at(
                st,
                lim,
                device,
                Scope::Act,
                method,
                &params,
                key,
                t,
                |_, _| {
                    calls.set(calls.get() + 1);
                    Ok(json!({"n": calls.get()}))
                },
                |_, _, _| {},
            )
        }

        let p = json!({"uid": "s1", "text": "hi"});
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d1",
                Some("k1"),
                "send",
                p.clone()
            )
            .unwrap(),
            json!({"n": 1})
        );
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d1",
                Some("k1"),
                "send",
                p.clone()
            )
            .unwrap(),
            json!({"n": 1})
        );
        assert_eq!(calls.get(), 1);
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d1",
                Some("k2"),
                "send",
                p.clone()
            )
            .unwrap(),
            json!({"n": 2})
        );
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d2",
                Some("k1"),
                "send",
                p.clone()
            )
            .unwrap(),
            json!({"n": 3})
        );
        // Keys are per device and share one map across acting methods.
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d1",
                Some("k1"),
                "answer",
                json!({"uid": "s1", "id": "p", "answer": {"choice": "deny"}})
            )
            .unwrap(),
            json!({"n": 1})
        );
        assert_eq!(calls.get(), 3);
        // Read calls ignore keys and are answered afresh.
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d1",
                Some("k1"),
                "hello",
                json!({})
            )
            .unwrap(),
            json!({"n": 4})
        );
        assert_eq!(
            go(
                &st,
                &mut lim,
                &calls,
                t,
                "d1",
                Some("k1"),
                "hello",
                json!({})
            )
            .unwrap(),
            json!({"n": 5})
        );
        // Empty keys are not cached.
        assert_eq!(
            go(&st, &mut lim, &calls, t, "d1", Some(""), "send", p.clone()).unwrap(),
            json!({"n": 6})
        );
        assert_eq!(
            go(&st, &mut lim, &calls, t, "d1", Some(""), "send", p.clone()).unwrap(),
            json!({"n": 7})
        );
        // A keyed call consumes the general limit twice (outer and inner run).
        assert_eq!(lim.seen.get("d3").map(Vec::len).unwrap_or(0), 0);
        go(&st, &mut lim, &calls, t, "d3", Some("k"), "send", p.clone()).unwrap();
        assert_eq!(lim.seen.get("d3").map(Vec::len), Some(2));

        // Errors are cached too, as the promise is in core/remote.ts.
        let mut lim2 = RateLimiter::default();
        let mut calls2 = 0;
        let mut fail = |key: &str| {
            run_with_at(
                &st,
                &mut lim2,
                "d",
                Scope::Act,
                "send",
                &json!({"uid": "s1", "text": 5}),
                Some(key),
                t,
                |_, _| {
                    calls2 += 1;
                    Ok(json!({}))
                },
                |_, _, _| {},
            )
        };
        assert_eq!(denied(fail("key")), "Missing: message");
        assert_eq!(denied(fail("key")), "Missing: message");
        assert_eq!(calls2, 0);
        // The oldest entry is evicted once the map holds more than 300 keys.
        for n in 0..KEYS {
            lim2.remember_once("d", &format!("fill-{n}"), Ok(json!(n)), t + n as i64);
        }
        assert!(lim2.cached_once("d", "key").is_none());
        assert!(lim2.cached_once("d", "fill-0").is_some());
        // An insertion more than a day later drops entries older than 24h.
        lim2.remember_once("d", "late", Ok(json!("late")), t + REMEMBER + 10);
        assert!(lim2.cached_once("d", "fill-0").is_none());
        assert!(lim2.cached_once("d", "fill-9").is_none());
        assert!(lim2.cached_once("d", "fill-10").is_some());
        assert!(lim2.cached_once("d", "late").is_some());
    }

    #[test]
    fn acting_calls_are_audited_with_the_same_targets() {
        let st = state();
        let mut lim = RateLimiter::default();
        let mut log: Vec<(String, String, String)> = Vec::new();
        let t = 5000;
        let mut call = |method: &str, params: Value, key: Option<&str>| {
            run_with_at(
                &st,
                &mut lim,
                "d1",
                Scope::Act,
                method,
                &params,
                key,
                t,
                |m, _| Ok(json!({"method": m})),
                |device, action, target| log.push((device.into(), action.into(), target.into())),
            )
        };
        call("pin", json!({"uid": "s1", "v": true}), None).unwrap();
        call(
            "start",
            json!({"account": "claude-1", "cwd": "/work/repo", "prompt": "x"}),
            None,
        )
        .unwrap();
        call("cancelTrigger", json!({"id": "t1"}), None).unwrap();
        call("send", json!({"uid": "s1", "text": "x"}), Some("key")).unwrap();
        call("send", json!({"uid": "s1", "text": "x"}), Some("key")).unwrap();
        // read/unread leave no activity trace; neither do reads.
        call("read", json!({"uid": "s1"}), None).unwrap();
        call("unread", json!({"uid": "s1"}), None).unwrap();
        call("boot", json!({}), None).unwrap();
        let got: Vec<_> = log
            .iter()
            .map(|(d, a, t)| (d.as_str(), a.as_str(), t.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("d1", "pin", "s1"),
                ("d1", "start", "claude-1"),
                ("d1", "cancelTrigger", "t1"),
                ("d1", "send", "s1"),
            ]
        );
    }
}
