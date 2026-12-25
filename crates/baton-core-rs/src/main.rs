#[allow(dead_code)]
mod acp;
#[allow(dead_code)]
mod activity;
#[allow(dead_code)]
mod advice;
#[allow(dead_code)]
mod api;
#[allow(dead_code)]
mod away;
#[allow(dead_code)]
mod calls;
#[allow(dead_code)]
mod claude_driver;
#[allow(dead_code)]
mod claude_parse;
#[allow(dead_code)]
mod codex;
#[allow(dead_code)]
mod config;
#[allow(unused)]
mod connections;
#[allow(dead_code)]
mod db;
#[allow(dead_code)]
mod devices;
#[allow(dead_code)]
mod drivers;
#[allow(dead_code)]
#[path = "env.rs"]
mod baton_env;
#[allow(dead_code)]
mod gateway;
#[allow(dead_code)]
mod git;
#[allow(dead_code)]
mod hub;
#[allow(dead_code)]
mod insights;
#[allow(dead_code)]
mod machines;
#[allow(dead_code)]
mod mcp_door;
#[allow(dead_code)]
mod opencode_db;
#[allow(dead_code)]
mod pi_driver;
#[allow(dead_code)]
mod policy;
#[allow(dead_code)]
mod pty;
#[allow(dead_code)]
mod push;
#[allow(dead_code)]
mod quota;
#[allow(dead_code)]
mod relay;
#[allow(dead_code)]
mod remote;
#[allow(dead_code)]
mod rpc_proc;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod server;
#[allow(dead_code)]
mod ssh;
#[allow(dead_code)]
mod systems;
#[allow(dead_code)]
mod tailnet;
#[allow(dead_code)]
mod tools;
#[allow(dead_code)]
mod transcript;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::net::SocketAddr;
use std::os::unix::fs::MetadataExt;
use std::process::Stdio;
use std::time::Duration;
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::Arc;
#[cfg(test)]
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Mutex};

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

struct ApiRuntime {
    db: Connection,
    accounts: Vec<config::Account>,
    prefs: config::Prefs,
    accounts_path: PathBuf,
    prefs_path: PathBuf,
    quota: quota::QuotaStore,
    pty: pty::PtyManager,
    home: PathBuf,
    run_id: String,
    version: String,
}

#[derive(Clone)]
struct AppState {
    token: String,
    ui_dir: PathBuf,
    port: u16,
    hub: hub::Hub,
    api: Arc<Mutex<ApiRuntime>>,
}

#[cfg(test)]
fn eq_ct(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn authorized(state: &AppState, headers: &HeaderMap, query: &HashMap<String, String>) -> bool {
    let auth = server::ServerState::new(&state.token, &state.ui_dir, state.port);
    server::authorized(&auth, headers, query)
}

fn mime_for(path: &FsPath) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "woff2" => "font/woff2",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

fn safe_join(root: &FsPath, rel: &str) -> Option<PathBuf> {
    let p = FsPath::new(rel.trim_start_matches('/'));
    if p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    let full = root.join(p);
    let file = full.canonicalize().ok()?;
    (file.starts_with(root.canonicalize().ok()?) && file.is_file()).then_some(file)
}

fn open_ro(db_path: &FsPath) -> Option<Connection> {
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    conn.busy_timeout(Duration::from_secs(2)).ok()?;
    Some(conn)
}

#[cfg(test)]
fn list_sessions(conn: &Connection, limit: usize) -> Vec<Value> {
    let sql = "
        SELECT s.uid, s.account, s.id, COALESCE(s.cwd,''), COALESCE(m.title, s.title, ''),
               COALESCE(s.preview,''), COALESCE(s.model,''), COALESCE(s.effort,''),
               COALESCE(s.created,0), COALESCE(s.updated,0), COALESCE(s.turns,0), COALESCE(s.tools,0),
               COALESCE(s.tokIn,0), COALESCE(s.tokOut,0), s.cost,
               COALESCE(m.pinned,0), COALESCE(m.archived,0)
        FROM sessions s
        LEFT JOIN meta m ON m.uid = s.uid
        ORDER BY COALESCE(m.pinned,0) DESC, COALESCE(s.updated,0) DESC
        LIMIT ?1
    ";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let rows = stmt.query_map(params![limit as i64], |r| {
        let cwd: String = r.get(3)?;
        let project = cwd.rsplit('/').next().unwrap_or("").to_string();
        let cost: Option<f64> = r.get(14)?;
        Ok(json!({
            "uid": r.get::<_, String>(0)?,
            "account": r.get::<_, String>(1)?,
            "id": r.get::<_, String>(2)?,
            "cwd": cwd,
            "project": project,
            "title": r.get::<_, String>(4)?,
            "preview": r.get::<_, String>(5)?,
            "model": r.get::<_, String>(6)?,
            "effort": r.get::<_, String>(7)?,
            "created": r.get::<_, i64>(8)?,
            "updated": r.get::<_, i64>(9)?,
            "turns": r.get::<_, i64>(10)?,
            "tools": r.get::<_, i64>(11)?,
            "tokIn": r.get::<_, i64>(12)?,
            "tokOut": r.get::<_, i64>(13)?,
            "cost": cost,
            "pinned": r.get::<_, i64>(15)? != 0,
            "archived": r.get::<_, i64>(16)? != 0,
            "status": "idle",
            "pending": [],
            "queue": [],
        }))
    });
    match rows {
        Ok(iter) => iter.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    }
}

