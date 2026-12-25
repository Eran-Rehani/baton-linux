//! RPC method table corresponding to `core/api.ts`.
//!
//! Keep the inventory complete when the TypeScript API grows. Methods without a
//! Rust implementation are intentionally closed and return `ApiError::Unsupported`.

use crate::{
    baton_env, config, connections, db, devices, drivers, git, hub, insights, policy, pty, quota,
    relay, ssh, systems, tailnet, transcript,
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
    "phones",
    "phonesOn",
    "pairStart",
    "pairCancel",
    "phoneSet",
    "phoneRemove",
    "phoneTest",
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
    "phones",
    "phonesOn",
    "pairStart",
    "pairCancel",
    "phoneSet",
    "phoneRemove",
    "phoneTest",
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
    "quit",
];

pub const UNSUPPORTED_METHODS: &[&str] = &[];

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
        "machineJob" => {
            let m = find_machine(ctx.db, id())?;
            let place = require_cluster(&m)?;
            let job = valid_job_id(string(&params, "job"))?;
            let out = ssh_script(&place, &format!("scontrol show job -o '{job}'\n"))?;
            Ok(json!({"id": job, "raw": out.trim()}))
        }
        "machineLog" => {
            let m = find_machine(ctx.db, id())?;
            let place = require_cluster(&m)?;
            let job = valid_job_id(string(&params, "job"))?;
            let detail = ssh_script(&place, &format!("scontrol show job -o '{job}'\n"))?;
            let log_path = detail
                .split_whitespace()
                .find_map(|tok| tok.strip_prefix("StdOut="))
                .filter(|s| !s.is_empty() && *s != "(null)")
                .ok_or_else(|| ApiError::Invalid("No output yet".into()))?;
            if ssh::is_closed(&place, &[log_path]) {
                return Err(ApiError::Invalid(
                    "Closed until these results are scored".into(),
                ));
            }
            let esc = sh_single_quote(log_path);
            let out = ssh_script(
                &place,
                &format!(
                    "test -f {esc} || {{ echo '@missing'; exit 0; }}\nsz=$(wc -c < {esc})\necho \"@size:$sz\"\ntail -c 262144 {esc}\n"
                ),
            )?;
            if out.starts_with("@missing") {
                return Err(ApiError::Invalid("No output yet".into()));
            }
            let (size, body) = parse_size_header(&out);
            Ok(json!({"text": strip_ansi_progress(body), "size": size}))
        }
        "machineWatch" => {
            let m = find_machine(ctx.db, id())?;
            let mid = machine_id(&m);
            let job: String = string(&params, "job").chars().take(80).collect();
            if job.is_empty() {
                return Err(ApiError::Invalid("Missing job id".into()));
            }
            let on = boolean(&params, "on");
            let mut watches: Vec<Value> = db::kv_get(ctx.db, "watches")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            watches.retain(|w| {
                !(w.get("machine").and_then(Value::as_str) == Some(&mid)
                    && w.get("id").and_then(Value::as_str) == Some(job.as_str()))
            });
            if on {
                if watches.len() >= 60 {
                    return Err(ApiError::Invalid("Too many jobs are watched already".into()));
                }
                watches.push(json!({
                    "machine": mid,
                    "id": job,
                    "name": optional_string(&params, "name").unwrap_or(&job),
                    "at": relay::now_ms(),
                }));
            }
            db::kv_set(ctx.db, "watches", &json!(watches))?;
            Ok(json!(watches))
        }
        "machineCancel" => {
            let m = find_machine(ctx.db, id())?;
            let place = require_cluster(&m)?;
            let job = valid_job_id(string(&params, "job"))?;
            let out = ssh_script(
                &place,
                &format!("scancel '{job}' && echo '@cancelled'\n"),
            )?;
            if out.contains("@closed") {
                return Err(ApiError::Invalid(
                    "This job belongs to a closed study. Use its own tools.".into(),
                ));
            }
            if !out.contains("@cancelled") {
                return Err(ApiError::Internal("The cluster did not cancel it".into()));
            }
            Ok(json!({"ok": true, "job": job}))
        }
        "machineFiles" => {
            let m = find_machine(ctx.db, id())?;
            let place = machine_place(&m)?;
            let path = optional_string(&params, "path")
                .filter(|s| !s.is_empty())
                .unwrap_or("~");
            let path: String = path.chars().take(2000).collect();
            if ssh::is_closed(&place, &[&path]) {
                return Err(ApiError::Invalid(
                    "Closed until these results are scored".into(),
                ));
            }
            let esc = sh_single_quote(&path);
            let out = ssh_script(
                &place,
                &format!(
                    "target={esc}\ntest -d \"$target\" || {{ echo '@missing'; exit 0; }}\nls -la -- \"$target\"\n"
                ),
            )?;
            if out.starts_with("@missing") {
                return Err(ApiError::Invalid("This folder cannot be opened".into()));
            }
            Ok(json!({"path": path, "listing": out}))
        }
        "machinePreview" => {
            let m = find_machine(ctx.db, id())?;
            let place = machine_place(&m)?;
            let path: String = string(&params, "path").chars().take(2000).collect();
            if path.is_empty() {
                return Err(ApiError::Invalid("Missing file path".into()));
            }
            if ssh::is_closed(&place, &[&path]) {
                return Err(ApiError::Invalid(
                    "Closed until these results are scored".into(),
                ));
            }
            let esc = sh_single_quote(&path);
            let out = ssh_script(
                &place,
                &format!(
                    "f={esc}\ntest -f \"$f\" || {{ echo '@missing'; exit 0; }}\nsz=$(wc -c < \"$f\")\necho \"@size:$sz\"\nhead -c 262144 \"$f\"\n"
                ),
            )?;
            if out.starts_with("@missing") {
                return Err(ApiError::Invalid("This file cannot be read".into()));
            }
            let (size, body) = parse_size_header(&out);
            if body.as_bytes().iter().take(8000).any(|&b| b == 0) {
                return Ok(json!({"size": size}));
            }
            let cut = size > body.len() as u64;
            Ok(json!({
                "size": size,
                "text": strip_ansi_progress(body),
                "cut": cut,
            }))
        }
        "machineFetch" => {
            let m = find_machine(ctx.db, id())?;
            let place = machine_place(&m)?;
            let path: String = string(&params, "path").chars().take(2000).collect();
            if path.is_empty() {
                return Err(ApiError::Invalid("Missing file path".into()));
            }
            if ssh::is_closed(&place, &[&path]) {
                return Err(ApiError::Invalid(
                    "Closed until these results are scored".into(),
                ));
            }
            let esc = sh_single_quote(&path);
            let check = ssh_script(
                &place,
                &format!(
                    "f={esc}\ntest -f \"$f\" || {{ echo '@missing'; exit 0; }}\nwc -c < \"$f\"\n"
                ),
            )?;
            if check.starts_with("@missing") {
                return Err(ApiError::Invalid("This file cannot be read".into()));
            }
            let size: u64 = check.trim().parse().unwrap_or(0);
            if size > 4_000_000_000 {
                return Err(ApiError::Invalid(
                    "Larger than 4 GB: copy it with rsync".into(),
                ));
            }
            let downloads = ctx.home.join("Downloads");
            std::fs::create_dir_all(&downloads)
                .map_err(|e| ApiError::Internal(format!("mkdir Downloads: {e}")))?;
            let raw_name = Path::new(&path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .replace(['/', ':'], "_");
            let to = allocate_unique_download(&downloads, &raw_name)?;
            let part = PathBuf::from(format!("{}.part", to.display()));
            let uid_num = unsafe { libc::geteuid() };
            let remote_src = escape_scp_globs(&path);
            let args = ssh::scp_args(&place, uid_num, &remote_src, &part.to_string_lossy())
                .ok_or_else(|| ApiError::Invalid("Machine has no SSH alias".into()))?;
            let status = Command::new(&args[0])
                .args(&args[1..])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .output();
            match status {
                Ok(out) if out.status.success() && part.exists() => {
                    std::fs::rename(&part, &to)
                        .map_err(|e| ApiError::Internal(format!("rename download: {e}")))?;
                    Ok(json!(baton_env::tilde(&to.to_string_lossy())))
                }
                Ok(out) => {
                    let _ = std::fs::remove_file(&part);
                    let _ = std::fs::remove_file(&to);
                    let err = String::from_utf8_lossy(&out.stderr);
                    let last = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no answer");
                    Err(ApiError::Internal(format!("Copying failed: {last}")))
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&part);
                    let _ = std::fs::remove_file(&to);
                    Err(ApiError::Internal(format!("Copying failed: {e}")))
                }
            }
        }
        "machineScreen" => {
            let m = find_machine(ctx.db, id())?;
            let place = machine_place(&m)?;
            let screen = m
                .get("screen")
                .ok_or_else(|| ApiError::Invalid("No screen on this machine".into()))?;
            let alias = ssh::current_alias(&place)
                .ok_or_else(|| ApiError::Invalid("No screen on this machine".into()))?;
            let host = screen
                .get("host")
                .and_then(Value::as_str)
                .unwrap_or(&alias);
            if !valid_host(host) {
                return Err(ApiError::Invalid("Invalid host address".into()));
            }
            let kind = screen.get("kind").and_then(Value::as_str).unwrap_or("rdp");
            match kind {
                "moonlight" => {
                    let ml = baton_env::which("moonlight", None)
                        .ok_or_else(|| ApiError::Internal("Moonlight is not installed".into()))?;
                    let app = screen
                        .get("app")
                        .and_then(Value::as_str)
                        .unwrap_or("Desktop");
                    Command::new(ml)
                        .args(["stream", host, app])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(|e| ApiError::Internal(format!("Moonlight failed: {e}")))?;
                    Ok(Value::Null)
                }
                "vnc" => {
                    let target = if host.contains(':') && !host.starts_with('[') {
                        format!("[{host}]")
                    } else {
                        host.to_string()
                    };
                    Command::new("xdg-open")
                        .arg(format!("vnc://{target}"))
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(|e| ApiError::Internal(format!("VNC launch failed: {e}")))?;
                    Ok(Value::Null)
                }
                _ => {
                    let port: u16 = 13389;
                    let uid_num = unsafe { libc::geteuid() };
                    let mut opts = ssh::options(&place, uid_num);
                    opts.extend([
                        "-o".into(),
                        "ExitOnForwardFailure=yes".into(),
                        "-f".into(),
                        "-N".into(),
                        "-L".into(),
                        format!("127.0.0.1:{port}:127.0.0.1:3389"),
                        alias,
                    ]);
                    let out = Command::new("/usr/bin/ssh")
                        .args(&opts)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::piped())
                        .output()
                        .map_err(|e| ApiError::Internal(format!("SSH tunnel failed: {e}")))?;
                    if !out.status.success() {
                        let err = String::from_utf8_lossy(&out.stderr);
                        if err.to_lowercase().contains("address already in use")
                            || err.to_lowercase().contains("forwarding failed")
                        {
                            return Err(ApiError::Internal(format!(
                                "Local port {port} is already in use"
                            )));
                        }
                        return Err(ApiError::Internal(format!(
                            "{} is not reachable",
                            place.name
                        )));
                    }
                    let rdp = baton_env::which("xfreerdp3", None)
                        .or_else(|| baton_env::which("xfreerdp", None))
                        .ok_or_else(|| {
                            ApiError::Internal(
                                "xfreerdp3 or xfreerdp is needed to show this screen".into(),
                            )
                        })?;
                    Command::new(rdp)
                        .arg(format!("/v:127.0.0.1:{port}"))
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(|e| ApiError::Internal(format!("RDP launch failed: {e}")))?;
                    Ok(Value::Null)
                }
            }
        }
        "machineLogin" => {
            let m = find_machine(ctx.db, id())?;
            let login_cmd = m
                .get("login")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| ApiError::Invalid("This machine needs no login".into()))?;
            let name: String = m
                .get("name")
                .or_else(|| m.get("label"))
                .and_then(Value::as_str)
                .unwrap_or("machine")
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == ' ')
                .collect();
            let run_dir = ctx.home.join(".local/share/baton/run");
            std::fs::create_dir_all(&run_dir)
                .map_err(|e| ApiError::Internal(format!("mkdir run: {e}")))?;
            let script_path = run_dir.join(format!("login-{}-{}.sh", machine_id(&m), baton_env::rid(6)));
            let body = format!(
                "#!/bin/sh\necho \"Login to {name}\"\n{login_cmd} && echo \"Open. You can close this window.\"\n"
            );
            {
                use std::io::Write;
                use std::os::unix::fs::OpenOptionsExt;
                let mut f = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o700)
                    .open(&script_path)
                    .map_err(|e| ApiError::Internal(format!("write login script: {e}")))?;
                f.write_all(body.as_bytes())
                    .map_err(|e| ApiError::Internal(format!("write login script: {e}")))?;
            }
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
                .args(["-e", &script_path.to_string_lossy()])
                .current_dir(ctx.home)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| ApiError::Internal(format!("Failed to launch {term}: {e}")))?;
            Ok(json!({"terminal": term, "script": baton_env::tilde(&script_path.to_string_lossy())}))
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
        "start" => {
            let account = string(&params, "account").to_owned();
            if account.is_empty() {
                return Err(ApiError::Invalid("Missing account".into()));
            }
            let cwd = optional_string(&params, "cwd")
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| ctx.home.to_string_lossy().into_owned());
            let spec = hub::StartSpec {
                account,
                cwd,
                prompt: string(&params, "prompt").to_owned(),
                id: optional_string(&params, "id").map(str::to_owned),
                title: optional_string(&params, "title").map(str::to_owned),
                model: optional_string(&params, "model").map(str::to_owned),
                effort: optional_string(&params, "effort").map(str::to_owned),
                access: parse_access(&params, "access"),
                confirm: confirmations(),
                read_only: boolean(&params, "readOnly"),
            };
            let nu = spawn_and_start(ctx, spec, None, false).await?;
            Ok(json!(nu))
        }
        "branch" => {
            let src_uid = uid();
            let row = ctx
                .hub
                .row(src_uid)
                .ok_or_else(|| ApiError::Invalid("This session no longer exists".into()))?;
            let conf = ctx.hub.conf(src_uid);
            let view = ctx.hub.view(src_uid).unwrap_or(Value::Null);
            let account = optional_string(&params, "account")
                .or_else(|| row.data.get("account").and_then(Value::as_str))
                .ok_or_else(|| ApiError::Invalid("Missing account on source session".into()))?
                .to_owned();
            let cwd = optional_string(&params, "cwd")
                .or_else(|| row.data.get("cwd").and_then(Value::as_str))
                .ok_or_else(|| ApiError::Invalid("Missing cwd on source session".into()))?
                .to_owned();
            let native_id = row
                .data
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let base_title = view
                .get("title")
                .and_then(Value::as_str)
                .or_else(|| row.data.get("title").and_then(Value::as_str))
                .unwrap_or(src_uid);
            let model = optional_string(&params, "model")
                .or_else(|| conf.get("model").and_then(Value::as_str))
                .or_else(|| row.data.get("model").and_then(Value::as_str))
                .map(str::to_owned);
            let effort = optional_string(&params, "effort")
                .or_else(|| conf.get("effort").and_then(Value::as_str))
                .or_else(|| row.data.get("effort").and_then(Value::as_str))
                .map(str::to_owned);
            let access = parse_access(&params, "access")
                .or_else(|| parse_access(&conf, "access"))
                .or_else(|| {
                    row.data
                        .get("access")
                        .and_then(Value::as_str)
                        .and_then(|s| match s {
                            "plan" => Some(config::Access::Plan),
                            "ask" => Some(config::Access::Ask),
                            "edits" => Some(config::Access::Edits),
                            "auto" => Some(config::Access::Auto),
                            "full" => Some(config::Access::Full),
                            _ => None,
                        })
                });
            let read_only = params
                .get("readOnly")
                .and_then(Value::as_bool)
                .or_else(|| conf.get("readOnly").and_then(Value::as_bool))
                .unwrap_or(false);
            let title = format!("{base_title} (branch)");
            let mut confirm = confirmations();
            if let Some(over_confirm) = params.get("over").and_then(|v| v.get("confirm")) {
                if let Some(arr) = over_confirm.as_array() {
                    confirm.extend(arr.iter().filter_map(Value::as_str).map(str::to_owned));
                }
            }
            let spec = hub::StartSpec {
                account,
                cwd,
                prompt: string(&params, "prompt").to_owned(),
                id: None,
                title: Some(title),
                model,
                effort,
                access,
                confirm,
                read_only,
            };
            let nu = spawn_and_start(ctx, spec, native_id, true).await?;
            let _ = relay::insert_link(
                ctx.db,
                relay::LinkKind::Branch,
                src_uid,
                &nu,
                relay::now_ms(),
                None,
            );
            Ok(json!(nu))
        }
        "takeover" => {
            let target_uid = uid();
            let row = ctx
                .hub
                .row(target_uid)
                .ok_or_else(|| ApiError::Invalid("This session no longer exists".into()))?;
            let view = ctx.hub.view(target_uid);
            let pid_opt = row
                .data
                .get("pid")
                .and_then(Value::as_i64)
                .or_else(|| view.as_ref().and_then(|v| v.get("pid")).and_then(Value::as_i64))
                .filter(|&p| p > 0)
                .and_then(|p| libc::pid_t::try_from(p).ok());
            if let Some(pid) = pid_opt {
                let alive = unsafe { libc::kill(pid, 0) } == 0;
                if alive {
                    let _ = unsafe { libc::kill(pid, libc::SIGTERM) };
                    let mut still_alive = true;
                    for _ in 0..40 {
                        std::thread::sleep(Duration::from_millis(150));
                        if unsafe { libc::kill(pid, 0) } != 0 {
                            still_alive = false;
                            break;
                        }
                    }
                    if still_alive {
                        return Err(ApiError::Internal(
                            "The terminal session did not close. Exit it there, then try again."
                                .into(),
                        ));
                    }
                }
            }
            Ok(json!({"uid": target_uid, "ok": true}))
        }
        "handoff" => {
            let src_uid = uid();
            let row = ctx
                .hub
                .row(src_uid)
                .ok_or_else(|| ApiError::Invalid("This session no longer exists".into()))?;
            let view = ctx.hub.view(src_uid).unwrap_or(Value::Null);
            let from_id = row
                .data
                .get("account")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let to_id = string(&params, "account");
            let from_acc = ctx
                .accounts
                .iter()
                .find(|a| a.id == from_id)
                .cloned()
                .ok_or_else(|| ApiError::Invalid("Unknown source account".into()))?;
            let to_acc = ctx
                .accounts
                .iter()
                .find(|a| a.id == to_id)
                .cloned()
                .ok_or_else(|| ApiError::Invalid("Unknown account".into()))?;
            let cwd = row
                .data
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let title = view
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or(src_uid)
                .to_owned();
            let mode = optional_string(&params, "mode").unwrap_or("brief");
            match mode {
                "move" => {
                    if let Some(reason) = policy::can_move(&from_acc, &to_acc) {
                        return Err(ApiError::Invalid(reason));
                    }
                    if policy::folder_verdict(&to_acc, ctx.prefs, Path::new(&cwd))
                        == policy::FolderVerdict::Deny
                    {
                        return Err(ApiError::Invalid(format!(
                            "{} may not be used in this folder.",
                            to_acc.label
                        )));
                    }
                    let status = view
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if status == "working" || status == "waiting" {
                        return Err(ApiError::Invalid(
                            "Wait for the current turn to finish, or stop it first.".into(),
                        ));
                    }
                    let src_path = row
                        .data
                        .get("path")
                        .and_then(Value::as_str)
                        .map(PathBuf::from)
                        .filter(|p| p.exists())
                        .ok_or_else(|| {
                            ApiError::Invalid("The stored conversation was not found.".into())
                        })?;
                    let native_id = row
                        .data
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let file_name = src_path
                        .file_name()
                        .ok_or_else(|| ApiError::Invalid("Invalid source path".into()))?;
                    let project_dir = src_path
                        .parent()
                        .and_then(Path::file_name)
                        .unwrap_or(std::ffi::OsStr::new("default"));
                    let dst_root = baton_env::expand(&to_acc
                        .config_dir
                        .clone()
                        .unwrap_or_else(|| "~/.claude".into()));
                    let dst = dst_root.join("projects").join(project_dir).join(file_name);
                    if dst.exists() {
                        return Err(ApiError::Invalid(format!(
                            "{} already has a copy of this conversation.",
                            to_acc.label
                        )));
                    }
                    if let Some(parent) = dst.parent() {
                        std::fs::create_dir_all(parent)
                            .map_err(|e| ApiError::Internal(format!("mkdir projects: {e}")))?;
                    }
                    std::fs::copy(&src_path, &dst)
                        .map_err(|e| ApiError::Internal(format!("copy session: {e}")))?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = std::fs::set_permissions(
                            &dst,
                            std::fs::Permissions::from_mode(0o600),
                        );
                    }
                    let side_src = src_path.with_extension("");
                    if side_src.is_dir() {
                        let side_dst = dst.with_extension("");
                        copy_dir_recursive(&side_src, &side_dst)?;
                    }
                    let _ = ctx.hub.release(src_uid).await;
                    let nu = format!("{}:{native_id}", to_acc.id);
                    let _ = relay::insert_link(
                        ctx.db,
                        relay::LinkKind::Move,
                        src_uid,
                        &nu,
                        relay::now_ms(),
                        None,
                    );
                    Ok(json!(nu))
                }
                "brief" => {
                    if let Some(reason) = policy::can_brief(&to_acc, ctx.prefs, Path::new(&cwd)) {
                        return Err(ApiError::Invalid(reason));
                    }
                    let mut brief_text = if let Some(t) = optional_string(&params, "text") {
                        t.to_owned()
                    } else {
                        session_brief(ctx, src_uid, Some(&to_acc))
                            .await?
                            .0
                    };
                    if policy::crosses(&from_acc, &to_acc) {
                        brief_text = relay::strip_record(&brief_text);
                    }
                    if !cwd.is_empty() && !Path::new(&cwd).exists() {
                        return Err(ApiError::Invalid(
                            "The folder of this session no longer exists".into(),
                        ));
                    }
                    let instruction = optional_string(&params, "instruction")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(
                            "Continue from here. First check the current state yourself, then carry on with the open work.",
                        );
                    let spec = hub::StartSpec {
                        account: to_acc.id.clone(),
                        cwd,
                        prompt: format!("{brief_text}\n\n## Your task\n{instruction}"),
                        id: None,
                        title: Some(title),
                        model: optional_string(&params, "model").map(str::to_owned),
                        effort: optional_string(&params, "effort").map(str::to_owned),
                        access: parse_access(&params, "access"),
                        confirm: confirmations(),
                        read_only: false,
                    };
                    let nu = spawn_and_start(ctx, spec, None, false).await?;
                    let _ = relay::insert_link(
                        ctx.db,
                        relay::LinkKind::Handoff,
                        src_uid,
                        &nu,
                        relay::now_ms(),
                        None,
                    );
                    Ok(json!(nu))
                }
                other => Err(ApiError::Invalid(format!("Unknown handoff mode '{other}'"))),
            }
        }
        "crosscheck" => {
            let nu = do_crosscheck(ctx, uid(), &params).await?;
            Ok(json!(nu))
        }
        "sendBack" => {
            let checker_uid = uid();
            let link = relay::list_links(ctx.db)?
                .into_iter()
                .find(|l| l.kind == relay::LinkKind::Check && l.to == checker_uid)
                .ok_or_else(|| ApiError::Invalid("This session is not a cross-check".into()))?;
            let opened = ctx
                .hub
                .open(checker_uid, true)
                .await
                .map_err(ApiError::from)?;
            let items = extract_transcript_items(&opened);
            let view = ctx.hub.view(checker_uid).unwrap_or(Value::Null);
            let acc_id = view
                .get("account")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let reviewer_label = ctx
                .accounts
                .iter()
                .find(|a| a.id == acc_id)
                .map(|a| a.label.as_str())
                .unwrap_or(acc_id);
            let reviewer_model = view
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("");
            let text = relay::build_send_back_prompt(reviewer_label, reviewer_model, &items);
            ctx.hub
                .send(
                    &link.from,
                    hub::SendSpec {
                        text,
                        images: Vec::new(),
                        mode: hub::SendMode::Steer,
                        confirm: confirmations(),
                    },
                )
                .await?;
            Ok(json!(link.from))
        }
        "ensemble" => {
            let prompt = string(&params, "prompt").to_owned();
            let cwd = optional_string(&params, "cwd")
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| ctx.home.to_string_lossy().into_owned());
            let isolate = boolean(&params, "isolate");
            let members_in = array(&params, "members");
            if members_in.is_empty() {
                return Err(ApiError::Invalid("Ensemble needs at least one member".into()));
            }
            let title: String = prompt
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(80)
                .collect();
            let mut ens = relay::Ensemble {
                id: baton_env::rid(12),
                title: title.clone(),
                prompt: prompt.clone(),
                project: project_of_cwd(&cwd),
                members: Vec::new(),
                at: relay::now_ms(),
                synthesis: None,
                winner: None,
                isolated: Some(isolate),
            };
            let mut errors: Vec<String> = Vec::new();
            let base_confirm = confirmations();
            for m in members_in {
                let acc_id = string(m, "account");
                let Some(acc) = ctx.accounts.iter().find(|a| a.id == acc_id).cloned() else {
                    errors.push(format!("{acc_id}: Unknown account"));
                    continue;
                };
                let access = if isolate {
                    parse_access(m, "access").unwrap_or(config::Access::Ask)
                } else {
                    reads_access_enum(&acc)
                };
                let mut confirm = base_confirm.clone();
                if let Some(mc) = m.get("confirm").and_then(Value::as_array) {
                    confirm.extend(mc.iter().filter_map(Value::as_str).map(str::to_owned));
                }
                let base_cwd = optional_string(m, "cwd")
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| cwd.clone());
                let member_cwd = if isolate {
                    match create_worktree(ctx.home, &base_cwd, &title) {
                        Ok(wt) => wt,
                        Err(e) => {
                            errors.push(format!("{}: {e}", acc.label));
                            continue;
                        }
                    }
                } else {
                    base_cwd
                };
                let spec = hub::StartSpec {
                    account: acc.id.clone(),
                    cwd: member_cwd,
                    prompt: prompt.clone(),
                    id: None,
                    title: Some(title.clone()),
                    model: optional_string(m, "model").map(str::to_owned),
                    effort: optional_string(m, "effort").map(str::to_owned),
                    access: Some(access),
                    confirm,
                    read_only: !isolate,
                };
                match spawn_and_start(ctx, spec, None, false).await {
                    Ok(nu) => ens.members.push(nu),
                    Err(e) => errors.push(format!("{}: {e}", acc.label)),
                }
            }
            if ens.members.is_empty() {
                return Err(ApiError::Invalid(errors.join("\n")));
            }
            relay::save_ensemble(ctx.db, &ens)?;
            Ok(json!({"id": ens.id, "errors": errors}))
        }
        "synthesize" => {
            let ens_id = id();
            let mut ens = relay::list_ensembles(ctx.db)?
                .into_iter()
                .find(|e| e.id == ens_id)
                .ok_or_else(|| ApiError::Invalid("Ensemble not found".into()))?;
            let to_id = string(&params, "account");
            let to_acc = ctx
                .accounts
                .iter()
                .find(|a| a.id == to_id)
                .cloned()
                .ok_or_else(|| ApiError::Invalid("Unknown account".into()))?;
            let mut parts = Vec::new();
            let mut first_cwd = ens.project.clone();
            let mut idx = 0usize;
            for member_uid in &ens.members {
                let Some(view) = ctx.hub.view(member_uid) else {
                    continue;
                };
                let mcwd = view.get("cwd").and_then(Value::as_str).unwrap_or("");
                if idx == 0 && !mcwd.is_empty() {
                    first_cwd = mcwd.to_owned();
                }
                if !mcwd.is_empty() {
                    if let Some(reason) = policy::can_brief(&to_acc, ctx.prefs, Path::new(mcwd)) {
                        return Err(ApiError::Invalid(reason));
                    }
                }
                let opened = ctx
                    .hub
                    .open(member_uid, true)
                    .await
                    .map_err(ApiError::from)?;
                let items = extract_transcript_items(&opened);
                let ans = relay::last_answer(&items);
                let clipped: String = if ans.is_empty() {
                    "(no answer)".to_string()
                } else {
                    ans.chars().take(14_000).collect()
                };
                let label = (b'A' + (idx % 26) as u8) as char;
                idx += 1;
                let extra = if ens.isolated == Some(true) && !mcwd.is_empty() {
                    format!("\n(Its working copy: {mcwd})")
                } else {
                    String::new()
                };
                parts.push(format!("### Answer {label}\n{clipped}{extra}"));
            }
            let instruction = optional_string(&params, "instruction")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| format!("\n\n{s}"))
                .unwrap_or_default();
            let prompt = format!(
                "Several agents answered the same request independently. Compare the answers, check the points where they disagree against the files or by reasoning, and produce the best single answer.\n\n## Request\n{}\n\n{}\n\n## Your output\nThe final answer first. Then, briefly: where the answers disagreed and how you settled it, and anything that remains uncertain.{instruction}",
                ens.prompt,
                parts.join("\n\n")
            );
            let cwd = if ens.isolated == Some(true) {
                ens.project.clone()
            } else {
                first_cwd
            };
            let spec = hub::StartSpec {
                account: to_acc.id.clone(),
                cwd,
                prompt,
                id: None,
                title: Some(format!("Synthesis: {}", ens.title)),
                model: optional_string(&params, "model").map(str::to_owned),
                effort: optional_string(&params, "effort").map(str::to_owned),
                access: Some(config::Access::Ask),
                confirm: confirmations(),
                read_only: true,
            };
            let nu = spawn_and_start(ctx, spec, None, false).await?;
            ens.synthesis = Some(nu.clone());
            relay::save_ensemble(ctx.db, &ens)?;
            for m in &ens.members {
                let _ = relay::insert_link(
                    ctx.db,
                    relay::LinkKind::Synthesis,
                    m,
                    &nu,
                    relay::now_ms(),
                    None,
                );
            }
            Ok(json!(nu))
        }
        "fireTrigger" => {
            let trig_id = id();
            let mut trig = relay::list_triggers(ctx.db)?
                .into_iter()
                .find(|t| t.id == trig_id)
                .ok_or_else(|| ApiError::Invalid("Trigger not found".into()))?;
            if trig.state == relay::TriggerState::Fired {
                return Ok(Value::Null);
            }
            relay::transition_fire(&mut trig, relay::now_ms());
            relay::save_trigger(ctx.db, &trig)?;
            let extra_confirm = confirmations();
            let outcome: Result<Value, ApiError> = match trig.act.clone() {
                relay::TriggerDo::Send { uid: target, text } => ctx
                    .hub
                    .send(
                        &target,
                        hub::SendSpec {
                            text,
                            images: Vec::new(),
                            mode: hub::SendMode::Queue,
                            confirm: extra_confirm,
                        },
                    )
                    .await
                    .map_err(Into::into),
                relay::TriggerDo::Start { spec } => {
                    let mut confirm = string_array(&spec, "confirm");
                    confirm.extend(extra_confirm);
                    let start_spec = hub::StartSpec {
                        account: string(&spec, "account").to_owned(),
                        cwd: optional_string(&spec, "cwd")
                            .filter(|s| !s.trim().is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| ctx.home.to_string_lossy().into_owned()),
                        prompt: string(&spec, "prompt").to_owned(),
                        id: optional_string(&spec, "id").map(str::to_owned),
                        title: optional_string(&spec, "title").map(str::to_owned),
                        model: optional_string(&spec, "model").map(str::to_owned),
                        effort: optional_string(&spec, "effort").map(str::to_owned),
                        access: parse_access(&spec, "access"),
                        confirm,
                        read_only: boolean(&spec, "readOnly"),
                    };
                    spawn_and_start(ctx, start_spec, None, false)
                        .await
                        .map(|nu| json!(nu))
                }
                relay::TriggerDo::Check {
                    uid: target,
                    mut spec,
                } => {
                    if !extra_confirm.is_empty() {
                        let mut confirm = string_array(&spec, "confirm");
                        confirm.extend(extra_confirm);
                        if let Some(obj) = spec.as_object_mut() {
                            obj.insert("confirm".into(), json!(confirm));
                        }
                    }
                    do_crosscheck(ctx, &target, &spec)
                        .await
                        .map(|nu| json!(nu))
                }
            };
            match outcome {
                Ok(val) => Ok(val),
                Err(e) => {
                    relay::transition_fail(&mut trig, &e.to_string());
                    let _ = relay::save_trigger(ctx.db, &trig);
                    Err(e)
                }
            }
        }
        "quit" => {
            let stay = boolean(&params, "stay");
            if !stay {
                let _ = ctx.hub.shutdown().await;
            }
            Ok(json!({"ok": true, "stay": stay}))
        }
        "phones" => phones_status(ctx),
        "phonesOn" => {
            let on = params.get("on").and_then(Value::as_bool).unwrap_or(false);
            let mut st = phones_status(ctx)?;
            if let Some(o) = st.as_object_mut() {
                o.insert("on".into(), json!(on));
            }
            Ok(st)
        }
        "pairStart" => {
            let scope = if optional_string(&params, "scope") == Some("view") {
                devices::Scope::View
            } else {
                devices::Scope::Act
            };
            let offer = devices::offer_code(scope);
            Ok(json!({ "code": offer.code, "until": offer.until }))
        }
        "pairCancel" => {
            devices::cancel_code();
            Ok(json!({ "ok": true }))
        }
        "phoneSet" => {
            let dev_id = id();
            let scope = if optional_string(&params, "scope") == Some("view") {
                "view"
            } else {
                "act"
            };
            if dev_id.is_empty() {
                return Err(ApiError::Invalid("Device id required".into()));
            }
            ctx.db
                .execute(
                    "UPDATE devices SET scope = ?1 WHERE id = ?2",
                    rusqlite::params![scope, dev_id],
                )
                .map_err(internal)?;
            Ok(json!({ "ok": true }))
        }
        "phoneRemove" => {
            let dev_id = id();
            if dev_id.is_empty() {
                return Err(ApiError::Invalid("Device id required".into()));
            }
            ctx.db
                .execute("DELETE FROM devices WHERE id = ?1", rusqlite::params![dev_id])
                .map_err(internal)?;
            Ok(json!({ "ok": true }))
        }
        "phoneTest" => {
            ctx.hub.emit(json!({
                "t": "notify",
                "kind": "info",
                "uid": "baton",
                "title": "Baton test notification",
                "body": "Phone alerts are working.",
                "seen": false,
            }));
            Ok(json!({ "ok": true }))
        }
        _ => Err(ApiError::unsupported(method)),
    }
}

