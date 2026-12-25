//! Tailscale Serve phone gateway security layer.
//!
//! Mirrors `core/gateway.ts`. Before anything else, `refuse()` rejects requests
//! that do not come through Tailscale Serve from the owner's own account, to the
//! right address, from the page itself. The `__Host-baton` cookie, per-phone
//! upload rate limit and phone CSP header live here too.

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::Response;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Port the door listens on (`BATON_GATE_PORT` in the TS core, default 47615).
pub const PORT: u16 = 47615;

/// Name of the cookie holding a paired phone's secret.
pub const COOKIE: &str = "__Host-baton";

/// Max uploads a paired phone may make per sliding window.
pub const UPLOAD_LIMIT: usize = 30;
/// Upload sliding window, milliseconds.
pub const UPLOAD_WINDOW_MS: i64 = 600_000;

/// Base CSP shared with the Mac UI, hardened for the phone door.
const BASE_CSP: &str =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
     font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; \
     base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// This Mac's Tailscale identity, as last known from `tailscale status --json`.
#[derive(Debug, Clone)]
pub struct NetIdentity {
    pub name: String,
    pub login: String,
}

/// Configuration of the phone door.
#[derive(Clone)]
pub struct GatewayConfig {
    /// Whether the owner switched phone access on.
    pub wanted: bool,
    /// Port the door listens on.
    pub port: u16,
    /// This Mac's Tailscale identity.
    pub net: NetIdentity,
}

/// State of the phone door: config plus per-device upload timestamps.
pub struct GatewayState {
    cfg: GatewayConfig,
    /// Upload timestamps per device id inside the sliding window.
    sent: Mutex<HashMap<String, Vec<i64>>>,
}

impl GatewayState {
    pub fn new(cfg: GatewayConfig) -> Self {
        Self {
            cfg,
            sent: Mutex::new(HashMap::new()),
        }
    }

    /// Pre-auth refusal. Returns `Some(response)` when the request must be
    /// rejected before anything else (also for the pairing screen), `None`
    /// when it may proceed.
    pub fn refuse(&self, headers: &HeaderMap, uri: &Uri) -> Option<Response> {
        if !self.cfg.wanted {
            return Some(text("Off", StatusCode::FORBIDDEN));
        }
        let net = &self.cfg.net;
        let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
        if net.name.is_empty() || !host.is_some_and(|h| h.eq_ignore_ascii_case(net.name.as_str())) {
            return Some(text("Wrong address", StatusCode::MISDIRECTED_REQUEST)); // also blocks DNS rebinding
        }
        if headers.contains_key(header::HeaderName::from_static("tailscale-funnel-request")) {
            return Some(text("Not from the internet", StatusCode::FORBIDDEN));
        }
        let login = headers
            .get(header::HeaderName::from_static("tailscale-user-login"))
            .and_then(|v| v.to_str().ok());
        if net.login.is_empty() || login != Some(net.login.as_str()) {
            return Some(text("This Baton belongs to someone else", StatusCode::FORBIDDEN));
        }
        if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
            if origin != format!("https://{}", net.name) {
                return Some(text("Forbidden", StatusCode::FORBIDDEN));
            }
        }
        if let Some(site) = headers
            .get(header::HeaderName::from_static("sec-fetch-site"))
            .and_then(|v| v.to_str().ok())
        {
            if site != "same-origin" && site != "none" && uri.path() != "/" {
                return Some(text("Forbidden", StatusCode::FORBIDDEN));
            }
        }
        None
    }

    /// The secret of the paired phone from the `__Host-baton` cookie, or None.
    pub fn cookie_of(headers: &HeaderMap) -> Option<String> {
        let raw = headers.get(header::COOKIE)?.to_str().ok()?;
        for part in raw.split(';') {
            let part = part.trim_start();
            if let Some(rest) = part.strip_prefix("__Host-baton=") {
                if !rest.is_empty()
                    && rest
                        .bytes()
                        .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-'))
                {
                    return Some(rest.to_string());
                }
            }
        }
        None
    }

    /// Builds a `Set-Cookie` header value for `__Host-baton`
    /// (Secure; HttpOnly; SameSite=Strict).
    pub fn build_set_cookie(value: &str, max_age_secs: i64) -> String {
        debug_assert!(
            !value.is_empty()
                && value
                    .bytes()
                    .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-')),
            "invalid cookie value characters"
        );
        format!(
            "{COOKIE}={value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={max_age_secs}"
        )
    }

    /// Builds a `Set-Cookie` header value that clears `__Host-baton`.
    pub fn clear_set_cookie() -> String {
        format!("{COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0")
    }

    /// Rate-limited upload check: at most `UPLOAD_LIMIT` uploads per
    /// `UPLOAD_WINDOW_MS` ms per device id. Mirrors the TS `mayUpload`.
    pub fn may_upload(&self, id: &str) -> bool {
        self.may_upload_at(id, now_ms())
    }

    /// Like `may_upload` with an explicit clock, for tests.
    pub fn may_upload_at(&self, id: &str, now: i64) -> bool {
        let window_start = now - UPLOAD_WINDOW_MS;
        let mut guard = self.sent.lock().unwrap_or_else(|e| e.into_inner());
        let kept: Vec<i64> = guard
            .get(id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|&t| t > window_start)
            .collect();
        if kept.len() >= UPLOAD_LIMIT {
            if kept.is_empty() {
                guard.remove(id);
            } else {
                guard.insert(id.to_string(), kept);
            }
            return false;
        }
        let mut updated = kept;
        updated.push(now);
        guard.insert(id.to_string(), updated);
        guard.retain(|_, v| {
            v.retain(|&t| t > window_start);
            !v.is_empty()
        });
        true
    }
}

