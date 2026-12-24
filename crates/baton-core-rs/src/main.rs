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
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::Arc;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

#[derive(Clone)]
struct AppState {
    token: String,
    ui_dir: PathBuf,
    db_path: PathBuf,
    port: u16,
}

fn eq_ct(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn extract_cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        if let Some(val) = part.trim().strip_prefix("baton=") {
            return Some(val.to_string());
        }
    }
    None
}

fn authorized(state: &AppState, headers: &HeaderMap, query: &HashMap<String, String>) -> bool {
    let host_ok = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|h| h == format!("127.0.0.1:{}", state.port))
        .unwrap_or(false);
    if !host_ok {
        return false;
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if origin != format!("http://127.0.0.1:{}", state.port) {
            return false;
        }
    }
    let given = query
        .get("t")
        .map(String::as_str)
        .or_else(|| headers.get("x-baton-token").and_then(|v| v.to_str().ok()))
        .map(String::from)
        .or_else(|| extract_cookie_token(headers))
        .unwrap_or_default();
    eq_ct(&given, &state.token)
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
    full.is_file().then_some(full)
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
    let _ = conn.busy_timeout(std::time::Duration::from_millis(2000));
    Some(conn)
}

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
    raw.split_whitespace()
        .map(|tok| format!("\"{}\"", tok.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ")
}

fn search_fts(conn: &Connection, query: &str, limit: usize) -> Vec<Value> {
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
    if !authorized(&state, &headers, &query) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(mut socket: WebSocket, state: Arc<AppState>) {
    while let Some(Ok(msg)) = socket.recv().await {
        let Message::Text(txt) = msg else {
            continue;
        };
        let Ok(req) = serde_json::from_str::<Value>(&txt) else {
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("m").and_then(|v| v.as_str()).unwrap_or("");
        let params = req.get("p").cloned().unwrap_or_else(|| json!({}));
        let reply = match method {
            "hello" => json!({ "id": id, "r": { "version": env!("CARGO_PKG_VERSION"), "runtime": "rust" } }),
            "status" => json!({ "id": id, "r": { "working": [], "armed": 0, "timers": 0, "watches": 0, "terms": 0, "phones": false } }),
            "boot" => {
                let (sessions, summary) = match open_ro(&state.db_path) {
                    Some(conn) => (list_sessions(&conn, 500), usage_summary(&conn)),
                    None => (Vec::new(), json!({ "total": 0, "byAccount": {} })),
                };
                let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
                json!({
                    "id": id,
                    "r": {
                        "version": env!("CARGO_PKG_VERSION"),
                        "runtime": "rust",
                        "home": home,
                        "sessions": sessions,
                        "summary": summary,
                        "indexing": false,
                    }
                })
            }
            "search" => {
                let q = params.get("q").and_then(|v| v.as_str()).unwrap_or("");
                let hits = open_ro(&state.db_path)
                    .map(|c| search_fts(&c, q, 50))
                    .unwrap_or_default();
                json!({ "id": id, "r": hits })
            }
            "systems" => {
                let home = env::var("HOME").unwrap_or_else(|_| "/".into());
                let out = std::process::Command::new("baton-sys")
                    .args(["system-status", &home])
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .and_then(|o| serde_json::from_slice::<Value>(&o.stdout).ok())
                    .unwrap_or_else(|| json!([]));
                json!({ "id": id, "r": out })
            }
            _ => json!({ "id": id, "e": format!("Method '{method}' not yet migrated to baton-core-rs") }),
        };
        if socket.send(Message::Text(reply.to_string())).await.is_err() {
            break;
        }
    }
}

fn data_dir() -> PathBuf {
    if let Ok(d) = env::var("BATON_DATA") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    if let Ok(xdg) = env::var("XDG_DATA_HOME") {
        if xdg.starts_with('/') {
            return PathBuf::from(xdg).join("baton");
        }
    }
    PathBuf::from(home).join(".local/share/baton")
}

fn find_ui_dir() -> PathBuf {
    if let Ok(p) = env::var("BATON_UI") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    for cand in [
        PathBuf::from(&home).join(".local/share/baton/ui"),
        PathBuf::from("dist/ui"),
    ] {
        if cand.is_dir() {
            return cand;
        }
    }
    PathBuf::from("dist/ui")
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Some("bar") => {
            let as_json = args.iter().any(|a| a == "--json");
            let dir = data_dir();
            let db = dir.join("baton.db");
            let core_raw = fs::read_to_string(dir.join("core.json")).unwrap_or_default();
            let core: Value = serde_json::from_str(&core_raw).unwrap_or(Value::Null);
            let pid = core.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
            let alive = pid > 0 && FsPath::new(&format!("/proc/{pid}")).exists();
            let sum = open_ro(&db)
                .map(|c| usage_summary(&c))
                .unwrap_or_else(|| json!({ "total": 0, "byAccount": {} }));
            let total = sum.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
            let state = if alive { "ok" } else { "off" };
            let text = if alive {
                format!("Baton {total}")
            } else {
                "Baton off".to_string()
            };
            if as_json {
                let tooltip = format!(
                    "Baton ({})\n{} indexed sessions",
                    if alive { format!("pid {pid}") } else { "stopped".into() },
                    total
                );
                println!("{}", json!({ "text": text, "tooltip": tooltip, "class": state }));
            } else {
                println!("{text}");
            }
            return;
        }
        Some("summary") => {
            let db = data_dir().join("baton.db");
            let out = open_ro(&db)
                .map(|c| usage_summary(&c))
                .unwrap_or_else(|| json!({ "total": 0, "byAccount": {} }));
            println!("{out}");
            return;
        }
        Some("search") => {
            let q = args[1..].join(" ");
            let db = data_dir().join("baton.db");
            let hits = open_ro(&db)
                .map(|c| search_fts(&c, &q, 20))
                .unwrap_or_default();
            println!("{}", serde_json::to_string(&hits).unwrap_or_else(|_| "[]".into()));
            return;
        }
        _ => {}
    }
    let port: u16 = env::var("BATON_PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let token = env::var("BATON_TOKEN").unwrap_or_else(|_| {
        use std::time::{SystemTime, UNIX_EPOCH};
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        format!("rs{n:x}")
    });
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .await
        .expect("bind loopback");
    let bound_port = listener.local_addr().expect("local_addr").port();
    let state = Arc::new(AppState {
        token,
        ui_dir: find_ui_dir(),
        db_path: data_dir().join("baton.db"),
        port: bound_port,
    });
    let app = Router::new()
        .route("/ws", get(handle_ws))
        .fallback(get(handle_asset))
        .with_state(state);
    println!("ready {bound_port}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("serve");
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
}