fn phones_status(ctx: &ApiContext<'_>) -> Result<Value, ApiError> {
    let _ = devices::begin_devices(ctx.db);
    let ts = tailnet::tailnet();
    let gate_port = std::env::var("BATON_GATE_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p > 0);
    let on = gate_port.is_some();
    let port = gate_port.unwrap_or(47615);
    let host = std::env::var("BATON_GATE_HOST")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ts.name.clone());
    let target = format!("http://127.0.0.1:{port}");
    let serve = if ts.running && !host.is_empty() {
        tailnet::serving(&host, &target)
    } else {
        tailnet::Serving::Free
    };
    let ready = on && ts.running && ts.https && !host.is_empty();
    let why = if !ts.installed {
        "Install Tailscale to connect a phone.".to_string()
    } else if !ts.running {
        "Start Tailscale to connect a phone.".to_string()
    } else if !on {
        "Set BATON_GATE_PORT=47615 in baton.service and restart.".to_string()
    } else if !ts.https {
        "Enable HTTPS in your Tailscale admin console.".to_string()
    } else if serve == tailnet::Serving::Free {
        format!("Run: sudo tailscale serve --bg {target}")
    } else {
        String::new()
    };
    let url = if !host.is_empty() {
        format!("https://{host}")
    } else {
        String::new()
    };
    let link = if !url.is_empty() {
        format!("{url}/phone.html")
    } else {
        String::new()
    };
    let pairing = devices::pairing_until().map(|until| json!({ "until": until }));
    let mut devs = Vec::new();
    if let Ok(mut stmt) = ctx.db.prepare(
        "SELECT id, COALESCE(name,'Phone'), COALESCE(scope,'view'), COALESCE(lastSeen,0), COALESCE(details,0), push IS NOT NULL AND push != '' FROM devices ORDER BY lastSeen DESC",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "scope": r.get::<_, String>(2)?,
                "lastSeen": r.get::<_, i64>(3)?,
                "details": r.get::<_, i64>(4)? != 0,
                "push": r.get::<_, bool>(5)?,
                "online": false,
            }))
        }) {
            devs = rows.filter_map(Result::ok).collect();
        }
    }
    let mut activity = Vec::new();
    if let Ok(mut stmt) = ctx.db.prepare(
        "SELECT COALESCE(at,0), COALESCE(device,''), COALESCE(action,''), COALESCE(target,'') FROM audit ORDER BY at DESC LIMIT 30",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok(json!({
                "at": r.get::<_, i64>(0)?,
                "device": r.get::<_, String>(1)?,
                "action": r.get::<_, String>(2)?,
                "target": r.get::<_, String>(3)?,
            }))
        }) {
            activity = rows.filter_map(Result::ok).collect();
        }
    }
    Ok(json!({
        "on": on,
        "ready": ready,
        "why": why,
        "link": link,
        "url": url,
        "tailscale": {
            "installed": ts.installed,
            "running": ts.running,
            "https": ts.https,
            "phones": ts.phones,
        },
        "pairing": pairing,
        "devices": devs,
        "activity": activity,
    }))
}

