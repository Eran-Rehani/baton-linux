//! Loopback HTTP/WebSocket door for the Mac window, mirroring `core/server.ts`.
//!
//! Only this Mac, only with the token of this start. Host and Origin are
//! checked before authentication; the token arrives in `?t=`, `x-baton-token`
//! or the `baton` cookie and is compared in constant time. Static files are
//! served from the UI folder without allowing traversal, with CSP and the
//! shared security headers, and `/index.html` plants the HttpOnly cookie.

use axum::body::Body;
use axum::extract::ws::{WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use std::collections::HashMap;
use std::env;
use std::fmt::Display;
use std::fs;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use subtle::ConstantTimeEq;

/// The loopback host every request must name.
pub const LOOPBACK_HOST: &str = "127.0.0.1";

/// Length of a generated token and its lowercase base32 alphabet (`rid(40)`).
pub const TOKEN_LEN: usize = 40;
const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// HTTP idle timeout in seconds, matching Bun's `idleTimeout`.
pub const HTTP_IDLE_TIMEOUT_SECS: u64 = 120;
/// WebSocket idle timeout in seconds, matching `core/server.ts`.
pub const WS_IDLE_TIMEOUT_SECS: u64 = 240;
/// Largest accepted HTTP request body (40 MiB).
pub const MAX_BODY_BYTES: usize = 40 << 20;
/// Largest accepted WebSocket payload (8 MiB).
pub const MAX_WS_PAYLOAD_BYTES: usize = 8 << 20;

/// Content-Security-Policy of the interface, identical to `core/server.ts`.
pub const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Headers attached to responses carrying app content or errors.
pub const SAFE: [(&str, &str); 3] = [
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "no-referrer"),
    ("cache-control", "no-store"),
];

/// MIME types of the interface assets (`TYPES` in `core/server.ts`).
pub fn mime_for(path: &Path) -> &'static str {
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

/// Constant-time comparison of the presented token with the expected one.
pub fn eq_ct(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

/// Generates a 40-character lowercase base32 token from OS randomness.
pub fn generate_token() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; TOKEN_LEN];
    getrandom::getrandom(&mut bytes)?;
    Ok(bytes
        .iter()
        .map(|b| BASE32[(b & 31) as usize] as char)
        .collect())
}

/// `BATON_TOKEN` when set and non-empty, otherwise a fresh token (`rid(40)`).
pub fn resolve_token() -> Result<String, std::io::Error> {
    if let Ok(token) = env::var("BATON_TOKEN") {
        if !token.is_empty() {
            return Ok(token);
        }
    }
    generate_token().map_err(|e| std::io::Error::other(format!("OS randomness unavailable: {e}")))
}

/// The interface folder: `BATON_UI`, then the packaging locations and `dist/ui`.
pub fn find_ui_dir() -> PathBuf {
    if let Ok(p) = env::var("BATON_UI") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let mut candidates = Vec::new();
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Matches join(process.execPath, "../../Resources/ui") and
            // join(process.execPath, "../../share/baton/ui") in server.ts.
            candidates.push(dir.join("../Resources/ui"));
            candidates.push(dir.join("../share/baton/ui"));
            candidates.push(dir.join("../dist/ui"));
        }
    }
    candidates.push(PathBuf::from("dist/ui"));
    candidates
        .into_iter()
        .find(|p| p.is_dir())
        .unwrap_or_default()
}

/// State of the loopback door: token, UI folder and bound port.
#[derive(Debug, Clone)]
pub struct ServerState {
    pub token: String,
    pub ui_dir: PathBuf,
    pub port: u16,
}

impl ServerState {
    pub fn new(token: impl Into<String>, ui_dir: impl Into<PathBuf>, port: u16) -> Self {
        Self {
            token: token.into(),
            ui_dir: ui_dir.into(),
            port,
        }
    }

    /// Builds the state from the environment and a bound port.
    pub fn from_env(port: u16) -> Result<Self, std::io::Error> {
        Ok(Self {
            token: resolve_token()?,
            ui_dir: find_ui_dir(),
            port,
        })
    }

    /// Exact `Host` value required for this port.
    pub fn host(&self) -> String {
        format!("{LOOPBACK_HOST}:{}", self.port)
    }