fn sanitize_fts_query(raw: &str) -> String {
    raw.split(|c: char| c.is_whitespace() || c == '\0')
        .filter(|tok| !tok.is_empty())
        .map(|tok| format!("\"{}\"", tok.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ")
}

fn search_fts(conn: &Connection, query: &str, limit: usize) -> Vec<Value> {
    if query.len() > 16_384 {
        return Vec::new();
    }
    let q = sanitize_fts_query(query);
    if q.is_empty() {
        return Vec::new();
    }
    let sql = "
        SELECT fm.uid, fm.item, fm.role, fm.ts,
               snippet(fts, 0, '[', ']', '…', 18),
               COALESCE(m.title, s.title, ''), COALESCE(s.account,'')
        FROM fts
        JOIN ftsmap fm ON fm.rowid = fts.rowid
        LEFT JOIN sessions s ON s.uid = fm.uid
        LEFT JOIN meta m ON m.uid = fm.uid
        WHERE fts MATCH ?1
        ORDER BY bm25(fts)
        LIMIT ?2
    ";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let rows = stmt.query_map(params![q, limit as i64], |r| {
        Ok(json!({
            "uid": r.get::<_, String>(0)?,
            "item": r.get::<_, String>(1)?,
            "role": r.get::<_, String>(2)?,
            "ts": r.get::<_, i64>(3)?,
            "snippet": r.get::<_, String>(4)?,
            "title": r.get::<_, String>(5)?,
            "account": r.get::<_, String>(6)?,
        }))
    });
    match rows {
        Ok(iter) => iter.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    }
}

fn usage_summary(conn: &Connection) -> Value {
    let sql = "
        SELECT account, COUNT(*) FROM sessions GROUP BY account ORDER BY COUNT(*) DESC
    ";
    let mut counts = serde_json::Map::new();
    let mut total = 0i64;
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            for r in rows.flatten() {
                total += r.1;
                counts.insert(r.0, json!(r.1));
            }
        }
    }
    json!({ "total": total, "byAccount": counts })
}

async fn handle_asset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    uri: axum::http::Uri,
) -> Response {
    if !authorized(&state, &headers, &query) {
        return (StatusCode::UNAUTHORIZED, "Open Baton from the app.").into_response();
    }
    let req_path = if uri.path() == "/" {
        "/index.html"
    } else {
        uri.path()
    };
    let Some(file) = safe_join(&state.ui_dir, req_path) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    let Ok(bytes) = fs::read(&file) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    let mut resp = Response::new(bytes.into());
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime_for(&file)));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if req_path == "/index.html" {
        if let Ok(c) = HeaderValue::from_str(&format!(
            "baton={}; Path=/; HttpOnly; SameSite=Strict",
            state.token
        )) {
            h.insert(header::SET_COOKIE, c);
        }
    }
    resp
}

async fn handle_ws(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let auth = Arc::new(server::ServerState::new(
        state.token.clone(),
        state.ui_dir.clone(),
        state.port,
    ));
    server::ws_upgrade(auth, &headers, &query, ws, move |socket, _| async move {
        handle_socket(socket, state, api::ClientKind::Ui, false, None).await;
    })
}

fn should_send_event(client: &api::ApiClient, event: &Value) -> bool {
    if client.kind == api::ClientKind::Phone {
        return false;
    }
    let kind = event.get("t").and_then(Value::as_str).unwrap_or_default();
    if kind == "notify" && event.get("seen").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if matches!(kind, "items" | "drop")
        && !event
            .get("uid")
            .and_then(Value::as_str)
            .is_some_and(|uid| client.subscriptions.contains(uid))
    {
        return false;
    }
    client.kind != api::ClientKind::Shell || matches!(kind, "notify" | "badge" | "prefs")
}