/// Approximates `projectOf()` from `core/hub.ts`: the nearest directory with
/// `.git`, `AGENTS.md` or `CLAUDE.md`, else the last path segment.
fn project_of_cwd(cwd: &str) -> String {
    if cwd.trim().is_empty() {
        return String::new();
    }
    let mut dir = baton_env::expand(cwd);
    loop {
        if dir.join(".git").exists() || dir.join("AGENTS.md").exists() || dir.join("CLAUDE.md").exists() {
            return dir.to_string_lossy().into_owned();
        }
        match dir.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => dir = parent.to_path_buf(),
            _ => break,
        }
    }
    cwd.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string()
}

fn parse_access(value: &Value, key: &str) -> Option<config::Access> {
    match value.get(key).and_then(Value::as_str)? {
        "plan" => Some(config::Access::Plan),
        "ask" => Some(config::Access::Ask),
        "edits" => Some(config::Access::Edits),
        "auto" => Some(config::Access::Auto),
        "full" => Some(config::Access::Full),
        _ => None,
    }
}

fn reads_access_enum(account: &config::Account) -> config::Access {
    match relay::reads_access(
        account.provider,
        account.history.as_deref() == Some("opencode-db"),
    ) {
        "plan" => config::Access::Plan,
        "auto" => config::Access::Auto,
        _ => config::Access::Ask,
    }
}