    /// Exact `Origin` value allowed for this port.
    pub fn origin(&self) -> String {
        format!("http://{LOOPBACK_HOST}:{}", self.port)
    }

    /// `Set-Cookie` value planted by `/index.html`.
    pub fn cookie_header(&self) -> String {
        set_cookie(&self.token)
    }

    pub fn host_ok(&self, headers: &HeaderMap) -> bool {
        host_ok(self, headers)
    }

    pub fn origin_ok(&self, headers: &HeaderMap) -> bool {
        origin_ok(self, headers)
    }

    pub fn authorized(&self, headers: &HeaderMap, query: &HashMap<String, String>) -> bool {
        authorized(self, headers, query)
    }

    /// Serves an asset from this state's UI folder.
    pub fn asset(&self, path: &str) -> Response {
        asset(&self.ui_dir, path, Some(&self.token))
    }
}

/// `baton={token}; Path=/; HttpOnly; SameSite=Strict`.
pub fn set_cookie(token: &str) -> String {
    format!("baton={token}; Path=/; HttpOnly; SameSite=Strict")
}

/// Adds the shared no-store/nosniff/no-referrer headers (`SAFE`).
pub fn apply_safe_headers(headers: &mut HeaderMap) {
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
}

fn text_response_with(status: StatusCode, body: &str, safe: bool) -> Response {
    let mut resp = Response::new(Body::from(body.to_string()));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    if safe {
        apply_safe_headers(resp.headers_mut());
    }
    resp
}

/// Plain-text response without extra security headers.
pub fn text_response(status: StatusCode, body: &str) -> Response {
    text_response_with(status, body, false)
}

/// Plain-text response carrying `SAFE` headers.
pub fn safe_text_response(status: StatusCode, body: &str) -> Response {
    text_response_with(status, body, true)
}

/// `PLAIN.error`: logs the fault and answers 500 with a generic message.
pub fn internal_error(error: impl Display) -> Response {
    eprintln!("http: {error}");
    safe_text_response(StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong")
}

/// Extracts the `baton=...` cookie value, matching `(?:^|;\s*)baton=([a-z2-7]+)`.
pub fn extract_cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let part = part.trim_start();
        if let Some(rest) = part.strip_prefix("baton=") {
            let token: String = rest
                .chars()
                .take_while(|c| matches!(c, 'a'..='z' | '2'..='7'))
                .collect();
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    None
}

/// Token presented with a request: `?t=`, then `x-baton-token`, then cookie.
pub fn request_token(headers: &HeaderMap, query: &HashMap<String, String>) -> Option<String> {
    let from_query = query.get("t").map(String::as_str).filter(|s| !s.is_empty());
    let from_header = headers
        .get("x-baton-token")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty());
    from_query
        .map(str::to_owned)
        .or_else(|| from_header.map(str::to_owned))
        .or_else(|| extract_cookie_token(headers))
}

/// True when the token is present and equals the configured token in constant time.
pub fn token_ok(state: &ServerState, headers: &HeaderMap, query: &HashMap<String, String>) -> bool {
    let Some(given) = request_token(headers, query) else {
        return false;
    };
    !state.token.is_empty() && eq_ct(&given, &state.token)
}

/// True when `Host` is exactly `127.0.0.1:{port}` (blocks DNS rebinding).
pub fn host_ok(state: &ServerState, headers: &HeaderMap) -> bool {
    let expected = state.host();
    headers
        .get(header::HOST)
        .map(|h| h.as_bytes() == expected.as_bytes())
        .unwrap_or(false)
}

/// True when `Origin` is absent or exactly `http://127.0.0.1:{port}`.
pub fn origin_ok(state: &ServerState, headers: &HeaderMap) -> bool {
    match headers.get(header::ORIGIN) {
        None => true,
        Some(origin) => {
            let expected = state.origin();
            origin.as_bytes() == expected.as_bytes()
        }
    }
}

