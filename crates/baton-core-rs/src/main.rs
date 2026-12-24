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
        if let Ok(c) = HeaderValue::from_str(&format!("baton={}; Path=/; HttpOnly; SameSite=Strict", state.token)) {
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
    ws.on_upgrade(handle_socket)
}

async fn handle_socket(mut socket: WebSocket) {
    while let Some(Ok(msg)) = socket.recv().await {
        let Message::Text(txt) = msg else {
            continue;
        };
        let Ok(req) = serde_json::from_str::<Value>(&txt) else {
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("m").and_then(|v| v.as_str()).unwrap_or("");
        let reply = match method {
            "hello" => json!({ "id": id, "r": { "version": env!("CARGO_PKG_VERSION"), "runtime": "rust" } }),
            "status" => json!({ "id": id, "r": { "working": [], "armed": 0, "timers": 0, "watches": 0, "terms": 0, "phones": false } }),
            _ => json!({ "id": id, "e": format!("Method '{method}' not yet migrated to baton-core-rs") }),
        };
        if socket.send(Message::Text(reply.to_string())).await.is_err() {
            break;
        }
    }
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
    if args.first().map(String::as_str) == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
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
}