fn extract_transcript_items(opened: &Value) -> Vec<relay::TranscriptItem> {
    opened
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| {
                    // Normalize first so tool items missing optional fields still parse.
                    let candidate = transcript::normalize_item(v)
                        .unwrap_or_else(|| v.clone());
                    serde_json::from_value::<relay::TranscriptItem>(candidate).ok()
                })
                .collect()
        })
        .unwrap_or_default()
}

async fn spawn_and_start(
    ctx: &ApiContext<'_>,
    mut spec: hub::StartSpec,
    session_id: Option<String>,
    fork: bool,
) -> Result<String, ApiError> {
    let account = ctx
        .accounts
        .iter()
        .find(|a| a.id == spec.account)
        .cloned()
        .ok_or_else(|| ApiError::Invalid("Unknown account".into()))?;
    let native_id = spec.id.clone().unwrap_or_else(|| baton_env::rid(16));
    spec.id = Some(native_id.clone());
    let uid = format!("{}:{native_id}", account.id);
    let provider = account.provider;
    let hub_cb = ctx.hub.clone();
    let rt = tokio::runtime::Handle::try_current().ok();
    let on_line: drivers::LineHandler = Arc::new(move |line| {
        let gen = hub_cb.generation(&uid);
        for ev in drivers::parse_driver_line(provider, &line) {
            match ev {
                drivers::DriverEvent::Items(items) => {
                    let _ = hub_cb.report_items(&uid, gen, &items);
                }
                drivers::DriverEvent::Pending(pending) => {
                    hub_cb.set_pending(&uid, gen, pending);
                }
                drivers::DriverEvent::Info(info) => {
                    hub_cb.report_info(&uid, gen, info);
                }
                drivers::DriverEvent::TurnEnd(result) => {
                    if let Some(handle) = &rt {
                        let hub_end = hub_cb.clone();
                        let uid_end = uid.clone();
                        handle.spawn(async move {
                            let _ = hub_end.turn_end(&uid_end, gen, result).await;
                        });
                    }
                }
            }
        }
    });
    let expanded_cwd = baton_env::expand(&spec.cwd).to_string_lossy().into_owned();
    let launch = drivers::DriverLaunch {
        account,
        cwd: expanded_cwd,
        session_id,
        model: spec.model.clone(),
        effort: spec.effort.clone(),
        access: spec.access.unwrap_or(config::Access::Ask),
        read_only: spec.read_only,
        fork,
        mcp_config_path: None,
    };
    let driver = drivers::spawn_driver(launch, on_line);
    ctx.hub
        .start_session(spec, driver)
        .await
        .map_err(ApiError::from)
}