/// Host/Origin gate: 421 for a wrong host, 403 for a wrong origin.
pub fn gate_request(state: &ServerState, headers: &HeaderMap) -> Result<(), Response> {
    if !host_ok(state, headers) {
        return Err(text_response(StatusCode::MISDIRECTED_REQUEST, "Wrong host"));
    }
    if !origin_ok(state, headers) {
        return Err(text_response(StatusCode::FORBIDDEN, "Forbidden"));
    }
    Ok(())
}

/// Full pre-handler gate: Host (421), Origin (403), token (401).
pub fn check_request(
    state: &ServerState,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<(), Response> {
    gate_request(state, headers)?;
    if !token_ok(state, headers, query) {
        return Err(text_response(
            StatusCode::UNAUTHORIZED,
            "Open Baton from the app.",
        ));
    }
    Ok(())
}

/// Host, Origin and token in one predicate (as in the existing core port).
pub fn authorized(state: &ServerState, headers: &HeaderMap, query: &HashMap<String, String>) -> bool {
    check_request(state, headers, query).is_ok()
}

/// Asset pathname syntax from `core/server.ts`:
/// `^(\/[\w-][\w.-]*)+$`. Rejects hidden segments, empty segments and dots-only names.
pub fn valid_asset_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    rest.split('/').all(|seg| {
        let bytes = seg.as_bytes();
        !bytes.is_empty()
            && (bytes[0].is_ascii_alphanumeric() || matches!(bytes[0], b'_' | b'-'))
            && bytes
                .iter()
                .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    })
}

/// Resolves `rel` under `root`; any non-normal component, missing file or
/// symlink escape yields `None`. The returned path is canonical.
pub fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel_path = Path::new(rel.trim_start_matches('/'));
    if rel_path
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let full = root.join(rel_path);
    let file = full.canonicalize().ok()?;
    (file.starts_with(&root) && file.is_file()).then_some(file)
}

/// Serves one interface asset from `ui_dir`, mirroring `asset()` in server.ts.
/// `/` maps to `/index.html`; `/index.html` plants the `baton` HttpOnly cookie.
pub fn asset(ui_dir: &Path, url_path: &str, token: Option<&str>) -> Response {
    let req_path = if url_path == "/" {
        "/index.html"
    } else {
        url_path
    };
    if ui_dir.as_os_str().is_empty() || !valid_asset_path(req_path) {
        return safe_text_response(StatusCode::NOT_FOUND, "Not found");
    }
    let Some(file) = safe_join(ui_dir, req_path) else {
        return safe_text_response(StatusCode::NOT_FOUND, "Not found");
    };
    let Ok(bytes) = fs::read(&file) else {
        return safe_text_response(StatusCode::NOT_FOUND, "Not found");
    };
    let mut resp = Response::new(Body::from(bytes));
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(mime_for(&file)),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    apply_safe_headers(headers);
    if req_path == "/index.html" {
        if let Some(token) = token {
            if !token.is_empty() {
                if let Ok(cookie) = HeaderValue::from_str(&set_cookie(token)) {
                    headers.insert(header::SET_COOKIE, cookie);
                }
            }
        }
    }
    resp
}

/// Axum fallback handler for interface assets (GET after the request gate).
pub async fn handle_asset(
    State(state): State<Arc<ServerState>>,
    method: Method,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
) -> Response {
    if let Err(resp) = check_request(&state, &headers, &query) {
        return resp;
    }
    if method != Method::GET {
        return text_response(StatusCode::NOT_FOUND, "Not found");
    }
    asset(&state.ui_dir, uri.path(), Some(&state.token))
}