async fn handle_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    kind: api::ClientKind,
    view_only: bool,
    device_id: Option<String>,
) {
    let mut events = state.hub.subscribe();
    let (direct_tx, mut direct_rx) = mpsc::unbounded_channel::<Value>();
    let client_id = baton_env::rid(16);
    let mut client = api::ApiClient::new(client_id, move |value| {
        let _ = direct_tx.send(value);
    });
    client.kind = kind;
    client.view_only = view_only;
    client.device_id = device_id;

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(Ok(Message::Text(text))) = incoming else { break; };
                let Ok(request) = serde_json::from_str::<Value>(&text) else { continue; };
                let Some(method) = request.get("m").and_then(Value::as_str) else { continue; };
                let id = request.get("id").cloned().unwrap_or(Value::Null);
                let params = request.get("p").filter(|p| p.is_object()).cloned().unwrap_or_else(|| json!({}));
                let result = if client.kind == api::ClientKind::Phone && !remote::is_allowed(method) {
                    Err(api::ApiError::Invalid(format!("Method '{method}' is not allowed from phone")))
                } else {
                    let mut runtime = state.api.lock().await;
                    if let (api::ClientKind::Phone, Some(dev_id)) = (client.kind, client.device_id.as_deref()) {
                        let target = params
                            .get("uid")
                            .or_else(|| params.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        devices::record(&runtime.db, dev_id, method, target);
                    }
                    let ApiRuntime {
                        db,
                        accounts,
                        prefs,
                        accounts_path,
                        prefs_path,
                        quota,
                        pty,
                        home,
                        run_id,
                        version,
                    } = &mut *runtime;
                    let mut context = api::ApiContext {
                        hub: &state.hub,
                        db,
                        accounts,
                        prefs,
                        accounts_path,
                        prefs_path,
                        quota,
                        pty,
                        home,
                        run_id,
                        version,
                    };
                    tokio::task::block_in_place(|| {
                        tokio::runtime::Handle::current()
                            .block_on(api::dispatch(&mut context, method, params, &mut client))
                    })
                };
                if !id.is_null() && id != false && id != 0 && id != "" {
                    let reply = match result {
                        Ok(value) => json!({"id": id, "r": value}),
                        Err(error) => json!({"id": id, "e": error.to_string()}),
                    };
                    if socket.send(Message::Text(reply.to_string().into())).await.is_err() {
                        break;
                    }
                }
            }
            event = events.recv() => {
                match event {
                    Ok(event) if should_send_event(&client, &event) => {
                        if socket.send(Message::Text(event.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            direct = direct_rx.recv() => {
                let Some(event) = direct else { break; };
                if socket.send(Message::Text(event.to_string().into())).await.is_err() {
                    break;
                }
            }
        }
    }

    for uid in client.subscriptions.drain() {
        state.hub.watching(&uid, -1);
    }
    for term in client.terms.drain() {
        state.api.lock().await.pty.close(&term);
    }
    state.hub.set_presence(&client.id, None, false, None);
}

fn trusted_helper(name: &str, sibling: &FsPath, home: &FsPath) -> Option<PathBuf> {
    // Same install locations and file checks as core/util.ts trustedHelper.
    // SAFETY: geteuid has no preconditions and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    [sibling.join(name), home.join(".local/bin").join(name)]
        .into_iter()
        .find(|path| {
            path.is_absolute() && path.symlink_metadata().is_ok_and(|m| {
                m.is_file() && m.uid() == uid && m.mode() & 0o022 == 0 && m.mode() & 0o100 != 0
            })
        })
}

fn trusted_sys(sibling: &FsPath, home: &FsPath) -> Option<PathBuf> {
    trusted_helper("baton-sys", sibling, home)
}

fn spawn_background_indexer(hub: hub::Hub, db_path: PathBuf) {
    if env::var("BATON_NO_INDEX").ok().as_deref() == Some("1") {
        return;
    }
    tokio::spawn(async move {
        let mut last_oc_stamp: i64 = 0;
        let mut initial_delay = true;
        loop {
            if initial_delay {
                tokio::time::sleep(Duration::from_secs(2)).await;
                initial_delay = false;
            } else {
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
            let db_path_clone = db_path.clone();
            let (changed, next_stamp) = tokio::task::spawn_blocking(move || {
                let mut changed = 0usize;
                let Ok(conn) = db::open_db(&db_path_clone) else {
                    return (0usize, last_oc_stamp);
                };
                if let (Ok(exe), Some(home)) = (env::current_exe(), env::var_os("HOME").map(PathBuf::from)) {
                    if let (Some(sibling), true) = (exe.parent(), home.is_absolute()) {
                        if let Some(indexer) = trusted_helper("baton-index", sibling, &home) {
                            for sub in ["scan-pi", "scan-claude"] {
                                let Ok(out) = std::process::Command::new(&indexer)
                                    .env_clear()
                                    .env("HOME", &home)
                                    .arg(sub)
                                    .stdin(Stdio::null())
                                    .stderr(Stdio::null())
                                    .output()
                                else {
                                    continue;
                                };
                                if !out.status.success() {
                                    continue;
                                }
                                let text = String::from_utf8_lossy(&out.stdout);
                                for line in text.lines() {
                                    let Ok(row) = serde_json::from_str::<Value>(line) else {
                                        continue;
                                    };
                                    let Some(id) = row.get("id").and_then(Value::as_str) else {
                                        continue;
                                    };
                                    let account = if sub == "scan-pi" { "pi" } else { "claude-1" };
                                    let uid = format!("{account}:{id}");
                                    let n = conn.execute(
                                        "INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,effort,access,created,updated,turns,tools,tokIn,tokOut,origin)
                                         VALUES(?1,?2,?3,?4,?5,1,?6,?7,?8,?9,'ask',?10,?11,?12,?13,?14,?15,'import')
                                         ON CONFLICT(uid) DO UPDATE SET
                                           cwd=excluded.cwd,
                                           title=CASE WHEN COALESCE(sessions.title,'')='' THEN excluded.title ELSE sessions.title END,
                                           preview=excluded.preview,
                                           updated=MAX(sessions.updated, excluded.updated),
                                           turns=MAX(sessions.turns, excluded.turns),
                                           tools=MAX(sessions.tools, excluded.tools),
                                           tokIn=MAX(sessions.tokIn, excluded.tokIn),
                                           tokOut=MAX(sessions.tokOut, excluded.tokOut)
                                         WHERE excluded.updated > sessions.updated",
                                        rusqlite::params![
                                            uid,
                                            account,
                                            id,
                                            row.get("cwd").and_then(Value::as_str).unwrap_or(""),
                                            row.get("title").and_then(Value::as_str).unwrap_or(""),
                                            row.get("preview").and_then(Value::as_str).unwrap_or(""),
                                            row.get("firstPrompt").and_then(Value::as_str).unwrap_or(""),
                                            row.get("model").and_then(Value::as_str),
                                            row.get("effort").and_then(Value::as_str),
                                            row.get("created").and_then(Value::as_i64).unwrap_or(0),
                                            row.get("updated").and_then(Value::as_i64).unwrap_or(0),
                                            row.get("turns").and_then(Value::as_i64).unwrap_or(0),
                                            row.get("tools").and_then(Value::as_i64).unwrap_or(0),
                                            row.get("tokIn").and_then(Value::as_i64).unwrap_or(0),
                                            row.get("tokOut").and_then(Value::as_i64).unwrap_or(0),
                                        ],
                                    ).unwrap_or(0);
                                    changed += n;
                                }
                            }
                        }
                    }
                }
                let oc_path = opencode_db::default_oc_db();
                let stamp = opencode_db::oc_stamp(&oc_path);
                let mut next_stamp = last_oc_stamp;
                if stamp > last_oc_stamp {
                    if let Some(oc_conn) = opencode_db::open_oc_db(&oc_path) {
                        for s in opencode_db::oc_sessions(&oc_conn, last_oc_stamp) {
                            let uid = format!("opencode:{}", s.id);
                            let n = conn.execute(
                                "INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,created,updated,turns,tools,tokIn,tokOut,origin)
                                 VALUES(?1,'opencode',?2,?3,?4,1,'','',?5,?6,?7,?8,?9,?10,?11,'import')
                                 ON CONFLICT(uid) DO UPDATE SET
                                   cwd=excluded.cwd,
                                   title=CASE WHEN COALESCE(sessions.title,'')='' THEN excluded.title ELSE sessions.title END,
                                   updated=MAX(sessions.updated, excluded.updated),
                                   turns=MAX(sessions.turns, excluded.turns),
                                   tools=MAX(sessions.tools, excluded.tools),
                                   tokIn=MAX(sessions.tokIn, excluded.tokIn),
                                   tokOut=MAX(sessions.tokOut, excluded.tokOut)
                                 WHERE excluded.updated > sessions.updated",
                                rusqlite::params![
                                    uid,
                                    s.id,
                                    s.cwd.unwrap_or_default(),
                                    s.title.unwrap_or_default(),
                                    s.model,
                                    s.created,
                                    s.updated,
                                    s.turns,
                                    s.tools,
                                    s.tin,
                                    s.tout,
                                ],
                            ).unwrap_or(0);
                            changed += n;
                        }
                        next_stamp = stamp;
                    }
                }
                (changed, next_stamp)
            })
            .await
            .unwrap_or((0, last_oc_stamp));
            last_oc_stamp = next_stamp;
            if changed > 0 {
                let _ = hub.load_registry();
            }
        }
    });
}

/// Periodically sweeps late triggers, auto-fires due time/session triggers via
/// `api::dispatch("fireTrigger", ...)`, and prunes stale Slurm job watches (>14d).
fn spawn_background_schedulers(state: Arc<AppState>) {
    if env::var("BATON_NO_INDEX").ok().as_deref() == Some("1")
        || env::var("BATON_NO_SCHED").ok().as_deref() == Some("1")
    {
        return;
    }
    tokio::spawn(async move {
        let mut tick: u64 = 0;
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            tick += 1;
            let now = relay::now_ms();
            let due_ids: Vec<String> = {
                let rt = state.api.lock().await;
                let _ = relay::sweep_late_triggers(&rt.db, now);
                relay::list_armed(&rt.db)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|t| match &t.when {
                        relay::TriggerWhen::Time { at } => (*at as i64) <= now,
                        relay::TriggerWhen::Session { uid } => state
                            .hub
                            .view(uid)
                            .and_then(|v| v.get("status").and_then(Value::as_str).map(|s| s == "idle"))
                            .unwrap_or(false),
                        relay::TriggerWhen::Quota { .. } => false,
                    })
                    .map(|t| t.id)
                    .collect()
            };
            for trig_id in due_ids {
                let mut rt = state.api.lock().await;
                let ApiRuntime {
                    db,
                    accounts,
                    prefs,
                    accounts_path,
                    prefs_path,
                    quota,
                    pty,
                    home,
                    run_id,
                    version,
                } = &mut *rt;
                let mut context = api::ApiContext {
                    hub: &state.hub,
                    db,
                    accounts,
                    prefs,
                    accounts_path,
                    prefs_path,
                    quota,
                    pty,
                    home,
                    run_id,
                    version,
                };
                let mut sched_client = api::ApiClient::new("scheduler", |_| {});
                let _ = tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(api::dispatch(
                        &mut context,
                        "fireTrigger",
                        json!({"id": trig_id}),
                        &mut sched_client,
                    ))
                });
            }
            if tick % 6 == 0 {
                let rt = state.api.lock().await;
                let mut watches: Vec<Value> = db::kv_get(&rt.db, "watches")
                    .ok()
                    .flatten()
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default();
                let before = watches.len();
                let max_age_ms: i64 = 14 * 86_400_000;
                watches.retain(|w| {
                    w.get("at")
                        .and_then(Value::as_i64)
                        .is_none_or(|at| now.saturating_sub(at) <= max_age_ms)
                });
                if watches.len() != before {
                    let _ = db::kv_set(&rt.db, "watches", &json!(watches));
                }
            }
        }
    });
}