/// Builds the hand-off brief of a session for a target account, matching
/// `brief(uid, target)` in `core/relay.ts`.
async fn session_brief(
    ctx: &ApiContext<'_>,
    uid: &str,
    target: Option<&config::Account>,
) -> Result<(String, Option<String>), ApiError> {
    let row = ctx
        .hub
        .row(uid)
        .ok_or_else(|| ApiError::Invalid("This session no longer exists".into()))?;
    let view = ctx.hub.view(uid).unwrap_or(Value::Null);
    let opened = ctx
        .hub
        .open(uid, false)
        .await
        .map_err(ApiError::from)?;
    let items = extract_transcript_items(&opened);
    let id = row
        .data
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(uid)
        .to_owned();
    let title = view
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let account_id = row
        .data
        .get("account")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let from = ctx
        .accounts
        .iter()
        .find(|a| a.id == account_id)
        .cloned()
        .ok_or_else(|| ApiError::Invalid(format!("Unknown account: {account_id}")))?;
    let model = row
        .data
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let cwd = row
        .data
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let first_prompt = row
        .data
        .get("firstPrompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let meta = relay::SessionMeta {
        id: &id,
        title: &title,
        account_label: &from.label,
        model: &model,
        cwd: &cwd,
        first_prompt: &first_prompt,
    };
    let changes = git::changes(&cwd);
    let out = relay::brief(&meta, &items, &from, target, Some(&changes), None);
    Ok((out.text, out.file))
}

