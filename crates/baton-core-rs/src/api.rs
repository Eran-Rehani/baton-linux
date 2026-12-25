//! RPC method table corresponding to `core/api.ts`.
//!
//! Keep the inventory complete when the TypeScript API grows. Methods without a
//! Rust implementation are intentionally closed and return `ApiError::Unsupported`.

use crate::{
    baton_env, config, connections, db, git, hub, insights, policy, pty, quota, relay, systems,
    transcript,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The complete RPC method inventory from `core/api.ts`, including the `boot`
/// shorthand property.
pub const API_METHODS: &[&str] = &[
    "boot",
    "hello",
    "open",
    "close",
    "earlier",
    "subagent",
    "context",
    "start",
    "send",
    "unqueue",
    "interrupt",
    "answer",
    "configure",
    "release",
    "branch",
    "takeover",
    "tty",
    "terminal",
    "pin",
    "archive",
    "rename",
    "annotate",
    "read",
    "unread",
    "presence",
    "result",
    "brief",
    "handoff",
    "crosscheck",
    "sendBack",
    "ensemble",
    "synthesize",
    "winner",
    "dropEnsemble",
    "exportMd",
    "trigger",
    "cancelTrigger",
    "fireTrigger",
    "rank",
    "verdict",
    "refreshQuota",
    "quotaHistory",
    "caps",
    "search",
    "insights",
    "changes",
    "files",
    "systems",
    "machines",
    "machineJob",
    "machineLog",
    "machineWatch",
    "machineCancel",
    "machineFiles",
    "machinePreview",
    "machineFetch",
    "machineScreen",
    "machineLogin",
    "machineAdd",
    "machineRemove",
    "connectionAdd",
    "connectionLogin",
    "connectionCancel",
    "connectionSet",
    "connectionRemove",
    "connectionInfo",
    "ungrant",
    "projectAdd",
    "projectRemove",
    "check",
    "prefs",
    "account",
    "reveal",
    "openPath",
    "quotabar",
    "folder",
    "term",
    "termIn",
    "termSize",
    "termEnd",
    "ui",
    "status",
    "quit",
];

/// Methods present in TypeScript for which this Rust crate has no equivalent
/// end-to-end operation yet. Similar low-level parsing or persistence helpers
/// do not count as an API equivalent.
pub const IMPLEMENTED_METHODS: &[&str] = &[
    "boot",
    "hello",
    "open",
    "close",
    "earlier",
    "subagent",
    "context",
    "send",
    "unqueue",
    "interrupt",
    "answer",
    "configure",
    "release",
    "pin",
    "archive",
    "rename",
    "annotate",
    "read",
    "unread",
    "presence",
    "winner",
    "dropEnsemble",
    "trigger",
    "cancelTrigger",
    "rank",
    "verdict",
    "refreshQuota",
    "quotaHistory",
    "search",
    "insights",
    "changes",
    "systems",
    "check",
    "prefs",
    "account",
    "ungrant",
    "folder",
    "term",
    "termIn",
    "termSize",
    "termEnd",
    "ui",
    "status",
    "files",
    "connectionAdd",
    "connectionLogin",
    "connectionCancel",
    "connectionSet",
    "connectionRemove",
    "connectionInfo",
    "projectAdd",
    "projectRemove",
    "reveal",
    "openPath",
    "machines",
    "machineAdd",
    "machineRemove",
    "tty",
    "terminal",
    "caps",
    "result",
    "brief",
    "exportMd",
    "quotabar",
    "quit",
];

pub const UNSUPPORTED_METHODS: &[&str] = &[
    "start",
    "branch",
    "takeover",
    "handoff",
    "crosscheck",
    "sendBack",
    "ensemble",
    "synthesize",
    "fireTrigger",
    "machineJob",
    "machineLog",
    "machineWatch",
    "machineCancel",
    "machineFiles",
    "machinePreview",
    "machineFetch",
    "machineScreen",
    "machineLogin",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    Unsupported { method: String },
    UnknownMethod { method: String },
    Invalid(String),
    Internal(String),
}

impl ApiError {
    pub fn unsupported(method: impl Into<String>) -> Self {
        Self::Unsupported {
            method: method.into(),
        }
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported { method } => {
                write!(f, "Method '{method}' is not yet supported by baton-core-rs")
            }
            Self::UnknownMethod { method } => write!(f, "Unknown API method '{method}'"),
            Self::Invalid(message) | Self::Internal(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ApiError {}

impl From<hub::HubError> for ApiError {
    fn from(value: hub::HubError) -> Self {
        Self::Internal(value.to_string())
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Internal(value.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientKind {
    Ui,
    Shell,
    Phone,
}

/// Per-connection state used by RPC handlers. The callback carries PTY output
/// and other direct client events; it must not capture credentials.
pub struct ApiClient {
    pub id: String,
    pub kind: ClientKind,
    pub view_only: bool,
    pub subscriptions: HashSet<String>,
    pub terms: HashSet<String>,
    pub device_id: Option<String>,
    pub send: Arc<dyn Fn(Value) + Send + Sync>,
}

impl ApiClient {
    pub fn new(id: impl Into<String>, send: impl Fn(Value) + Send + Sync + 'static) -> Self {
        Self {
            id: id.into(),
            kind: ClientKind::Ui,
            view_only: false,
            subscriptions: HashSet::new(),
            terms: HashSet::new(),
            device_id: None,
            send: Arc::new(send),
        }
    }
}

/// Runtime services needed by the supported RPC methods. Paths are explicit so
/// tests and alternate hosts can use isolated configuration locations.
pub struct ApiContext<'a> {
    pub hub: &'a hub::Hub,
    pub db: &'a Connection,
    pub accounts: &'a mut Vec<config::Account>,
    pub prefs: &'a mut config::Prefs,
    pub accounts_path: &'a Path,
    pub prefs_path: &'a Path,
    pub quota: &'a mut quota::QuotaStore,
    pub pty: &'a pty::PtyManager,
    pub home: &'a Path,
    pub run_id: &'a str,
    pub version: &'a str,
}

/// Dispatch one API method. The method table intentionally remains closed:
/// unknown names and known-but-unimplemented names have distinct errors.
pub async fn dispatch(
    ctx: &mut ApiContext<'_>,
    method: &str,
    params: Value,
    client: &mut ApiClient,
) -> Result<Value, ApiError> {
    if !API_METHODS.contains(&method) {
        return Err(ApiError::UnknownMethod {
            method: method.to_owned(),
        });
    }
    if UNSUPPORTED_METHODS.contains(&method) {
        return Err(ApiError::unsupported(method));
    }

    let uid = || string(&params, "uid");
    let id = || string(&params, "id");
    let confirmations = || string_array(&params, "confirm");

    match method {
        "boot" => Ok(ctx.hub.boot_snapshot()),
        "hello" => {
            if client.kind != ClientKind::Phone {
                client.kind = if string(&params, "kind") == "shell" {
                    ClientKind::Shell
                } else {
                    ClientKind::Ui
                };
            }
            Ok(json!({"version": ctx.version, "run": ctx.run_id, "runtime": "rust"}))
        }
        "open" => {
            let session = uid();
            if client.subscriptions.insert(session.to_owned()) {
                ctx.hub.watching(session, 1);
            }
            ctx.hub
                .open(session, client.view_only)
                .await
                .map_err(Into::into)
        }
        "close" => {
            if client.subscriptions.remove(uid()) {
                ctx.hub.watching(uid(), -1);
            }
            Ok(Value::Null)
        }
        "earlier" => ctx
            .hub
            .earlier(
                uid(),
                string(&params, "before"),
                optional_string(&params, "until"),
            )
            .map_err(Into::into),
        "subagent" => {
            let row = ctx
                .hub
                .row(uid())
                .ok_or_else(|| ApiError::Invalid("This session no longer exists".into()))?;
            let path = row
                .data
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let items = transcript::subagent(path, string(&params, "agent"))
                .map_err(|e| ApiError::Internal(e.to_string()))?;
            serde_json::to_value(items).map_err(internal)
        }
        "context" => ctx.hub.context(uid()).await.map_err(Into::into),
        "send" => {
            let mode = if string(&params, "mode") == "queue" {
                hub::SendMode::Queue
            } else {
                hub::SendMode::Steer
            };
            let result = ctx
                .hub
                .send(
                    uid(),
                    hub::SendSpec {
                        text: string(&params, "text").to_owned(),
                        images: array(&params, "images").to_vec(),
                        mode,
                        confirm: confirmations(),
                    },
                )
                .await?;
            Ok(result)
        }
        "unqueue" => Ok(ctx
            .hub
            .unqueue(uid(), string(&params, "id"))
            .unwrap_or(Value::Null)),
        "interrupt" => {
            ctx.hub.interrupt(uid()).await?;
            Ok(Value::Null)
        }
        "answer" => {
            ctx.hub
                .answer_confirmed(
                    uid(),
                    string(&params, "id"),
                    params.get("answer").cloned().unwrap_or(Value::Null),
                    &confirmations(),
                )
                .await?;
            Ok(Value::Null)
        }
        "configure" => {
            ctx.hub
                .configure(
                    uid(),
                    params.get("set").cloned().unwrap_or_else(|| json!({})),
                )
                .await?;
            Ok(Value::Null)
        }
        "release" => {
            ctx.hub.release(uid()).await?;
            Ok(Value::Null)
        }
        "pin" => {
            ctx.hub
                .pin(uid(), boolean(&params, "v"))
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "archive" => {
            ctx.hub
                .archive(uid(), boolean(&params, "v"))
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "rename" => {
            ctx.hub
                .rename(uid(), string(&params, "title"))
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "annotate" => {
            ctx.hub
                .annotate(uid(), string(&params, "note"))
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "read" => {
            ctx.hub.mark_read(uid());
            Ok(Value::Null)
        }
        "unread" => {
            ctx.hub.mark_unread(uid()).map_err(internal)?;
            Ok(Value::Null)
        }
        "ungrant" => {
            ctx.hub.ungrant(uid()).map_err(internal)?;
            Ok(Value::Null)
        }
        "presence" => {
            let presence_uid = optional_string(&params, "uid");
            let ttl = (client.kind == ClientKind::Phone).then_some(Duration::from_secs(40));
            ctx.hub
                .set_presence(&client.id, presence_uid, boolean(&params, "focused"), ttl);
            Ok(Value::Null)
        }
        "winner" => {
            let value = relay::pick_winner(ctx.db, id(), uid())?;
            serde_json::to_value(value).map_err(internal)
        }
        "dropEnsemble" => Ok(json!(relay::delete_ensemble(ctx.db, id())? > 0)),
        "trigger" => {
            let when: relay::TriggerWhen =
                serde_json::from_value(params.get("when").cloned().unwrap_or(Value::Null))
                    .map_err(|e| ApiError::Invalid(format!("Invalid trigger schedule: {e}")))?;
            let act: relay::TriggerDo =
                serde_json::from_value(params.get("do").cloned().unwrap_or(Value::Null))
                    .map_err(|e| ApiError::Invalid(format!("Invalid trigger action: {e}")))?;
            let due_at = match &when {
                relay::TriggerWhen::Time { at } => Some(*at as i64),
                relay::TriggerWhen::Quota { account, window } => ctx
                    .quota
                    .quota_of(account)
                    .and_then(|q| q.windows.into_iter().find(|w| w.id == *window))
                    .and_then(|w| w.resets_at.map(|at| at.saturating_add(60_000))),
                relay::TriggerWhen::Session { .. } => None,
            };
            let trigger = relay::add_trigger(
                ctx.db,
                when,
                act,
                string(&params, "label"),
                due_at,
                relay::now_ms(),
                client.device_id.clone(),
                None,
            )
            .map_err(ApiError::Invalid)?;
            serde_json::to_value(trigger).map_err(internal)
        }
        "cancelTrigger" => Ok(json!(relay::cancel_trigger(ctx.db, id())?)),
        "rank" => {
            let cwd = baton_env::expand(string(&params, "cwd"));
            serde_json::to_value(ctx.quota.rank(&cwd.to_string_lossy())).map_err(internal)
        }
        "verdict" => {
            let cwd = baton_env::expand(string(&params, "cwd"));
            let verdict = policy::check(
                ctx.accounts,
                ctx.prefs,
                string(&params, "account"),
                &cwd.to_string_lossy(),
                optional_string(&params, "model"),
                &confirmations(),
            );
            serde_json::to_value(verdict).map_err(internal)
        }
        "refreshQuota" => {
            ctx.quota.probe();
            serde_json::to_value(ctx.quota.quotas()).map_err(internal)
        }
        "quotaHistory" => {
            let hours = params.get("hours").and_then(Value::as_i64).unwrap_or(168);
            serde_json::to_value(ctx.quota.history(string(&params, "account"), Some(hours)))
                .map_err(internal)
        }
        "search" => {
            let hits = insights::search_with_recency(ctx.db, string(&params, "q"), 50, |session| {
                ctx.hub.row(session).is_some()
            });
            serde_json::to_value(hits).map_err(internal)
        }
        "insights" => {
            let days = params
                .get("days")
                .and_then(Value::as_i64)
                .unwrap_or(30)
                .clamp(1, 3650);
            let from_day = optional_string(&params, "from")
                .map(str::to_owned)
                .unwrap_or_else(|| day_string(unix_day() - days + 1));
            let report = insights::insights(
                ctx.db,
                &from_day,
                |session| {
                    let row = ctx.hub.row(session)?;
                    Some(insights::SessionMeta {
                        account: row.data.get("account")?.as_str()?.to_owned(),
                        cwd: row
                            .data
                            .get("cwd")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        title: ctx
                            .hub
                            .view(session)
                            .and_then(|v| v.get("title").and_then(Value::as_str).map(str::to_owned))
                            .unwrap_or_default(),
                    })
                },
                project_name,
            )?;
            serde_json::to_value(report).map_err(internal)
        }
        "changes" => {
            let cwd = if let Some(session) = optional_string(&params, "uid") {
                ctx.hub
                    .view(session)
                    .and_then(|v| v.get("cwd").and_then(Value::as_str).map(str::to_owned))
                    .unwrap_or_else(|| {
                        baton_env::expand(string(&params, "cwd"))
                            .to_string_lossy()
                            .into_owned()
                    })
            } else {
                baton_env::expand(string(&params, "cwd"))
                    .to_string_lossy()
                    .into_owned()
            };
            serde_json::to_value(git::changes(&cwd)).map_err(internal)
        }
        "systems" => {
            let cache_ms = if boolean(&params, "force") { 0 } else { 30_000 };
            serde_json::to_value(systems::refresh_systems_at(ctx.home, cache_ms).await)
                .map_err(internal)
        }
        "check" => {
            let result = systems::check_in(string(&params, "id"), ctx.home)
                .await
                .map_err(ApiError::Internal)?;
            serde_json::to_value(result).map_err(internal)
        }
        "prefs" => {
            let reserve_changed = params.get("reserve").is_some_and(Value::is_object);
            let mut merged = serde_json::to_value(&*ctx.prefs).map_err(internal)?;
            merge_json(&mut merged, &params);
            let next: config::Prefs = serde_json::from_value(merged)
                .map_err(|e| ApiError::Invalid(format!("Invalid preferences: {e}")))?;
            config::save_prefs(ctx.prefs_path, &next).map_err(internal)?;
            *ctx.prefs = next;
            ctx.hub.set_prefs(ctx.prefs.clone());
            ctx.quota.set_prefs(ctx.prefs.clone());
            if reserve_changed {
                ctx.quota.publish();
            }
            Ok(serde_json::to_value(&*ctx.prefs).map_err(internal)?)
        }
        "account" => {
            let account_id = id();
            let account = ctx
                .accounts
                .iter_mut()
                .find(|account| account.id == account_id)
                .ok_or_else(|| ApiError::Invalid(format!("Unknown account: {account_id}")))?;
            let set = params
                .get("set")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(value) = set.get("label").and_then(Value::as_str) {
                account.label = value.to_owned();
            }
            if let Some(value) = set.get("badge").and_then(Value::as_str) {
                account.badge = value.to_owned();
            }
            if let Some(value) = set.get("color").and_then(Value::as_str) {
                account.color = value.to_owned();
            }
            if let Some(value) = set.get("enabled").and_then(Value::as_bool) {
                account.enabled = value;
            }
            if let Some(order) = params.get("order").and_then(Value::as_array) {
                let ranks: std::collections::HashMap<&str, usize> = order
                    .iter()
                    .enumerate()
                    .filter_map(|(i, v)| v.as_str().map(|name| (name, i)))
                    .collect();
                ctx.accounts
                    .sort_by_key(|a| ranks.get(a.id.as_str()).copied().unwrap_or(usize::MAX));
            }
            config::save_accounts(ctx.accounts_path, ctx.accounts).map_err(internal)?;
            ctx.hub.set_accounts(ctx.accounts.clone());
            ctx.quota.set_accounts(ctx.accounts.clone());
            Ok(Value::Null)
        }
        "folder" => {
            let path = baton_env::expand(string(&params, "path"));
            Ok(json!({
                "ok": path.is_dir(),
                "git": path.join(".git").exists(),
                "path": path.to_string_lossy(),
            }))
        }
        "term" => {
            let cols = positive_u16(&params, "cols", 80);
            let rows = positive_u16(&params, "rows", 24);
            let cwd = baton_env::expand(string(&params, "cwd"));
            let sink = Arc::clone(&client.send);
            let term = ctx
                .pty
                .open(
                    &cwd.to_string_lossy(),
                    optional_string(&params, "account"),
                    cols,
                    rows,
                    None,
                    Arc::new(move |id, data| sink(json!({"t":"term", "id":id, "d":data}))),
                )
                .map_err(ApiError::Internal)?;
            client.terms.insert(term.clone());
            Ok(json!(term))
        }
        "termIn" => {
            let term = string(&params, "id");
            Ok(json!(
                client.terms.contains(term) && ctx.pty.write(term, string(&params, "d"))
            ))
        }
        "termSize" => {
            let term = string(&params, "id");
            let cols = positive_u16(&params, "c", 80);
            let rows = positive_u16(&params, "r", 24);
            Ok(json!(
                client.terms.contains(term) && ctx.pty.resize(term, cols, rows)
            ))
        }
        "termEnd" => {
            let term = string(&params, "id");
            if client.terms.remove(term) {
                ctx.pty.close(term);
            }
            Ok(Value::Null)
        }
        "ui" => {
            let current = db::kv::get(ctx.db, "ui")?.unwrap_or_else(|| json!({}));
            let mut merged = current;
            merge_json(&mut merged, &params);
            if params.as_object().is_some_and(|object| !object.is_empty()) {
                db::kv::set(ctx.db, "ui", &merged)?;
            }
            Ok(merged)
        }
        "status" => {
            let working: Vec<Value> = ctx
                .hub
                .list()
                .into_iter()
                .filter(|session| {
                    matches!(
                        session["status"].as_str(),
                        Some("working" | "waiting" | "starting")
                    )
                })
                .map(|session| json!({"uid":session["uid"], "title":session["title"]}))
                .collect();
            let armed = relay::list_armed(ctx.db)?.len();
            Ok(json!({
                "working": working,
                "armed": armed,
                "timers": 0,
                "watches": 0,
                "live": ctx.hub.driver_count(),
                "terms": ctx.pty.count(),
                "phones": false,
            }))
        }
        "connectionAdd" => {
            connections::connection_add(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "connectionLogin" => {
            connections::connection_login(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "connectionCancel" => {
            connections::connection_cancel(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "connectionSet" => {
            connections::connection_set(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "connectionRemove" => {
            connections::connection_remove(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "connectionInfo" => {
            connections::connection_info(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "projectAdd" => {
            connections::project_add_rpc(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "projectRemove" => {
            connections::project_remove_rpc(&params).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "files" => {
            let cwd = string(&params, "cwd");
            let query = string(&params, "q").to_ascii_lowercase();
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .min(200) as usize;
            let root = if cwd.is_empty() {
                ctx.home.to_path_buf()
            } else {
                baton_env::expand(cwd)
            };
            let listed = Command::new("git")
                .args(["ls-files", "-z"])
                .current_dir(&root)
                .output();
            let mut scored: Vec<(i32, String)> = Vec::new();
            if let Ok(out) = listed {
                if out.status.success() {
                    for raw in out.stdout.split(|b| *b == 0) {
                        if raw.is_empty() {
                            continue;
                        }
                        if let Ok(rel) = std::str::from_utf8(raw) {
                            let score = git::score_file(rel, &query);
                            if score >= 0 {
                                scored.push((score, rel.to_owned()));
                            }
                        }
                    }
                }
            }
            scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            let items: Vec<String> = scored.into_iter().take(limit).map(|(_, p)| p).collect();
            Ok(json!(items))
        }
        "reveal" | "openPath" => {
            let raw = string(&params, "path");
            if raw.is_empty() {
                return Err(ApiError::Invalid("Missing path".into()));
            }
            let target = safe_home_path(ctx.home, raw)?;
            let open_target = if method == "reveal" {
                target.parent().unwrap_or(&target).to_path_buf()
            } else {
                target
            };
            Command::new("/usr/bin/xdg-open")
                .arg(&open_target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| ApiError::Internal(format!("xdg-open failed: {e}")))?;
            Ok(Value::Null)
        }
        "machines" => {
            let list = db::kv_get(ctx.db, "machines")
                .ok()
                .flatten()
                .unwrap_or_else(|| json!([]));
            Ok(list)
        }
        "machineAdd" => {
            let alias = string(&params, "alias").trim();
            if alias.is_empty() {
                return Err(ApiError::Invalid("Missing machine alias".into()));
            }
            let mut list: Vec<Value> = db::kv_get(ctx.db, "machines")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            if !list.iter().any(|m| m.get("alias").and_then(Value::as_str) == Some(alias)) {
                list.push(json!({
                    "alias": alias,
                    "label": optional_string(&params, "label").unwrap_or(alias),
                    "kind": optional_string(&params, "kind").unwrap_or("linux"),
                }));
                db::kv_set(ctx.db, "machines", &json!(list))?;
            }
            Ok(json!(list))
        }
        "machineRemove" => {
            let alias = string(&params, "alias");
            let mut list: Vec<Value> = db::kv_get(ctx.db, "machines")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            list.retain(|m| m.get("alias").and_then(Value::as_str) != Some(alias));
            db::kv_set(ctx.db, "machines", &json!(list))?;
            Ok(json!(list))
        }
        "tty" => Ok(json!({"terms": ctx.pty.count()})),
        "terminal" => {
            let raw = optional_string(&params, "cwd").unwrap_or("");
            let cwd = if raw.is_empty() {
                ctx.home.to_path_buf()
            } else {
                safe_home_path(ctx.home, raw)?
            };
            let term = std::env::var("TERMINAL")
                .ok()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    ["kitty", "alacritty", "foot", "x-terminal-emulator", "xterm"]
                        .into_iter()
                        .find(|b| baton_env::which(b, None).is_some())
                        .map(str::to_string)
                })
                .ok_or_else(|| ApiError::Internal("No terminal emulator found".into()))?;
            Command::new(&term)
                .current_dir(&cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| ApiError::Internal(format!("Failed to launch {term}: {e}")))?;
            Ok(json!({"terminal": term}))
        }
        "caps" => {
            let caps: Vec<Value> = ctx
                .accounts
                .iter()
                .map(|a| {
                    json!({
                        "id": a.id,
                        "provider": a.provider,
                        "enabled": a.enabled,
                        "bin": a.bin,
                    })
                })
                .collect();
            Ok(json!(caps))
        }
        "result" => {
            let session = uid();
            let opened = ctx
                .hub
                .open(session, true)
                .await
                .map_err(ApiError::from)?;
            let last_text = opened
                .get("items")
                .and_then(Value::as_array)
                .and_then(|items| {
                    items.iter().rev().find_map(|item| {
                        let k = item.get("k").and_then(Value::as_str);
                        if matches!(k, Some("text" | "assistant")) {
                            item.get("text").and_then(Value::as_str).map(str::to_string)
                        } else {
                            None
                        }
                    })
                })
                .unwrap_or_default();
            Ok(json!({"uid": session, "text": last_text}))
        }
        "brief" => {
            let session = uid();
            let opened = ctx
                .hub
                .open(session, true)
                .await
                .map_err(ApiError::from)?;
            let title = opened
                .pointer("/session/title")
                .and_then(Value::as_str)
                .unwrap_or(session);
            let mut body = format!("# Brief: {title}\n");
            if let Some(items) = opened.get("items").and_then(Value::as_array) {
                for item in items.iter().rev().take(6).rev() {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        let role = item.get("k").and_then(Value::as_str).unwrap_or("note");
                        body.push_str(&format!("\n**{role}:** {t}\n"));
                    }
                }
            }
            if boolean(&params, "crosses") {
                body = relay::strip_record(&body);
            }
            Ok(json!({"uid": session, "text": body}))
        }
        "exportMd" => {
            let session = uid();
            let opened = ctx
                .hub
                .open(session, true)
                .await
                .map_err(ApiError::from)?;
            let title = opened
                .pointer("/session/title")
                .and_then(Value::as_str)
                .unwrap_or(session);
            let safe: String = title
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                        c
                    } else {
                        '-'
                    }
                })
                .take(80)
                .collect();
            let downloads = ctx.home.join("Downloads");
            std::fs::create_dir_all(&downloads)
                .map_err(|e| ApiError::Internal(format!("mkdir Downloads: {e}")))?;
            let path = downloads.join(format!("{}.md", safe.trim_matches('-')));
            let mut md = format!("# {title}\n");
            if let Some(items) = opened.get("items").and_then(Value::as_array) {
                for item in items {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        let role = item.get("k").and_then(Value::as_str).unwrap_or("note");
                        md.push_str(&format!("\n## {role}\n\n{t}\n"));
                    }
                }
            }
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&path)
                .map_err(|e| ApiError::Internal(format!("export open: {e}")))?;
            f.write_all(md.as_bytes())
                .map_err(|e| ApiError::Internal(format!("export write: {e}")))?;
            Ok(json!({"path": path}))
        }
        "quotabar" => Ok(json!({
            "available": false,
            "runtime": "rust",
            "note": "Use `baton-core-rs bar --json` for Waybar/i3bar",
        })),
        "quit" => {
            let stay = boolean(&params, "stay");
            if !stay {
                let _ = ctx.hub.shutdown().await;
            }
            Ok(json!({"ok": true, "stay": stay}))
        }
        _ => Err(ApiError::unsupported(method)),
    }
}

fn safe_home_path(home: &Path, raw: &str) -> Result<PathBuf, ApiError> {
    let expanded = baton_env::expand(raw);
    let canon_home = std::fs::canonicalize(home)
        .map_err(|e| ApiError::Internal(format!("Cannot resolve home dir: {e}")))?;
    let canon_target = std::fs::canonicalize(&expanded)
        .map_err(|_| ApiError::Invalid("Path does not exist".into()))?;
    if !canon_target.starts_with(&canon_home) {
        return Err(ApiError::Invalid("Path must be inside the home directory".into()));
    }
    Ok(canon_target)
}

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn optional_string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn boolean(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn string_array(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn positive_u16(value: &Value, key: &str, fallback: u16) -> u16 {
    value
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok())
        .filter(|n| *n > 0)
        .unwrap_or(fallback)
}

fn internal(error: impl fmt::Display) -> ApiError {
    ApiError::Internal(error.to_string())
}

fn merge_json(target: &mut Value, patch: &Value) {
    let (Some(target), Some(patch)) = (target.as_object_mut(), patch.as_object()) else {
        return;
    };
    for (key, value) in patch {
        if let Some(existing) = target.get_mut(key) {
            if existing.is_object() && value.is_object() {
                merge_json(existing, value);
                continue;
            }
        }
        target.insert(key.clone(), value.clone());
    }
}

fn project_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_owned()
}

fn unix_day() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
        / 86_400
}

// Howard Hinnant's civil-from-days algorithm, with days relative to 1970-01-01.
fn day_string(days_since_epoch: i64) -> String {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct Fixture {
        dir: PathBuf,
        accounts_path: PathBuf,
        prefs_path: PathBuf,
        hub: hub::Hub,
        db: Connection,
        accounts: Vec<config::Account>,
        prefs: config::Prefs,
        quota: quota::QuotaStore,
        pty: pty::PtyManager,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "baton-api-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).unwrap();
            let conn = Connection::open_in_memory().unwrap();
            db::init(&conn).unwrap();
            relay::init_tables(&conn).unwrap();
            conn.execute(
                "INSERT INTO sessions(uid,account,id,cwd,title,created,updated,turns,tools,tokIn,tokOut) VALUES(?1,?2,?3,?4,?5,1,1,0,0,0,0)",
                params!["pi:test", "pi", "test", dir.to_string_lossy(), "API fixture"],
            ).unwrap();
            let accounts = config::default_accounts();
            let prefs = config::Prefs::default();
            let hub = hub::Hub::from_connection(conn, accounts.clone(), prefs.clone()).unwrap();
            let db = Connection::open_in_memory().unwrap();
            db::init(&db).unwrap();
            relay::init_tables(&db).unwrap();
            let quota_db = Connection::open_in_memory().unwrap();
            let quota =
                quota::QuotaStore::with_home(quota_db, accounts.clone(), prefs.clone(), &dir);
            let accounts_path = dir.join("accounts.json");
            let prefs_path = dir.join("prefs.json");
            Self {
                dir,
                accounts_path,
                prefs_path,
                hub,
                db,
                accounts,
                prefs,
                quota,
                pty: pty::PtyManager::new(),
            }
        }

        fn context(&mut self, run: &'static str, version: &'static str) -> ApiContext<'_> {
            ApiContext {
                hub: &self.hub,
                db: &self.db,
                accounts: &mut self.accounts,
                prefs: &mut self.prefs,
                accounts_path: &self.accounts_path,
                prefs_path: &self.prefs_path,
                quota: &mut self.quota,
                pty: &self.pty,
                home: &self.dir,
                run_id: run,
                version,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn client() -> ApiClient {
        ApiClient::new("test-client", |_| {})
    }

    async fn call(f: &mut Fixture, method: &str, params: Value) -> Result<Value, ApiError> {
        let mut ctx = f.context("run-test", "test-version");
        dispatch(&mut ctx, method, params, &mut client()).await
    }

    #[test]
    fn inventory_matches_the_complete_typescript_rpc_table() {
        let expected = [
            "boot",
            "hello",
            "open",
            "close",
            "earlier",
            "subagent",
            "context",
            "start",
            "send",
            "unqueue",
            "interrupt",
            "answer",
            "configure",
            "release",
            "branch",
            "takeover",
            "tty",
            "terminal",
            "pin",
            "archive",
            "rename",
            "annotate",
            "read",
            "unread",
            "presence",
            "result",
            "brief",
            "handoff",
            "crosscheck",
            "sendBack",
            "ensemble",
            "synthesize",
            "winner",
            "dropEnsemble",
            "exportMd",
            "trigger",
            "cancelTrigger",
            "fireTrigger",
            "rank",
            "verdict",
            "refreshQuota",
            "quotaHistory",
            "caps",
            "search",
            "insights",
            "changes",
            "files",
            "systems",
            "machines",
            "machineJob",
            "machineLog",
            "machineWatch",
            "machineCancel",
            "machineFiles",
            "machinePreview",
            "machineFetch",
            "machineScreen",
            "machineLogin",
            "machineAdd",
            "machineRemove",
            "connectionAdd",
            "connectionLogin",
            "connectionCancel",
            "connectionSet",
            "connectionRemove",
            "connectionInfo",
            "ungrant",
            "projectAdd",
            "projectRemove",
            "check",
            "prefs",
            "account",
            "reveal",
            "openPath",
            "quotabar",
            "folder",
            "term",
            "termIn",
            "termSize",
            "termEnd",
            "ui",
            "status",
            "quit",
        ];
        assert_eq!(API_METHODS, expected);
        assert!(IMPLEMENTED_METHODS
            .iter()
            .all(|m| API_METHODS.contains(m) && !UNSUPPORTED_METHODS.contains(m)));
        assert!(UNSUPPORTED_METHODS.iter().all(|m| API_METHODS.contains(m)));
        let mut partition = IMPLEMENTED_METHODS.to_vec();
        partition.extend_from_slice(UNSUPPORTED_METHODS);
        partition.sort_unstable();
        let mut inventory = API_METHODS.to_vec();
        inventory.sort_unstable();
        assert_eq!(partition, inventory);
    }

    #[tokio::test]
    async fn unsupported_and_unknown_methods_are_clear_and_distinct() {
        let mut f = Fixture::new();
        assert_eq!(
            call(&mut f, "start", json!({})).await.unwrap_err(),
            ApiError::Unsupported {
                method: "start".into()
            }
        );
        assert!(matches!(
            call(&mut f, "noSuchMethod", json!({})).await,
            Err(ApiError::UnknownMethod { .. })
        ));
        for method in UNSUPPORTED_METHODS {
            assert!(
                matches!(
                    call(&mut f, method, json!({})).await,
                    Err(ApiError::Unsupported { .. })
                ),
                "{method}"
            );
        }
    }

    #[tokio::test]
    async fn hub_session_and_client_methods_route() {
        let mut f = Fixture::new();
        let boot = call(&mut f, "boot", json!({})).await.unwrap();
        assert_eq!(boot["sessions"][0]["uid"], "pi:test");
        call(&mut f, "pin", json!({"uid":"pi:test", "v":true}))
            .await
            .unwrap();
        assert_eq!(f.hub.view("pi:test").unwrap()["pinned"], true);
        call(
            &mut f,
            "rename",
            json!({"uid":"pi:test", "title":"Renamed"}),
        )
        .await
        .unwrap();
        assert_eq!(f.hub.view("pi:test").unwrap()["title"], "Renamed");
        call(&mut f, "annotate", json!({"uid":"pi:test", "note":"note"}))
            .await
            .unwrap();
        call(&mut f, "ungrant", json!({"uid":"pi:test"}))
            .await
            .unwrap();
        call(&mut f, "archive", json!({"uid":"pi:test", "v":true}))
            .await
            .unwrap();
        assert_eq!(f.hub.view("pi:test").unwrap()["archived"], true);
        call(&mut f, "unread", json!({"uid":"pi:test"}))
            .await
            .unwrap();
        let mut c = client();
        let mut ctx = f.context("run-test", "test-version");
        let opened = dispatch(&mut ctx, "open", json!({"uid":"pi:test"}), &mut c)
            .await
            .unwrap();
        assert_eq!(opened["session"]["uid"], "pi:test");
        assert_eq!(
            dispatch(
                &mut ctx,
                "earlier",
                json!({"uid":"pi:test", "before":"absent"}),
                &mut c
            )
            .await
            .unwrap()["items"],
            json!([])
        );
        assert_eq!(
            dispatch(&mut ctx, "context", json!({"uid":"pi:test"}), &mut c)
                .await
                .unwrap(),
            Value::Null
        );
        dispatch(
            &mut ctx,
            "configure",
            json!({"uid":"pi:test", "set":{"model":"test"}}),
            &mut c,
        )
        .await
        .unwrap();
        assert_eq!(ctx.hub.conf("pi:test")["model"], "test");
        assert_eq!(
            dispatch(
                &mut ctx,
                "unqueue",
                json!({"uid":"pi:test", "id":"missing"}),
                &mut c
            )
            .await
            .unwrap(),
            Value::Null
        );
        dispatch(&mut ctx, "interrupt", json!({"uid":"pi:test"}), &mut c)
            .await
            .unwrap();
        dispatch(&mut ctx, "release", json!({"uid":"pi:test"}), &mut c)
            .await
            .unwrap();
        dispatch(
            &mut ctx,
            "presence",
            json!({"uid":"pi:test", "focused":true}),
            &mut c,
        )
        .await
        .unwrap();
        dispatch(&mut ctx, "close", json!({"uid":"pi:test"}), &mut c)
            .await
            .unwrap();
        assert!(c.subscriptions.is_empty());
    }

    #[tokio::test]
    async fn config_policy_database_and_relay_methods_route() {
        let mut f = Fixture::new();
        let mut c = client();
        let mut ctx = f.context("run-test", "test-version");
        let hello = dispatch(&mut ctx, "hello", json!({"kind":"shell"}), &mut c)
            .await
            .unwrap();
        assert_eq!(hello["run"], "run-test");
        assert_eq!(c.kind, ClientKind::Shell);
        let ui = dispatch(&mut ctx, "ui", json!({"density":"compact"}), &mut c)
            .await
            .unwrap();
        assert_eq!(ui["density"], "compact");
        dispatch(&mut ctx, "prefs", json!({"privacy":true}), &mut c)
            .await
            .unwrap();
        assert!(ctx.prefs.privacy);
        let account_id = ctx.accounts[0].id.clone();
        dispatch(
            &mut ctx,
            "account",
            json!({"id":account_id, "set":{"label":"Updated"}}),
            &mut c,
        )
        .await
        .unwrap();
        assert_eq!(ctx.accounts[0].label, "Updated");
        let verdict = dispatch(
            &mut ctx,
            "verdict",
            json!({"account":"unknown", "cwd":"~"}),
            &mut c,
        )
        .await
        .unwrap();
        assert_eq!(verdict["refuse"], "Unknown account");
        assert_eq!(
            dispatch(
                &mut ctx,
                "winner",
                json!({"id":"missing", "uid":"pi:test"}),
                &mut c
            )
            .await
            .unwrap(),
            Value::Null
        );
        assert_eq!(
            dispatch(&mut ctx, "dropEnsemble", json!({"id":"missing"}), &mut c)
                .await
                .unwrap(),
            false
        );
        let trigger = dispatch(
            &mut ctx,
            "trigger",
            json!({
                "when":{"type":"time", "at": (relay::now_ms() + 3_600_000) as f64},
                "do":{"type":"send", "uid":"pi:test", "text":"later"}, "label":"test"
            }),
            &mut c,
        )
        .await
        .unwrap();
        assert_eq!(trigger["state"], "armed");
        let cancelled = dispatch(
            &mut ctx,
            "cancelTrigger",
            json!({"id":trigger["id"]}),
            &mut c,
        )
        .await
        .unwrap();
        assert_eq!(cancelled, true);
    }

    #[tokio::test]
    async fn quota_insights_git_and_system_read_domains_route() {
        let mut f = Fixture::new();
        f.db.execute(
            "INSERT INTO usage(src,uid,day,model,tin,tout,tcr,tcw,cost,msgs) VALUES('test','pi:test','2026-01-01','model',10,5,0,0,0.01,1)",
            [],
        ).unwrap();
        let cwd = f.dir.to_string_lossy().into_owned();
        let mut c = client();
        let mut ctx = f.context("run-test", "test-version");
        let report = dispatch(&mut ctx, "insights", json!({"from":"2026-01-01"}), &mut c)
            .await
            .unwrap();
        assert_eq!(report["total"]["tokens"], 15);
        let search = dispatch(&mut ctx, "search", json!({"q":"missing"}), &mut c)
            .await
            .unwrap();
        assert!(search.as_array().unwrap().is_empty());
        let changes = dispatch(&mut ctx, "changes", json!({"cwd":cwd}), &mut c)
            .await
            .unwrap();
        assert!(changes["repo"].is_null());
        let rank = dispatch(&mut ctx, "rank", json!({"cwd":cwd}), &mut c)
            .await
            .unwrap();
        assert!(rank.is_array());
        let history = dispatch(
            &mut ctx,
            "quotaHistory",
            json!({"account":"pi", "hours":24}),
            &mut c,
        )
        .await
        .unwrap();
        assert!(history.is_array());
        let quota = dispatch(&mut ctx, "refreshQuota", json!({}), &mut c)
            .await
            .unwrap();
        assert!(quota.is_array());
        let folder = dispatch(&mut ctx, "folder", json!({"path":cwd}), &mut c)
            .await
            .unwrap();
        assert_eq!(folder["ok"], true);
        assert!(matches!(
            dispatch(&mut ctx, "check", json!({"id":"unknown"}), &mut c).await,
            Err(ApiError::Internal(_))
        ));
        let status = dispatch(&mut ctx, "status", json!({}), &mut c)
            .await
            .unwrap();
        assert_eq!(status["armed"], 0);
        let systems = dispatch(&mut ctx, "systems", json!({"force":false}), &mut c)
            .await
            .unwrap();
        assert!(systems.is_array());
    }

    #[tokio::test]
    async fn pty_state_is_scoped_to_its_client() {
        let mut f = Fixture::new();
        let mut c = client();
        let mut ctx = f.context("run-test", "test-version");
        assert_eq!(
            dispatch(&mut ctx, "termIn", json!({"id":"other", "d":"x"}), &mut c)
                .await
                .unwrap(),
            false
        );
        assert_eq!(
            dispatch(
                &mut ctx,
                "termSize",
                json!({"id":"other", "c":90,"r":30}),
                &mut c
            )
            .await
            .unwrap(),
            false
        );
        dispatch(&mut ctx, "termEnd", json!({"id":"other"}), &mut c)
            .await
            .unwrap();
    }

    #[test]
    fn calendar_day_conversion_handles_epoch_and_leap_day() {
        assert_eq!(day_string(0), "1970-01-01");
        assert_eq!(day_string(19_782), "2024-02-29");
        assert_eq!(project_name("/tmp/project"), "project");
    }
}