async fn systems() -> Option<Value> {
    let exe = env::current_exe().ok()?;
    let home = PathBuf::from(env::var_os("HOME")?);
    if !home.is_absolute() {
        return None;
    }
    let bin = trusted_sys(exe.parent()?, &home)?;
    let mut cmd = tokio::process::Command::new(bin);
    cmd.env_clear().arg("system-status").arg(home)
        .stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(4), cmd.output()).await.ok()?.ok()?;
    if !output.status.success() {
        return None;
    }
    parse_monitors(&output.stdout)
}

fn parse_monitors(raw: &[u8]) -> Option<Value> {
    let monitors: Value = serde_json::from_slice(raw).ok()?;
    let rows = monitors.as_array()?;
    if !rows.iter().all(|m| {
        matches!(m["id"].as_str(), Some("mem" | "disk" | "power"))
            && matches!(m["state"].as_str(), Some("ok" | "warn" | "bad" | "info"))
            && ["group", "label", "value"].iter().all(|k| m[*k].is_string())
    }) {
        return None;
    }
    Some(monitors)
}

#[cfg(test)]
fn bar(pid: Option<u32>, total: i64) -> Value {
    bar_with_quotas(pid, total, &[])
}

fn latest_quotas(conn: &Connection) -> Vec<(String, String, f64)> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT q.account, q.window, q.used
         FROM quota_samples q
         JOIN (
           SELECT account, window, MAX(at) AS max_at
           FROM quota_samples
           GROUP BY account, window
         ) latest
         ON q.account = latest.account AND q.window = latest.window AND q.at = latest.max_at
         ORDER BY q.account, q.window",
    ) else {
        return Vec::new();
    };
    stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .ok()
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