async fn do_crosscheck(
    ctx: &ApiContext<'_>,
    src_uid: &str,
    params: &Value,
) -> Result<String, ApiError> {
    let row = ctx
        .hub
        .row(src_uid)
        .ok_or_else(|| ApiError::Invalid("This session no longer exists".into()))?;
    let view = ctx.hub.view(src_uid).unwrap_or(Value::Null);
    let to_id = string(params, "account");
    let to_acc = ctx
        .accounts
        .iter()
        .find(|a| a.id == to_id)
        .cloned()
        .ok_or_else(|| ApiError::Invalid("Unknown account".into()))?;
    let cwd = row
        .data
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if let Some(reason) = policy::can_brief(&to_acc, ctx.prefs, Path::new(&cwd)) {
        return Err(ApiError::Invalid(reason));
    }
    let first_prompt = row
        .data
        .get("firstPrompt")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut transcript_file = optional_string(params, "file").map(str::to_owned);
    if transcript_file.is_none() {
        let (_, file) = session_brief(ctx, src_uid, Some(&to_acc)).await?;
        transcript_file = file;
    }
    let opened = ctx
        .hub
        .open(src_uid, false)
        .await
        .map_err(ApiError::from)?;
    let items = extract_transcript_items(&opened);
    let prompt = relay::build_crosscheck_prompt(
        first_prompt,
        &items,
        optional_string(params, "focus"),
        transcript_file.as_deref(),
    );
    let title = view
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or(src_uid);
    let spec = hub::StartSpec {
        account: to_acc.id.clone(),
        cwd,
        prompt,
        id: None,
        title: Some(format!("Check: {title}")),
        model: optional_string(params, "model").map(str::to_owned),
        effort: optional_string(params, "effort").map(str::to_owned),
        access: Some(reads_access_enum(&to_acc)),
        confirm: string_array(params, "confirm"),
        read_only: true,
    };
    let nu = spawn_and_start(ctx, spec, None, false).await?;
    let _ = relay::insert_link(
        ctx.db,
        relay::LinkKind::Check,
        src_uid,
        &nu,
        relay::now_ms(),
        None,
    );
    Ok(nu)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), ApiError> {
    std::fs::create_dir_all(dst).map_err(|e| ApiError::Internal(format!("mkdir side dir: {e}")))?;
    for entry in std::fs::read_dir(src)
        .map_err(|e| ApiError::Internal(format!("read side dir: {e}")))?
    {
        let entry = entry.map_err(|e| ApiError::Internal(format!("side dir entry: {e}")))?;
        let target = dst.join(entry.file_name());
        if entry
            .file_type()
            .map_err(|e| ApiError::Internal(format!("side dir stat: {e}")))?
            .is_dir()
        {
            copy_dir_recursive(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)
                .map_err(|e| ApiError::Internal(format!("copy side file: {e}")))?;
        }
    }
    Ok(())
}