/// Phone CSP: the base CSP with `connect-src 'self'` extended to the phone's
/// Tailscale address, plus manifest and worker sources.
pub fn phone_csp(net_name: &str) -> String {
    BASE_CSP
        .replace("connect-src 'self'", &format!("connect-src 'self' wss://{net_name}"))
        + "; manifest-src 'self'; worker-src 'self'"
}

/// `TARGET` for `tailscale expose`: `http://127.0.0.1:{port}`.
pub fn target(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn text(body: &str, status: StatusCode) -> Response {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))
        .body(Body::from(body.to_string()))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> GatewayConfig {
        GatewayConfig {
            wanted: true,
            port: PORT,
            net: NetIdentity {
                name: "box.tailnet.ts.net".into(),
                login: "me@example.com".into(),
            },
        }
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut m = HeaderMap::new();
        for (k, v) in pairs {
            m.insert(
                k.parse::<header::HeaderName>().unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        m
    }

    fn uri(path: &str) -> Uri {
        path.parse::<Uri>().unwrap()
    }

    #[test]
    fn refuse_when_off() {
        let st = GatewayState::new(GatewayConfig {
            wanted: false,
            port: PORT,
            net: NetIdentity {
                name: "box.tailnet.ts.net".into(),
                login: "me@example.com".into(),
            },
        });
        let res = st
            .refuse(&headers(&[("host", "box.tailnet.ts.net")]), &uri("/"))
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            &HeaderValue::from_static("no-store")
        );
    }

    #[test]
    fn refuse_wrong_address() {
        let st = GatewayState::new(cfg());
        let res = st
            .refuse(&headers(&[("host", "evil.example.com")]), &uri("/me"))
            .unwrap();
        assert_eq!(res.status(), StatusCode::MISDIRECTED_REQUEST);
    }

    #[test]
    fn refuse_empty_net_name() {
        let st = GatewayState::new(GatewayConfig {
            wanted: true,
            port: PORT,
            net: NetIdentity {
                name: String::new(),
                login: "me@example.com".into(),
            },
        });
        assert!(st
            .refuse(&headers(&[("host", "evil.example.com")]), &uri("/"))
            .is_some());
    }

    #[test]
    fn refuse_funnel_request() {
        let st = GatewayState::new(cfg());
        let res = st
            .refuse(
                &headers(&[("host", "box.tailnet.ts.net"), ("tailscale-funnel-request", "1")]),
                &uri("/"),
            )
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn refuse_wrong_login() {
        let st = GatewayState::new(cfg());
        let res = st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "other@example.com"),
                ]),
                &uri("/"),
            )
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn refuse_empty_net_login() {
        let st = GatewayState::new(GatewayConfig {
            wanted: true,
            port: PORT,
            net: NetIdentity {
                name: "box.tailnet.ts.net".into(),
                login: String::new(),
            },
        });
        assert!(st
            .refuse(&headers(&[("host", "box.tailnet.ts.net")]), &uri("/"))
            .is_some());
    }

    #[test]
    fn refuse_bad_origin() {
        let st = GatewayState::new(cfg());
        let res = st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("origin", "https://evil.example.com"),
                ]),
                &uri("/me"),
            )
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn refuse_origin_ok_passes() {
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("origin", "https://box.tailnet.ts.net"),
                ]),
                &uri("/me"),
            )
            .is_none());
    }

    #[test]
    fn refuse_no_origin_passes() {
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                ]),
                &uri("/me"),
            )
            .is_none());
    }

    #[test]
    fn refuse_sec_fetch_site_cross_site_blocked() {
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("sec-fetch-site", "cross-site"),
                ]),
                &uri("/me"),
            )
            .is_some());
    }

    #[test]
    fn refuse_sec_fetch_site_same_origin_ok() {
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("sec-fetch-site", "same-origin"),
                ]),
                &uri("/me"),
            )
            .is_none());
    }

    #[test]
    fn refuse_sec_fetch_site_none_ok() {
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("sec-fetch-site", "none"),
                ]),
                &uri("/"),
            )
            .is_none());
    }

    #[test]
    fn refuse_sec_fetch_site_cross_site_root_ok() {
        // The pairing screen may be reached from anywhere.
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("sec-fetch-site", "cross-site"),
                ]),
                &uri("/"),
            )
            .is_none());
    }

    #[test]
    fn refuse_all_ok() {
        let st = GatewayState::new(cfg());
        assert!(st
            .refuse(
                &headers(&[
                    ("host", "box.tailnet.ts.net"),
                    ("tailscale-user-login", "me@example.com"),
                    ("origin", "https://box.tailnet.ts.net"),
                    ("sec-fetch-site", "same-origin"),
                ]),
                &uri("/me"),
            )
            .is_none());
    }

    #[test]
    fn cookie_of_parses_value() {
        let h = headers(&[("cookie", "__Host-baton=abc123.Def456")]);
        assert_eq!(GatewayState::cookie_of(&h), Some("abc123.Def456".into()));
    }

    #[test]
    fn cookie_of_handles_leading_semicolon() {
        let h = headers(&[("cookie", "other=x; __Host-baton=tok; y=z")]);
        assert_eq!(GatewayState::cookie_of(&h), Some("tok".into()));
    }

    #[test]
    fn cookie_of_missing_is_none() {
        let h = headers(&[("cookie", "other=x")]);
        assert!(GatewayState::cookie_of(&h).is_none());
    }

    #[test]
    fn cookie_of_empty_value_is_none() {
        let h = headers(&[("cookie", "__Host-baton=")]);
        assert!(GatewayState::cookie_of(&h).is_none());
    }

    #[test]
    fn cookie_of_rejects_bad_chars() {
        let h = headers(&[("cookie", "__Host-baton=a b")]);
        assert!(GatewayState::cookie_of(&h).is_none());
    }

    #[test]
    fn build_set_cookie_has_required_attrs() {
        let s = GatewayState::build_set_cookie("device.secret", 31536000);
        assert_eq!(
            s,
            "__Host-baton=device.secret; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000"
        );
    }

    #[test]
    fn clear_set_cookie_clears_cookie() {
        let s = GatewayState::clear_set_cookie();
        assert_eq!(
            s,
            "__Host-baton=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"
        );
    }

    #[test]
    fn phone_csp_extends_connect_src() {
        let csp = phone_csp("box.tailnet.ts.net");
        assert!(!csp.contains("connect-src 'self';"));
        assert!(csp.contains("connect-src 'self' wss://box.tailnet.ts.net"));
        assert!(csp.contains("manifest-src 'self'"));
        assert!(csp.contains("worker-src 'self'"));
        assert!(csp.starts_with("default-src 'none'"));
    }

    #[test]
    fn may_upload_allows_thirty_then_denies() {
        let st = GatewayState::new(cfg());
        let now = 1_000_000;
        for _ in 0..30 {
            assert!(st.may_upload_at("dev1", now));
        }
        assert!(!st.may_upload_at("dev1", now));
    }

    #[test]
    fn may_upload_per_device() {
        let st = GatewayState::new(cfg());
        let now = 1_000_000;
        for _ in 0..30 {
            assert!(st.may_upload_at("dev1", now));
        }
        assert!(!st.may_upload_at("dev1", now));
        assert!(st.may_upload_at("dev2", now));
    }

    #[test]
    fn may_upload_expires_after_window() {
        let st = GatewayState::new(cfg());
        let now = 1_000_000;
        for _ in 0..30 {
            assert!(st.may_upload_at("dev1", now));
        }
        assert!(!st.may_upload_at("dev1", now));
        assert!(st.may_upload_at("dev1", now + UPLOAD_WINDOW_MS + 1));
    }

    #[test]
    fn target_is_loopback_url() {
        assert_eq!(target(PORT), "http://127.0.0.1:47615");
    }
}