fn bar_with_quotas(pid: Option<u32>, total: i64, quotas: &[(String, String, f64)]) -> Value {
    let status = match pid {
        Some(p) => format!("pid {p}"),
        None => "stopped".into(),
    };
    let mut tooltip = format!("Baton ({status})\n{total} indexed sessions");
    let mut worst = 0.0_f64;
    let mut per_account: Vec<(String, f64)> = Vec::new();
    for (account, window, used) in quotas {
        let pct = used.clamp(0.0, 100.0);
        if pct > worst {
            worst = pct;
        }
        tooltip.push_str(&format!("\n{account} ({window}): {:.0}%", pct));
        if let Some(entry) = per_account.iter_mut().find(|(a, _)| a == account) {
            if pct > entry.1 {
                entry.1 = pct;
            }
        } else {
            per_account.push((account.clone(), pct));
        }
    }
    let (text, class) = match pid {
        None => ("Baton off".into(), "off"),
        Some(_) if per_account.is_empty() => (format!("Baton {total}"), "ok"),
        Some(_) => {
            let parts: Vec<String> = per_account
                .iter()
                .map(|(a, pct)| format!("{a} {:.0}%", pct))
                .collect();
            let cls = if worst >= 90.0 {
                "bad"
            } else if worst >= 75.0 {
                "warn"
            } else {
                "ok"
            };
            (format!("Baton · {}", parts.join(" · ")), cls)
        }
    };
    json!({
        "text": text,
        "class": class,
        "tooltip": tooltip,
    })
}

fn data_dir() -> PathBuf {
    if let Ok(d) = env::var("BATON_DATA") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    if let Ok(xdg) = env::var("XDG_DATA_HOME") {
        if xdg.starts_with('/') {
            return PathBuf::from(xdg).join("baton");
        }
    }
    env::home_dir().filter(|p| p.is_absolute()).expect("No absolute home directory").join(".local/share/baton")
}

fn find_ui_dir() -> PathBuf {
    if let Ok(p) = env::var("BATON_UI") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    for cand in [
        data_dir().join("ui"),
        PathBuf::from("dist/ui"),
    ] {
        if cand.is_dir() {
            return cand;
        }
    }
    PathBuf::from("dist/ui")
}

fn initialize_api() -> std::io::Result<(hub::Hub, ApiRuntime)> {
    let db_path = db::default_db_path();
    let data_dir = db_path.parent().unwrap_or_else(|| FsPath::new("."));
    let db = db::open_default().map_err(|error| std::io::Error::other(error.to_string()))?;
    let _ = devices::begin_devices(&db);
    let accounts_path = data_dir.join("accounts.json");
    let prefs_path = data_dir.join("prefs.json");
    let accounts = config::load_accounts(&accounts_path, None);
    let prefs = config::load_prefs(&prefs_path);
    let home = baton_env::home_dir();
    let hub_db = db::open_db(&db_path).map_err(|error| std::io::Error::other(error.to_string()))?;
    let hub = hub::Hub::from_connection(hub_db, accounts.clone(), prefs.clone())
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    let quota_db =
        db::open_db(&db_path).map_err(|error| std::io::Error::other(error.to_string()))?;
    let quota = quota::QuotaStore::with_home(quota_db, accounts.clone(), prefs.clone(), &home);
    hub.set_boot_component(
        "quotas",
        serde_json::to_value(quota.quotas()).unwrap_or_else(|_| json!([])),
    );
    let runtime = ApiRuntime {
        db,
        accounts,
        prefs,
        accounts_path,
        prefs_path,
        quota,
        pty: pty::PtyManager::new(),
        home,
        run_id: baton_env::rid(16),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    };
    Ok((hub, runtime))
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        Some("bar") => {
            let as_json = args.iter().any(|a| a == "--json");
            let as_i3 = args.iter().any(|a| a == "--i3");
            let dir = data_dir();
            let db = dir.join("baton.db");
            // Invalid or stale metadata means the core is offline.
            let pid = fs::File::open(dir.join("core.json")).ok()
                .and_then(|file| serde_json::from_reader::<_, serde_json::Value>(file).ok())
                .and_then(|core| core.get("pid")?.as_u64())
                .and_then(|n| u32::try_from(n).ok())
                .filter(|p| *p > 0 && FsPath::new(&format!("/proc/{p}")).is_dir());
            let (total, quotas) = open_ro(&db)
                .map(|c| {
                    let sum = usage_summary(&c);
                    let total = sum.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
                    let quotas = latest_quotas(&c);
                    (total, quotas)
                })
                .unwrap_or((0, Vec::new()));
            let output = bar_with_quotas(pid, total, &quotas);
            if as_i3 {
                let color = match output["class"].as_str() {
                    Some("bad") => "#f38ba8",
                    Some("warn") => "#f9e2af",
                    Some("ok") => "#a6e3a1",
                    _ => "#6c7086",
                };
                println!(
                    "{}",
                    json!({
                        "full_text": output["text"].as_str().unwrap_or("Baton off"),
                        "color": color,
                    })
                );
            } else if as_json {
                println!("{output}");
            } else {
                println!("{}", output["text"].as_str().unwrap_or("Baton off"));
            }
            return Ok(());
        }
        Some("summary") => {
            let db = data_dir().join("baton.db");
            let out = open_ro(&db)
                .map(|c| usage_summary(&c))
                .unwrap_or_else(|| json!({ "total": 0, "byAccount": {} }));
            println!("{out}");
            return Ok(());
        }
        Some("search") => {
            let q = args[1..].join(" ");
            let db = data_dir().join("baton.db");
            let hits = open_ro(&db)
                .map(|c| search_fts(&c, &q, 20))
                .unwrap_or_default();
            println!("{}", serde_json::to_string(&hits).unwrap_or_else(|_| "[]".into()));
            return Ok(());
        }
        _ => {}
    }
    let port = env::var("BATON_PORT").ok().filter(|s| !s.is_empty())
        .map(|s| s.parse::<u16>().map_err(|_| std::io::Error::other("Invalid BATON_PORT")))
        .transpose()?.unwrap_or(0);
    let token = if let Some(token) = env::var("BATON_TOKEN").ok().filter(|s| !s.is_empty()) {
        token
    } else {
        const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
        let mut bytes = [0u8; 52];
        getrandom::getrandom(&mut bytes).map_err(|_| std::io::Error::other("OS randomness unavailable"))?;
        bytes.iter().map(|b| BASE32[(b & 31) as usize] as char).collect()
    };