fn machine_id(m: &Value) -> String {
    m.get("id")
        .or_else(|| m.get("alias"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn find_machine(conn: &Connection, id: &str) -> Result<Value, ApiError> {
    let list: Vec<Value> = db::kv_get(conn, "machines")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    list.into_iter()
        .find(|m| {
            m.get("id").and_then(Value::as_str) == Some(id)
                || m.get("alias").and_then(Value::as_str) == Some(id)
        })
        .ok_or_else(|| ApiError::Invalid("Unknown machine".into()))
}

fn machine_place(m: &Value) -> Result<ssh::Place, ApiError> {
    let id = machine_id(m);
    if id.is_empty() {
        return Err(ApiError::Invalid("Unknown machine".into()));
    }
    let name = m
        .get("name")
        .or_else(|| m.get("label"))
        .and_then(Value::as_str)
        .unwrap_or(&id)
        .to_owned();
    let kind = match m.get("kind").and_then(Value::as_str).unwrap_or("linux") {
        "mac" => ssh::Kind::Mac,
        "windows" => ssh::Kind::Windows,
        "slurm" => ssh::Kind::Slurm,
        _ => ssh::Kind::Linux,
    };
    let ssh_list = m
        .get("ssh")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty())
        .or_else(|| {
            m.get("alias")
                .and_then(Value::as_str)
                .map(|a| vec![a.to_owned()])
        });
    let closed = m
        .get("closed")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
    Ok(ssh::Place {
        id,
        name,
        kind,
        ssh: ssh_list,
        socket: m.get("socket").and_then(Value::as_str).map(str::to_owned),
        closed,
    })
}

fn require_cluster(m: &Value) -> Result<ssh::Place, ApiError> {
    let place = machine_place(m)?;
    if place.kind != ssh::Kind::Slurm {
        return Err(ApiError::Invalid("Only for cluster jobs".into()));
    }
    Ok(place)
}

fn valid_job_id(raw: &str) -> Result<&str, ApiError> {
    if raw.is_empty()
        || raw.len() > 80
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-' | b'[' | b']'))
    {
        return Err(ApiError::Invalid("Unknown job".into()));
    }
    Ok(raw)
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'%' | b'[' | b']' | b'-'))
}

