use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Mac,
    Windows,
    Linux,
    Slurm,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Place {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub socket: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Said {
    pub ok: bool,
    pub out: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

static GOOD_ALIAS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

const STRICT: &[&str] = &[
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=6",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "StrictHostKeyChecking=yes",
];

fn ssh_bin() -> String {
    env::var("BATON_SSH")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/usr/bin/ssh".into())
}

fn scp_bin() -> String {
    env::var("BATON_SCP")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/usr/bin/scp".into())
}

pub fn b64(s: &str) -> String {
    STANDARD.encode(s.as_bytes())
}

/// ControlMaster dir verified via lstat (owned by current uid, 0700, not a symlink).
pub fn shared_socket_opts(uid: u32) -> Vec<String> {
    let dir = format!("/tmp/baton-{uid}");
    let _ = std::fs::create_dir(&dir);
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    let Ok(meta) = std::fs::symlink_metadata(&dir) else {
        return Vec::new();
    };
    if !meta.is_dir() || meta.file_type().is_symlink() || meta.uid() != uid || (meta.mode() & 0o077) != 0 {
        return Vec::new();
    }
    vec![
        "-o".into(),
        "ControlMaster=auto".into(),
        "-o".into(),
        format!("ControlPath={dir}/%C"),
        "-o".into(),
        "ControlPersist=120".into(),
    ]
}

/// Strict socket-only options: if the owner's ControlMaster socket is gone, Port=9 refuses new logins.
pub fn options(p: &Place, uid: u32) -> Vec<String> {
    let mut out: Vec<String> = STRICT.iter().map(|s| (*s).to_string()).collect();
    if let Some(sock) = &p.socket {
        out.extend([
            "-o".into(),
            format!("ControlPath={sock}"),
            "-o".into(),
            "ControlMaster=no".into(),
            "-o".into(),
            "ProxyJump=none".into(),
            "-o".into(),
            "HostName=127.0.0.1".into(),
            "-o".into(),
            "Port=9".into(),
        ]);
    } else {
        out.extend(shared_socket_opts(uid));
        out.extend(["-o".into(), "ServerAliveInterval=15".into()]);
    }
    out
}

pub fn is_closed(p: &Place, candidates: &[&str]) -> bool {
    let Some(closed) = &p.closed else {
        return false;
    };
    closed.iter().any(|c| {
        let needle = c.to_lowercase();
        candidates.iter().any(|w| w.to_lowercase().contains(&needle))
    })
}

pub fn reason(err: &str, timed_out: bool) -> &'static str {
    if timed_out {
        return "No answer";
    }
    let low = err.to_lowercase();
    if low.contains("host key verification failed") || (low.contains("no ") && low.contains("host key is known")) {
        "Unknown host key: connect once in Terminal"
    } else if low.contains("permission denied") {
        "No access with your SSH key"
    } else if low.contains("could not resolve") {
        "Unknown address"
    } else {
        "Not reachable"
    }
}

pub fn current_alias(p: &Place) -> Option<String> {
    if let Ok(g) = GOOD_ALIAS.lock() {
        if let Some(a) = g.as_ref().and_then(|m| m.get(&p.id)) {
            return Some(a.clone());
        }
    }
    p.ssh.as_ref()?.first().cloned()
}

pub fn scp_args(p: &Place, uid: u32, from: &str, to: &str) -> Option<Vec<String>> {
    let alias = current_alias(p)?;
    let mut args = vec![scp_bin(), "-q".into()];
    args.extend(options(p, uid));
    args.push(format!("{alias}:{from}"));
    args.push(to.to_string());
    Some(args)
}

pub fn interactive_args(p: &Place, uid: u32, command: &str) -> Option<Vec<String>> {
    let alias = current_alias(p)?;
    let mut args = vec![ssh_bin()];
    args.extend(options(p, uid));
    args.push("-t".into());
    args.push(alias);
    if !command.is_empty() {
        args.push(command.to_string());
    }
    Some(args)
}

pub fn ask_local(script: &str) -> Said {
    let mut child = match Command::new("/bin/sh")
        .arg("-s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => {
            return Said {
                ok: false,
                out: String::new(),
                why: Some("Failed".into()),
            }
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(script.as_bytes());
    }
    match child.wait_with_output() {
        Ok(o) => Said {
            ok: o.status.success(),
            out: String::from_utf8_lossy(&o.stdout).to_string(),
            why: (!o.status.success()).then(|| "Failed".into()),
        },
        Err(_) => Said {
            ok: false,
            out: String::new(),
            why: Some("Failed".into()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_mode_blocks_new_logins() {
        let p = Place {
            id: "cluster".into(),
            name: "Cluster".into(),
            kind: Kind::Slurm,
            ssh: Some(vec!["cluster".into()]),
            socket: Some("/tmp/cluster.sock".into()),
            closed: Some(vec!["embargo".into()]),
        };
        let opts = options(&p, 1000);
        assert!(opts.contains(&"ControlMaster=no".to_string()));
        assert!(opts.contains(&"ProxyJump=none".to_string()));
        assert!(opts.contains(&"HostName=127.0.0.1".to_string()));
        assert!(opts.contains(&"Port=9".to_string()));
        assert!(opts.contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(is_closed(&p, &["/home/u/EMBARGO/data"]));
        assert!(!is_closed(&p, &["/home/u/public/data"]));
    }

    #[test]
    fn reason_maps_ssh_failures() {
        assert_eq!(reason("", true), "No answer");
        assert_eq!(reason("Host key verification failed.", false), "Unknown host key: connect once in Terminal");
        assert_eq!(reason("Permission denied (publickey).", false), "No access with your SSH key");
        assert_eq!(reason("Could not resolve hostname foo", false), "Unknown address");
    }
}