fn write_core_json(dir: &FsPath, port: u16, token: &str) -> std::io::Result<PathBuf> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    fs::create_dir_all(dir)?;
    let path = dir.join("core.json");
    let pid = std::process::id();
    let tmp = dir.join(format!("core.json.{pid}.tmp"));
    let body = json!({
        "port": port,
        "token": token,
        "pid": pid,
        "runtime": "rust",
    });
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    f.write_all(body.to_string().as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, &path)?;
    Ok(path)
}

struct CoreJsonGuard {
    path: PathBuf,
    pid: u32,
}

impl Drop for CoreJsonGuard {
    fn drop(&mut self) {
        let same_pid = fs::read_to_string(&self.path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("pid").and_then(Value::as_u64))
            .map(|p| p == self.pid as u64)
            .unwrap_or(false);
        if same_pid {
            let _ = fs::remove_file(&self.path);
        }
    }
}

    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .await?;
    let bound_port = listener.local_addr()?.port();
    let (hub, runtime) = initialize_api()?;
    let core_json_path = write_core_json(&data_dir(), bound_port, &token)?;
    let _core_guard = CoreJsonGuard {
        path: core_json_path,
        pid: std::process::id(),
    };
    let state = Arc::new(AppState {
        token,
        ui_dir: find_ui_dir(),
        port: bound_port,
        hub: hub.clone(),
        api: Arc::new(Mutex::new(runtime)),
    });
    spawn_background_indexer(hub, db::default_db_path());
    spawn_background_schedulers(Arc::clone(&state));
    let app = Router::new()
        .route("/ws", get(handle_ws))
        .fallback(get(handle_asset))
        .with_state(Arc::clone(&state));
    println!("ready {bound_port}");

    // Optional loopback-only MCP door listener (BATON_MCP_PORT).
    if let Some(mcp_port) = env::var("BATON_MCP_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p > 0)
    {
        let pass_store = Arc::new(mcp_door::PassStore::new(mcp_port));
        let mcp_app = Router::new().route(
            "/mcp",
            axum::routing::post({
                let store = Arc::clone(&pass_store);
                let mcp_state = Arc::clone(&state);
                move |headers: HeaderMap, body: String| {
                    let store = Arc::clone(&store);
                    let mcp_state = Arc::clone(&mcp_state);
                    async move {
                        let auth = headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok());
                        if store.validate(auth).is_none() {
                            return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
                        }
                        let req: Value = match serde_json::from_str(&body) {
                            Ok(v) => v,
                            Err(_) => {
                                return (StatusCode::BAD_REQUEST, "Invalid JSON").into_response();
                            }
                        };
                        let meta = mcp_door::RequestMeta {
                            protocol_version: headers
                                .get("mcp-protocol-version")
                                .and_then(|v| v.to_str().ok()),
                            mcp_method: headers
                                .get("mcp-method")
                                .and_then(|v| v.to_str().ok()),
                            mcp_name: headers
                                .get("mcp-name")
                                .and_then(|v| v.to_str().ok()),
                        };
                        let doors: Vec<mcp_door::DoorInfo> = {
                            let rt = mcp_state.api.lock().await;
                            db::kv_get(&rt.db, "connections")
                                .ok()
                                .flatten()
                                .and_then(|v| v.as_array().cloned())
                                .unwrap_or_default()
                                .into_iter()
                                .filter_map(|c| {
                                    let slug = c
                                        .get("slug")
                                        .or_else(|| c.get("id"))
                                        .and_then(Value::as_str)?
                                        .to_owned();
                                    let label = c
                                        .get("label")
                                        .or_else(|| c.get("name"))
                                        .and_then(Value::as_str)
                                        .unwrap_or(&slug)
                                        .to_owned();
                                    Some(mcp_door::DoorInfo { slug, label })
                                })
                                .collect()
                        };
                        match mcp_door::dispatch_rpc(&req, meta, &doors, env!("CARGO_PKG_VERSION")) {
                            mcp_door::DispatchOutcome::Accepted => {
                                StatusCode::ACCEPTED.into_response()
                            }
                            mcp_door::DispatchOutcome::Json { status, body } => (
                                StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
                                [(header::CONTENT_TYPE, "application/json")],
                                body.to_string(),
                            )
                                .into_response(),
                            mcp_door::DispatchOutcome::ToolCallStream { id, params, .. } => {
                                let tool = params.get("name").and_then(Value::as_str).unwrap_or("");
                                let mut stream = String::new();
                                stream.push_str(mcp_door::sse_open());
                                stream.push_str(mcp_door::sse_waiting());
                                let reply = if matches!(tool, "baton_doors" | "list_doors") {
                                    let list: Vec<Value> = doors
                                        .iter()
                                        .map(|d| json!({"slug": d.slug, "label": d.label}))
                                        .collect();
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": {
                                            "content": [{
                                                "type": "text",
                                                "text": serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()),
                                            }]
                                        }
                                    })
                                } else {
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "error": {
                                            "code": -32000,
                                            "message": format!("No live door connection available for tool '{tool}'"),
                                        }
                                    })
                                };
                                stream.push_str(&mcp_door::sse_message(&reply));
                                (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "text/event-stream"),
                                        (header::CACHE_CONTROL, "no-cache"),
                                    ],
                                    stream,
                                )
                                    .into_response()
                            }
                        }
                    }
                }
            }),
        );
        if let Ok(mcp_listener) = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], mcp_port))).await {
            tokio::spawn(async move {
                let _ = axum::serve(mcp_listener, mcp_app).await;
            });
        }
    }

    // Optional Tailscale Serve phone gateway listener (BATON_GATE_PORT).
    if let Some(gate_port) = env::var("BATON_GATE_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p > 0)
    {
        let gate_state = Arc::new(gateway::GatewayState::new(gateway::GatewayConfig {
            wanted: env::var("BATON_GATE_WANTED").ok().as_deref() == Some("1"),
            port: gate_port,
            net: gateway::NetIdentity {
                name: env::var("BATON_GATE_HOST").unwrap_or_default(),
                login: env::var("BATON_GATE_LOGIN").unwrap_or_default(),
            },
        }));
        let gate_app = Router::new()
            .route(
                "/pair",
                axum::routing::post({
                    let gs = Arc::clone(&gate_state);
                    let app_state = Arc::clone(&state);
                    move |headers: HeaderMap, uri: axum::http::Uri, body: String| {
                        let gs = Arc::clone(&gs);
                        let app_state = Arc::clone(&app_state);
                        async move {
                            if let Some(resp) = gs.refuse(&headers, &uri) {
                                return resp;
                            }
                            let Ok(payload) = serde_json::from_str::<Value>(&body) else {
                                return (StatusCode::BAD_REQUEST, "Invalid JSON").into_response();
                            };
                            let code = payload.get("code").and_then(Value::as_str).unwrap_or("");
                            let name = payload.get("name").and_then(Value::as_str).unwrap_or("Phone");
                            let redeemed = {
                                let rt = app_state.api.lock().await;
                                devices::redeem(&rt.db, code, name)
                            };
                            let Some(r) = redeemed else {
                                return (StatusCode::UNAUTHORIZED, "Invalid or expired code").into_response();
                            };
                            let mut resp = (
                                StatusCode::OK,
                                [(header::CONTENT_TYPE, "application/json")],
                                serde_json::to_string(&r.device).unwrap_or_else(|_| "{}".into()),
                            )
                                .into_response();
                            if let Ok(cookie) = axum::http::HeaderValue::from_str(
                                &gateway::GatewayState::build_set_cookie(&r.cookie, 90 * 86_400),
                            ) {
                                resp.headers_mut().insert(header::SET_COOKIE, cookie);
                            }
                            resp
                        }
                    }
                }),
            )
            .route(
                "/ws",
                get({
                    let gs = Arc::clone(&gate_state);
                    let app_state = Arc::clone(&state);
                    move |headers: HeaderMap, uri: axum::http::Uri, ws: WebSocketUpgrade| {
                        let gs = Arc::clone(&gs);
                        let app_state = Arc::clone(&app_state);
                        async move {
                            if let Some(resp) = gs.refuse(&headers, &uri) {
                                return resp;
                            }
                            let cookie = gateway::GatewayState::cookie_of(&headers);
                            let dev = {
                                let rt = app_state.api.lock().await;
                                devices::authenticate(&rt.db, cookie.as_deref())
                            };
                            let Some(device) = dev else {
                                return (StatusCode::UNAUTHORIZED, "Pairing required").into_response();
                            };
                            let view_only = device.scope == devices::Scope::View;
                            let dev_id = device.id;
                            ws.on_upgrade(move |socket| async move {
                                handle_socket(
                                    socket,
                                    app_state,
                                    api::ClientKind::Phone,
                                    view_only,
                                    Some(dev_id),
                                )
                                .await;
                            })
                            .into_response()
                        }
                    }
                }),
            )
            .fallback({
                let gs = Arc::clone(&gate_state);
                let app_state = Arc::clone(&state);
                move |headers: HeaderMap, uri: axum::http::Uri| {
                    let gs = Arc::clone(&gs);
                    let app_state = Arc::clone(&app_state);
                    async move {
                        if let Some(resp) = gs.refuse(&headers, &uri) {
                            return resp;
                        }
                        let cookie = gateway::GatewayState::cookie_of(&headers);
                        let dev = {
                            let rt = app_state.api.lock().await;
                            devices::authenticate(&rt.db, cookie.as_deref())
                        };
                        if dev.is_none() {
                            return (StatusCode::UNAUTHORIZED, "Pairing required").into_response();
                        }
                        (StatusCode::OK, "Baton phone gateway").into_response()
                    }
                }
            });
        if let Ok(gate_listener) = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], gate_port))).await {
            tokio::spawn(async move {
                let _ = axum::serve(gate_listener, gate_app).await;
            });
        }
    }

    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE sessions(uid TEXT PRIMARY KEY, account TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT, title TEXT, preview TEXT, model TEXT, effort TEXT, created INTEGER, updated INTEGER, turns INTEGER, tools INTEGER, tokIn INTEGER, tokOut INTEGER, cost REAL);
            CREATE TABLE meta(uid TEXT PRIMARY KEY, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, readAt INTEGER DEFAULT 0, title TEXT, note TEXT, conf TEXT);
            CREATE VIRTUAL TABLE fts USING fts5(text, tokenize='unicode61 remove_diacritics 2');
            CREATE TABLE ftsmap(rowid INTEGER PRIMARY KEY, uid TEXT, item TEXT, role TEXT, ts INTEGER);
            INSERT INTO sessions VALUES('pi:1','pi','1','/home/u/proj','Rust port','building fts5','m','high',1,100,2,1,50,25,NULL);
            INSERT INTO fts(rowid, text) VALUES(1, 'refactoring baton core server to rust with fts5');
            INSERT INTO ftsmap VALUES(1, 'pi:1', 'm1', 'user', 100);
            ",
        )
        .unwrap();
        conn
    }

    #[test]
    fn constant_time_eq_works() {
        assert!(eq_ct("secret123", "secret123"));
        assert!(!eq_ct("secret123", "secret124"));
        assert!(!eq_ct("short", "longer"));
    }

    #[test]
    fn safe_join_blocks_traversal() {
        assert!(safe_join(FsPath::new("/tmp"), "/../etc/passwd").is_none());
        assert!(safe_join(FsPath::new("/tmp"), "a/../../etc/passwd").is_none());
    }

    #[test]
    fn fts_search_and_summary_work() {
        let conn = mem_db();
        let sum = usage_summary(&conn);
        assert_eq!(sum["total"], 1);
        assert_eq!(sum["byAccount"]["pi"], 1);
        let hits = search_fts(&conn, "rust fts5", 10);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["uid"], "pi:1");
        let list = list_sessions(&conn, 10);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["project"], "proj");
    }

    #[test]
    fn bar_distinguishes_stopped_and_running() {
        assert_eq!(bar(None, 3), json!({
            "text": "Baton off", "class": "off", "tooltip": "Baton (stopped)\n3 indexed sessions"
        }));
        assert_eq!(bar(Some(42), 0), json!({
            "text": "Baton 0", "class": "ok", "tooltip": "Baton (pid 42)\n0 indexed sessions"
        }));
        let q = vec![
            ("claude-1".to_string(), "5h".to_string(), 42.0),
            ("claude-1".to_string(), "week".to_string(), 78.0),
            ("codex".to_string(), "5h".to_string(), 15.0),
        ];
        let warn = bar_with_quotas(Some(9), 12, &q);
        assert_eq!(warn["class"], "warn");
        assert_eq!(warn["text"], "Baton · claude-1 78% · codex 15%");
        assert!(warn["tooltip"].as_str().unwrap().contains("claude-1 (week): 78%"));

        let q_bad = vec![("codex".to_string(), "5h".to_string(), 95.0)];
        assert_eq!(bar_with_quotas(Some(9), 12, &q_bad)["class"], "bad");
    }

    #[test]
    fn systems_requires_well_formed_monitor_rows() {
        let rows = json!([{"id":"mem","state":"info","group":"This Machine","label":"Available","value":"Unknown"}]);
        assert_eq!(parse_monitors(rows.to_string().as_bytes()), Some(rows));
        for bad in [b"[".as_slice(), br#"{}"#, br#"[null]"#, br#"[{"id":"disk","state":"ok"}]"#] {
            assert_eq!(parse_monitors(bad), None);
        }
    }

    #[test]
    fn systems_only_selects_private_executable_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = env::temp_dir().join(format!("baton-sys-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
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
        assert_eq!(trusted_sys(&dir, &dir), Some(bin));
        fs::remove_file(&sibling).unwrap();
        fs::copy(local.join("baton-sys"), &sibling).unwrap();
        assert_eq!(trusted_sys(&dir, &dir), Some(sibling));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn fts_terms_are_literals() {
        assert_eq!(sanitize_fts_query("  \n "), "");
        assert_eq!(sanitize_fts_query("a\0OR  b"), r#""a" "OR" "b""#);
        assert_eq!(sanitize_fts_query("a\"b *"), r#""a""b" "*""#);
        let db = mem_db();
        assert!(search_fts(&db, "rust OR missing", 10).is_empty());
        assert_eq!(search_fts(&db, "rust\0fts5", 10).len(), 1);
    }
}