fn sh_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn escape_scp_globs(s: &str) -> String {
    let trimmed = s.strip_prefix("~/").unwrap_or(s);
    let mut out = String::with_capacity(trimmed.len());
    for c in trimmed.chars() {
        if matches!(c, '\\' | '[' | ']' | '*' | '?' | '{' | '}') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn parse_size_header(out: &str) -> (u64, &str) {
    if let Some(rest) = out.strip_prefix("@size:") {
        if let Some((num, body)) = rest.split_once('\n') {
            return (num.trim().parse::<u64>().unwrap_or(body.len() as u64), body);
        }
    }
    (out.len() as u64, out)
}

fn strip_ansi_progress(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for nc in chars.by_ref() {
                if nc.is_ascii_alphabetic() {
                    break;
                }
            }
            continue;
        }
        out.push(c);
    }
    out.split('\n')
        .map(|l| {
            let l = l.strip_suffix('\r').unwrap_or(l);
            l.rsplit('\r').next().unwrap_or(l)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn allocate_unique_download(dir: &Path, name: &str) -> Result<PathBuf, ApiError> {
    use std::os::unix::fs::OpenOptionsExt;
    let safe_name = if name.is_empty() { "file" } else { name };
    let (stem, ext) = match safe_name.rfind('.') {
        Some(idx) if idx > 0 && safe_name.len() - idx <= 9 => (&safe_name[..idx], &safe_name[idx..]),
        _ => (safe_name, ""),
    };
    for i in 1..=500 {
        let candidate = if i == 1 {
            dir.join(safe_name)
        } else {
            dir.join(format!("{stem} {i}{ext}"))
        };
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&candidate)
        {
            Ok(_) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(ApiError::Internal(format!("Downloads write failed: {e}"))),
        }
    }
    Err(ApiError::Internal(
        "The Downloads folder cannot be written".into(),
    ))
}

fn ssh_script(place: &ssh::Place, script: &str) -> Result<String, ApiError> {
    use std::io::Write;
    let alias = ssh::current_alias(place)
        .ok_or_else(|| ApiError::Invalid("Machine has no SSH alias".into()))?;
    let uid_num = unsafe { libc::geteuid() };
    let mut args = ssh::options(place, uid_num);
    args.push(alias);
    args.push("/bin/sh -s".into());
    let mut child = Command::new("/usr/bin/ssh")
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| ApiError::Internal(format!("{}: {e}", place.name)))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(script.as_bytes());
    }
    let out = child
        .wait_with_output()
        .map_err(|e| ApiError::Internal(format!("{}: {e}", place.name)))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(ApiError::Internal(format!(
            "{}: {}",
            place.name,
            ssh::reason(&err, false)
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn create_worktree(home: &Path, cwd: &str, label: &str) -> Result<String, ApiError> {
    let expanded = baton_env::expand(cwd);
    let top_out = Command::new("git")
        .args(["-C", &expanded.to_string_lossy(), "rev-parse", "--show-toplevel"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| ApiError::Internal(format!("git rev-parse failed: {e}")))?;
    if !top_out.status.success() {
        return Err(ApiError::Invalid(
            "A separate worktree needs a Git repository".into(),
        ));
    }
    let top = String::from_utf8_lossy(&top_out.stdout).trim().to_string();
    if top.is_empty() {
        return Err(ApiError::Invalid(
            "A separate worktree needs a Git repository".into(),
        ));
    }
    let slug: String = label
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(32)
        .collect();
    let slug = if slug.is_empty() {
        "task".to_string()
    } else {
        slug
    };
    let id = format!("{slug}-{}", baton_env::rid(4));
    let repo_name = Path::new(&top)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("repo");
    let wt_root = home.join(".local/share/baton/worktrees");
    std::fs::create_dir_all(&wt_root)
        .map_err(|e| ApiError::Internal(format!("mkdir worktrees: {e}")))?;
    let dir = wt_root.join(format!("{repo_name}-{id}"));
    let add_out = Command::new("git")
        .args([
            "-C",
            &top,
            "worktree",
            "add",
            "-b",
            &format!("baton/{id}"),
            &dir.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| ApiError::Internal(format!("git worktree add failed: {e}")))?;
    if !add_out.status.success() {
        let err = String::from_utf8_lossy(&add_out.stderr);
        let msg: String = err.trim().chars().take(300).collect();
        return Err(ApiError::Internal(format!("Could not create a worktree: {msg}")));
    }
    Ok(dir.to_string_lossy().into_owned())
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
            "phones",
            "phonesOn",
            "pairStart",
            "pairCancel",
            "phoneSet",
            "phoneRemove",
            "phoneTest",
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
        assert!(UNSUPPORTED_METHODS.is_empty());
        assert_eq!(IMPLEMENTED_METHODS.len(), API_METHODS.len());
        assert!(matches!(
            call(&mut f, "noSuchMethod", json!({})).await,
            Err(ApiError::UnknownMethod { .. })
        ));
    }

    #[tokio::test]
    async fn machine_rpc_validation_and_watch_roundtrip() {
        let mut f = Fixture::new();
        db::kv_set(
            &f.db,
            "machines",
            &json!([
                {"id": "laptop", "alias": "laptop", "name": "Laptop", "kind": "linux", "closed": ["secret"]},
                {"id": "hpc", "alias": "hpc", "name": "HPC", "kind": "slurm"}
            ]),
        )
        .unwrap();

        assert!(matches!(
            call(&mut f, "machineJob", json!({"id": "missing", "job": "123"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machineJob", json!({"id": "laptop", "job": "123"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machineJob", json!({"id": "hpc", "job": "123;rm -rf /"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machineFiles", json!({"id": "laptop", "path": "~/secret/data"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machinePreview", json!({"id": "laptop", "path": "~/secret/a.txt"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machineFetch", json!({"id": "laptop", "path": "~/secret/a.txt"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machineScreen", json!({"id": "laptop"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "machineLogin", json!({"id": "laptop"})).await,
            Err(ApiError::Invalid(_))
        ));

        let watched = call(
            &mut f,
            "machineWatch",
            json!({"id": "hpc", "job": "4242", "on": true, "name": "train"}),
        )
        .await
        .unwrap();
        assert_eq!(watched.as_array().unwrap().len(), 1);
        assert_eq!(watched[0]["id"], "4242");

        let unwatched = call(
            &mut f,
            "machineWatch",
            json!({"id": "hpc", "job": "4242", "on": false}),
        )
        .await
        .unwrap();
        assert!(unwatched.as_array().unwrap().is_empty());

        assert_eq!(strip_ansi_progress("\x1b[32mhi\x1b[0m\n10%\r50%\r100%\r\n"), "hi\n100%\n");
        assert!(valid_host("100.64.0.1"));
        assert!(!valid_host("bad host;rm"));
    }

    #[tokio::test]
    async fn session_launch_and_relay_validation_errors() {
        let mut f = Fixture::new();
        assert!(matches!(
            call(&mut f, "start", json!({"account": "nope"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "start", json!({})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "branch", json!({"uid": "missing:1"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "takeover", json!({"uid": "missing:1"})).await,
            Err(ApiError::Invalid(_))
        ));
        let ok = call(&mut f, "takeover", json!({"uid": "pi:test"}))
            .await
            .unwrap();
        assert_eq!(ok["ok"], true);
        assert!(matches!(
            call(
                &mut f,
                "handoff",
                json!({"uid": "pi:test", "account": "pi", "mode": "bogus"})
            )
            .await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(
                &mut f,
                "handoff",
                json!({"uid": "pi:test", "account": "pi", "mode": "move"})
            )
            .await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(
                &mut f,
                "crosscheck",
                json!({"uid": "missing:1", "account": "pi"})
            )
            .await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "sendBack", json!({"uid": "pi:test"})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "ensemble", json!({"prompt": "hi", "members": []})).await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(
                &mut f,
                "synthesize",
                json!({"id": "missing", "account": "pi"})
            )
            .await,
            Err(ApiError::Invalid(_))
        ));
        assert!(matches!(
            call(&mut f, "fireTrigger", json!({"id": "missing"})).await,
            Err(ApiError::Invalid(_))
        ));
        let already_fired = relay::Trigger {
            id: "t-fired".into(),
            when: relay::TriggerWhen::Time { at: 0.0 },
            act: relay::TriggerDo::Send {
                uid: "pi:test".into(),
                text: "noop".into(),
            },
            state: relay::TriggerState::Fired,
            at: 1,
            fired_at: Some(1),
            error: None,
            label: "done".into(),
            due_at: None,
            go_on: None,
            by: None,
        };
        relay::save_trigger(&f.db, &already_fired).unwrap();
        assert_eq!(
            call(&mut f, "fireTrigger", json!({"id": "t-fired"}))
                .await
                .unwrap(),
            Value::Null
        );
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

    #[test]
    fn parse_access_reads_level_names_only() {
        let params = json!({"access": "plan"});
        assert_eq!(parse_access(&params, "access"), Some(config::Access::Plan));
        assert_eq!(parse_access(&params, "missing"), None);
        assert_eq!(
            parse_access(&json!({"access": "nope"}), "access"),
            None
        );
    }

    #[test]
    fn reads_access_enum_follows_provider_and_history() {
        let claude = config::default_accounts()
            .into_iter()
            .find(|a| a.id == "claude-1")
            .unwrap();
        assert_eq!(reads_access_enum(&claude), config::Access::Auto);
        let codex = config::default_accounts()
            .into_iter()
            .find(|a| a.id == "openai-plus")
            .unwrap();
        assert_eq!(reads_access_enum(&codex), config::Access::Plan);
    }

    #[test]
    fn extract_transcript_items_normalizes_canonical_items() {
        let opened = json!({
            "items": [
                {"k":"user","id":"u1","ts":1,"text":"hi"},
                {"k":"tool","id":"t1","ts":2,"name":"Bash","kind":"shell","title":"Run"},
                {"k":"text","id":"a1","ts":3,"text":"answer"}
            ]
        });
        let items = extract_transcript_items(&opened);
        assert_eq!(items.len(), 3);
        assert!(matches!(&items[0], relay::TranscriptItem::User { text, .. } if text == "hi"));
        assert!(matches!(&items[1], relay::TranscriptItem::Tool { name, .. } if name == "Bash"));
        assert!(matches!(&items[2], relay::TranscriptItem::Text { text, .. } if text == "answer"));
        assert!(extract_transcript_items(&json!({})).is_empty());
    }
}
