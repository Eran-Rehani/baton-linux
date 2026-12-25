use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhonePeer {
    pub name: String,
    pub online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tailnet {
    pub installed: bool,
    pub running: bool,
    pub name: String,
    pub login: String,
    pub https: bool,
    pub phones: Vec<PhonePeer>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Serving {
    Ours,
    Free,
    Taken,
    Public,
}

fn tailscale_bin() -> Option<PathBuf> {
    if let Ok(ov) = env::var("BATON_TAILSCALE") {
        if !ov.is_empty() {
            let p = PathBuf::from(ov);
            return p.exists().then_some(p);
        }
    }
    [
        "/usr/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/bin/tailscale",
        "/snap/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ]
    .iter()
    .map(Path::new)
    .find(|p| p.is_file())
    .map(Path::to_path_buf)
}

fn run_ts(args: &[&str]) -> Option<String> {
    let bin = tailscale_bin()?;
    let out = Command::new(bin).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

pub fn parse_status_json(raw: &str, installed: bool) -> Tailnet {
    let none = Tailnet {
        installed,
        running: false,
        name: String::new(),
        login: String::new(),
        https: false,
        phones: Vec::new(),
    };
    let Ok(j) = serde_json::from_str::<Value>(raw) else {
        return none;
    };
    let Some(self_obj) = j.get("Self").and_then(Value::as_object) else {
        return none;
    };
    let uid = self_obj.get("UserID").map(|v| v.to_string()).unwrap_or_default();
    let uid_key = uid.trim_matches('"');
    let login = j
        .get("User")
        .and_then(|u| u.get(uid_key))
        .and_then(|u| u.get("LoginName"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let name = self_obj
        .get("DNSName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_end_matches('.')
        .to_lowercase();
    let https = j
        .get("CertDomains")
        .and_then(Value::as_array)
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let mut phones = Vec::new();
    if let Some(peers) = j.get("Peer").and_then(Value::as_object) {
        for p in peers.values() {
            let os = p.get("OS").and_then(Value::as_str).unwrap_or("").to_lowercase();
            if matches!(os.as_str(), "ios" | "ipados" | "android") {
                phones.push(PhonePeer {
                    name: p
                        .get("HostName")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Phone")
                        .to_string(),
                    online: p.get("Online").and_then(Value::as_bool).unwrap_or(false),
                });
            }
        }
    }
    Tailnet {
        installed: true,
        running: j.get("BackendState").and_then(Value::as_str) == Some("Running"),
        name,
        login,
        https,
        phones,
    }
}

/// Evaluate `tailscale serve status --json`. Funnel ON always returns Public.
pub fn parse_serving_json(raw: &str, name: &str, target: &str) -> Serving {
    let Ok(j) = serde_json::from_str::<Value>(raw) else {
        return Serving::Free;
    };
    if let Some(funnel) = j.get("AllowFunnel").and_then(Value::as_object) {
        if funnel.values().any(|v| v.as_bool() == Some(true)) {
            return Serving::Public;
        }
    }
    let key = format!("{name}:443");
    let handlers = j.get("Web").and_then(|w| w.get(&key)).and_then(|h| h.get("Handlers")).and_then(Value::as_object);
    match handlers {
        None => {
            if j.get("TCP").and_then(|t| t.get("443")).is_some() {
                Serving::Taken
            } else {
                Serving::Free
            }
        }
        Some(map) => {
            let proxy = map.get("/").and_then(|r| r.get("Proxy")).and_then(Value::as_str);
            if map.len() == 1 && proxy == Some(target) {
                Serving::Ours
            } else {
                Serving::Taken
            }
        }
    }
}

pub fn tailnet() -> Tailnet {
    let installed = tailscale_bin().is_some();
    match run_ts(&["status", "--json"]) {
        Some(raw) => parse_status_json(&raw, installed),
        None => parse_status_json("{}", installed),
    }
}

pub fn serving(name: &str, target: &str) -> Serving {
    match run_ts(&["serve", "status", "--json"]) {
        Some(raw) => parse_serving_json(&raw, name, target),
        None => Serving::Free,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serving_detects_funnel_and_ours() {
        let funnel = r#"{"AllowFunnel":{"host:443":true}}"#;
        assert_eq!(parse_serving_json(funnel, "host", "http://127.0.0.1:47615"), Serving::Public);

        let ours = r#"{"Web":{"host:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47615"}}}}}"#;
        assert_eq!(parse_serving_json(ours, "host", "http://127.0.0.1:47615"), Serving::Ours);

        let multi = r#"{"Web":{"host:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47615"},"/x":{"Proxy":"http://127.0.0.1:9"}}}}}"#;
        assert_eq!(parse_serving_json(multi, "host", "http://127.0.0.1:47615"), Serving::Taken);
    }

    #[test]
    fn status_includes_android_peers() {
        let raw = r#"{"BackendState":"Running","Self":{"DNSName":"Box.Tailnet.TS.NET.","UserID":1},"User":{"1":{"LoginName":"me@example.com"}},"CertDomains":["box.tailnet.ts.net"],"Peer":{"a":{"OS":"android","HostName":"Pixel","Online":true},"b":{"OS":"linux","HostName":"srv","Online":true}}}"#;
        let t = parse_status_json(raw, true);
        assert!(t.running && t.https);
        assert_eq!(t.name, "box.tailnet.ts.net");
        assert_eq!(t.phones.len(), 1);
        assert_eq!(t.phones[0].name, "Pixel");
    }
}