/// Authenticates an upgrade before calling `WebSocketUpgrade::on_upgrade`,
/// mirroring the `/ws` branch of `core/server.ts`.
pub fn ws_upgrade<F, Fut>(
    state: Arc<ServerState>,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
    ws: WebSocketUpgrade,
    on_socket: F,
) -> Response
where
    F: FnOnce(WebSocket, Arc<ServerState>) -> Fut + Send + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    if let Err(resp) = check_request(&state, headers, query) {
        return resp;
    }
    ws.on_upgrade(move |socket| on_socket(socket, state))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT_TMP: AtomicUsize = AtomicUsize::new(1);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let n = NEXT_TMP.fetch_add(1, Ordering::SeqCst);
            let path = env::temp_dir().join(format!(
                "baton-server-test-{}-{tag}-{n}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (k, v) in pairs {
            map.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        map
    }

    fn query(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    fn state(token: &str, ui_dir: &Path) -> ServerState {
        ServerState::new(token, ui_dir, 5555)
    }

    async fn body_text(resp: Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[test]
    fn generated_token_is_40_char_base32() {
        let a = generate_token().unwrap();
        let b = generate_token().unwrap();
        assert_eq!(a.len(), TOKEN_LEN);
        assert!(a.bytes().all(|c| matches!(c, b'a'..=b'z' | b'2'..=b'7')));
        assert_ne!(a, b);
    }

    #[test]
    fn constant_time_eq_works() {
        assert!(eq_ct("secret123", "secret123"));
        assert!(eq_ct("", ""));
        assert!(!eq_ct("secret123", "secret124"));
        assert!(!eq_ct("short", "longer"));
    }

    #[test]
    fn mime_types_match_interface_table() {
        let cases = [
            ("index.html", "text/html; charset=utf-8"),
            ("app.js", "text/javascript; charset=utf-8"),
            ("style.css", "text/css; charset=utf-8"),
            ("font.woff2", "font/woff2"),
            ("logo.svg", "image/svg+xml"),
            ("icon.png", "image/png"),
            ("site.webmanifest", "application/manifest+json"),
            ("data.json", "application/octet-stream"),
            ("README", "application/octet-stream"),
        ];
        for (name, expected) in cases {
            assert_eq!(mime_for(Path::new(name)), expected, "{name}");
        }
    }

    #[test]
    fn cookie_token_matches_only_baton_cookie() {
        assert_eq!(
            extract_cookie_token(&headers(&[("cookie", "a=1; baton=abcdef; z=2")])),
            Some("abcdef".to_string())
        );
        assert_eq!(
            extract_cookie_token(&headers(&[("cookie", "baton=abc2def")])),
            Some("abc2def".to_string())
        );
        // Regex stops at the first non-base32 character.
        assert_eq!(
            extract_cookie_token(&headers(&[("cookie", "baton=abc-DEF")])),
            Some("abc".to_string())
        );
        // Only a cookie named exactly `baton` counts.
        assert_eq!(
            extract_cookie_token(&headers(&[("cookie", "notbaton=abcdef")])),
            None
        );
        assert_eq!(
            extract_cookie_token(&headers(&[("cookie", "other=baton=abcdef")])),
            None
        );
        assert_eq!(extract_cookie_token(&headers(&[("cookie", "baton=")])), None);
        assert_eq!(extract_cookie_token(&headers(&[])), None);
    }

    #[test]
    fn request_token_prefers_query_then_header_then_cookie() {
        let h = headers(&[
            ("x-baton-token", "header-token"),
            ("cookie", "baton=cookietoken"),
        ]);
        assert_eq!(
            request_token(&h, &query(&[("t", "query-token")])),
            Some("query-token".to_string())
        );
        // Empty query value is falsy and falls through.
        assert_eq!(
            request_token(&h, &query(&[("t", "")])),
            Some("header-token".to_string())
        );
        assert_eq!(
            request_token(&headers(&[("cookie", "baton=cookietoken")]), &query(&[])),
            Some("cookietoken".to_string())
        );
        assert_eq!(request_token(&headers(&[]), &query(&[])), None);
    }

    #[test]
    fn host_and_origin_must_match_loopback_port() {
        let st = state("secret", Path::new("/tmp"));
        let good = headers(&[
            ("host", "127.0.0.1:5555"),
            ("origin", "http://127.0.0.1:5555"),
        ]);
        assert!(host_ok(&st, &good));
        assert!(origin_ok(&st, &good));

        for bad_host in [
            "127.0.0.1",
            "127.0.0.1:5556",
            "localhost:5555",
            "evil.example:5555",
        ] {
            assert!(!host_ok(&st, &headers(&[("host", bad_host)])), "{bad_host}");
        }
        assert!(!host_ok(&st, &headers(&[])));

        assert!(origin_ok(&st, &headers(&[])));
        for bad_origin in [
            "http://127.0.0.1:5556",
            "https://127.0.0.1:5555",
            "http://localhost:5555",
            "null",
        ] {
            assert!(
                !origin_ok(&st, &headers(&[("origin", bad_origin)])),
                "{bad_origin}"
            );
        }
    }

    #[tokio::test]
    async fn check_request_orders_host_origin_and_token() {
        let st = state("secret", Path::new("/tmp"));
        let good_host = ("host", "127.0.0.1:5555");

        let wrong_host = check_request(
            &st,
            &headers(&[("host", "evil.example:5555"), ("origin", "http://evil.example:5555")]),
            &query(&[("t", "secret")]),
        )
        .unwrap_err();
        assert_eq!(wrong_host.status(), StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(body_text(wrong_host).await, "Wrong host");

        let wrong_origin = check_request(
            &st,
            &headers(&[good_host, ("origin", "http://evil.example:5555")]),
            &query(&[("t", "secret")]),
        )
        .unwrap_err();
        assert_eq!(wrong_origin.status(), StatusCode::FORBIDDEN);

        let wrong_token = check_request(
            &st,
            &headers(&[good_host]),
            &query(&[("t", "wrong")]),
        )
        .unwrap_err();
        assert_eq!(wrong_token.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(body_text(wrong_token).await, "Open Baton from the app.");

        let no_token = check_request(&st, &headers(&[good_host]), &query(&[])).unwrap_err();
        assert_eq!(no_token.status(), StatusCode::UNAUTHORIZED);

        assert!(check_request(&st, &headers(&[good_host]), &query(&[("t", "secret")])).is_ok());
    }

    #[test]
    fn authorized_accepts_each_token_transport() {
        let st = state("secret", Path::new("/tmp"));
        let host = ("host", "127.0.0.1:5555");

        assert!(authorized(&st, &headers(&[host]), &query(&[("t", "secret")])));
        assert!(authorized(
            &st,
            &headers(&[host, ("x-baton-token", "secret")]),
            &query(&[])
        ));
        assert!(authorized(
            &st,
            &headers(&[host, ("cookie", "a=1; baton=secret")]),
            &query(&[])
        ));
        assert!(authorized(
            &st,
            &headers(&[host, ("origin", "http://127.0.0.1:5555")]),
            &query(&[("t", "secret")])
        ));
        assert!(!authorized(&st, &headers(&[host]), &query(&[("t", "nope")])));
        assert!(!authorized(
            &st,
            &headers(&[("host", "127.0.0.1:5555"), ("origin", "https://127.0.0.1:5555")]),
            &query(&[("t", "secret")])
        ));
    }

    #[test]
    fn empty_configured_token_never_authorizes() {
        let st = state("", Path::new("/tmp"));
        let h = headers(&[("host", "127.0.0.1:5555")]);
        assert!(!authorized(&st, &h, &query(&[])));
        assert!(!authorized(&st, &h, &query(&[("t", "")])));
        assert!(!authorized(
            &st,
            &headers(&[("host", "127.0.0.1:5555"), ("x-baton-token", "")]),
            &query(&[])
        ));
    }

    #[test]
    fn asset_path_validation_rejects_traversal_and_hidden_names() {
        for good in ["/index.html", "/app.js", "/assets/app-1.2.min.js", "/_a/b_c.png"] {
            assert!(valid_asset_path(good), "{good}");
        }
        for bad in [
            "",
            "/",
            "index.html",
            "//app.js",
            "/app.js/",
            "/../etc/passwd",
            "/assets/../../secret",
            "/.env",
            "/assets/.hidden",
            "/assets//app.js",
            "/a b.js",
            "/a%2e%2e/b",
            "/a\\b.js",
            "/a?b.js",
        ] {
            assert!(!valid_asset_path(bad), "{bad}");
        }
    }

    #[test]
    fn safe_join_blocks_traversal_and_symlink_escape() {
        let root = TempDir::new("safe-join");
        let outside = TempDir::new("outside");
        fs::create_dir_all(root.path().join("assets")).unwrap();
        fs::write(root.path().join("index.html"), "hello").unwrap();
        fs::write(root.path().join("assets/app.js"), "console.log(1)").unwrap();
        fs::write(outside.path().join("secret.txt"), "secret").unwrap();

        assert_eq!(
            safe_join(root.path(), "/index.html"),
            Some(root.path().canonicalize().unwrap().join("index.html"))
        );
        assert!(safe_join(root.path(), "/assets/app.js").is_some());

        assert!(safe_join(root.path(), "/../etc/passwd").is_none());
        assert!(safe_join(root.path(), "/assets/../../secret.txt").is_none());
        assert!(safe_join(root.path(), "/assets").is_none());
        assert!(safe_join(root.path(), "/missing.html").is_none());
        assert!(safe_join(root.path(), "/.hidden").is_none());
        assert!(safe_join(Path::new("/does-not-exist"), "/index.html").is_none());

        symlink(
            outside.path().join("secret.txt"),
            root.path().join("leak.txt"),
        )
        .unwrap();
        assert!(safe_join(root.path(), "/leak.txt").is_none());
    }

    #[tokio::test]
    async fn asset_serves_files_with_csp_safe_headers_and_cookie() {
        let ui = TempDir::new("ui");
        fs::write(ui.path().join("index.html"), "<!doctype html>").unwrap();
        fs::write(ui.path().join("app.js"), "console.log(1)").unwrap();
        fs::write(ui.path().join(".env"), "SECRET=1").unwrap();
        let st = state("secret", ui.path());

        let index = asset(&st.ui_dir, "/", Some(&st.token));
        assert_eq!(index.status(), StatusCode::OK);
        assert_eq!(
            index.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            index.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            CSP
        );
        assert_eq!(
            index.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(
            index.headers().get("referrer-policy").unwrap(),
            "no-referrer"
        );
        assert_eq!(index.headers().get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(
            index.headers().get(header::SET_COOKIE).unwrap(),
            "baton=secret; Path=/; HttpOnly; SameSite=Strict"
        );
        assert_eq!(body_text(index).await, "<!doctype html>");

        let js = asset(&st.ui_dir, "/app.js", Some(&st.token));
        assert_eq!(js.status(), StatusCode::OK);
        assert_eq!(
            js.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/javascript; charset=utf-8"
        );
        assert!(js.headers().get(header::SET_COOKIE).is_none());
        assert_eq!(body_text(js).await, "console.log(1)");

        for bad in ["/missing.html", "/.env", "/../outside", "/app.js/"] {
            let resp = asset(&st.ui_dir, bad, Some(&st.token));
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{bad}");
            assert_eq!(
                resp.headers().get("x-content-type-options").unwrap(),
                "nosniff",
                "{bad}"
            );
            assert!(resp.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
            assert_eq!(body_text(resp).await, "Not found");
        }

        let no_dir = asset(Path::new(""), "/index.html", Some("secret"));
        assert_eq!(no_dir.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn handle_asset_gates_then_serves_only_get() {
        let ui = TempDir::new("handler");
        fs::write(ui.path().join("index.html"), "ok").unwrap();
        let st = Arc::new(state("secret", ui.path()));

        let auth_fail = handle_asset(
            State(st.clone()),
            Method::GET,
            headers(&[("host", "127.0.0.1:5555")]),
            Query(query(&[])),
            "/".parse().unwrap(),
        )
        .await;
        assert_eq!(auth_fail.status(), StatusCode::UNAUTHORIZED);

        let post = handle_asset(
            State(st.clone()),
            Method::POST,
            headers(&[("host", "127.0.0.1:5555")]),
            Query(query(&[("t", "secret")])),
            "/".parse().unwrap(),
        )
        .await;
        assert_eq!(post.status(), StatusCode::NOT_FOUND);

        let ok = handle_asset(
            State(st.clone()),
            Method::GET,
            headers(&[("host", "127.0.0.1:5555")]),
            Query(query(&[("t", "secret")])),
            "/".parse().unwrap(),
        )
        .await;
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(body_text(ok).await, "ok");
    }

    #[tokio::test]
    async fn internal_error_is_generic_and_safe() {
        let resp = internal_error("boom with secret detail");
        assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            resp.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(resp.headers().get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(body_text(resp).await, "Something went wrong");
    }
}
