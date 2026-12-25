//! Concrete `hub::SessionDriver` runtime adapters for Baton's supported agents:
//! - Claude Code (`stream-json` via `claude_driver`)
//! - Codex (`app-server` JSON-RPC via `codex`)
//! - ACP agents (`agy acp`, OpenCode ACP via `acp`)
//! - Pi (`pi --mode rpc` via `pi_driver`)
//!
//! Every adapter spawns only official agent interfaces using `baton_env::agent_env`
//! (never reading or logging provider credentials, never auto-approving tools).

use crate::acp::{self, Access as AcpAccess};
use crate::baton_env::agent_env;
use crate::claude_driver::{self, ClaudeLaunchOpts};
use crate::codex;
use crate::config::{account_env, Access, Account, Provider};
use crate::hub::{DriverFuture, SessionDriver};
use crate::pi_driver::{self, PiLaunchOpts};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

fn to_acp_access(a: Access) -> AcpAccess {
    match a {
        Access::Plan => AcpAccess::Plan,
        Access::Ask => AcpAccess::Ask,
        Access::Edits => AcpAccess::Edits,
        Access::Auto => AcpAccess::Auto,
        Access::Full => AcpAccess::Full,
    }
}

/// Spawn configuration shared by all concrete driver adapters.
#[derive(Debug, Clone)]
pub struct DriverLaunch {
    pub account: Account,
    pub cwd: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub access: Access,
    pub read_only: bool,
    pub fork: bool,
    pub mcp_config_path: Option<String>,
}

impl DriverLaunch {
    pub fn build_env(&self) -> Vec<(String, String)> {
        let extra: Vec<(String, Option<String>)> = account_env(&self.account)
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
        let refs: Vec<(&str, Option<String>)> =
            extra.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        agent_env(&refs, None).into_iter().collect()
    }

    pub fn build_command(&self) -> Result<(String, Vec<String>), String> {
        let bin = self.account.bin.clone();
        if bin.trim().is_empty() {
            return Err(format!("No binary configured for account '{}'", self.account.id));
        }
        let acp_access = to_acp_access(self.access);
        let args = match self.account.provider {
            Provider::Claude => claude_driver::build_claude_args(&ClaudeLaunchOpts {
                resume: self.session_id.clone(),
                fork: self.fork,
                account_switch: false,
                new_id: None,
                model: self.model.clone(),
                effort: self.effort.clone(),
                access: acp_access,
                add_dirs: Vec::new(),
                title: None,
                read_only: self.read_only,
                cwd: self.cwd.clone(),
                home: crate::baton_env::home_dir().to_string_lossy().into_owned(),
                mcp_config_path: self.mcp_config_path.clone(),
            }),
            Provider::Pi => pi_driver::build_pi_args(&PiLaunchOpts {
                resume: self.session_id.clone(),
                fork: self.fork,
                model: self.model.clone(),
                effort: self.effort.clone(),
                access: acp_access,
                read_only: self.read_only,
            })
            .map_err(str::to_string)?,
            Provider::Codex => {
                let mut a = vec!["app-server".to_string()];
                if let Some(m) = &self.model {
                    a.push("--model".into());
                    a.push(m.clone());
                }
                a
            }
            Provider::Acp => self
                .account
                .args
                .clone()
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| vec!["acp".into()]),
        };
        Ok((bin, args))
    }
}

/// Callback invoked for each JSON line emitted by an agent subprocess.
pub type LineHandler = Arc<dyn Fn(Value) + Send + Sync + 'static>;

/// Subprocess-backed `SessionDriver` implementing the exact stdio JSON-line
/// protocol for Claude, Codex, ACP, and Pi.
pub struct SubprocessDriver {
    launch: DriverLaunch,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Option<Child>>>,
    pid: Arc<AtomicU32>,
    alive: Arc<AtomicBool>,
    on_line: LineHandler,
}

impl SubprocessDriver {
    pub fn new(launch: DriverLaunch, on_line: LineHandler) -> Self {
        Self {
            launch,
            stdin: Arc::new(Mutex::new(None)),
            child: Arc::new(Mutex::new(None)),
            pid: Arc::new(AtomicU32::new(0)),
            alive: Arc::new(AtomicBool::new(false)),
            on_line,
        }
    }

    pub fn provider(&self) -> Provider {
        self.launch.account.provider
    }

    fn write_json(&self, msg: &Value) -> Result<(), String> {
        let mut guard = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        let Some(stdin) = guard.as_mut() else {
            return Err("Agent process is not running".into());
        };
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("write to agent stdin failed: {e}"))
    }

    fn send_payload(&self, text: &str, images: &[Value], id: &str) -> Value {
        match self.launch.account.provider {
            Provider::Claude => {
                let pairs: Vec<(String, String)> = images
                    .iter()
                    .filter_map(|v| {
                        let mime = v.get("mimeType").or_else(|| v.get("media_type"))?.as_str()?;
                        let data = v.get("data")?.as_str()?;
                        Some((mime.to_string(), data.to_string()))
                    })
                    .collect();
                claude_driver::build_user_message(id, text, &pairs)
            }
            Provider::Pi => {
                let pairs: Vec<(String, String)> = images
                    .iter()
                    .filter_map(|v| {
                        let mime = v.get("mimeType").or_else(|| v.get("media_type"))?.as_str()?;
                        let data = v.get("data")?.as_str()?;
                        Some((mime.to_string(), data.to_string()))
                    })
                    .collect();
                pi_driver::msg_prompt(id, text, &pairs, false)
            }
            Provider::Codex => {
                let mut input = vec![json!({"type": "text", "text": text})];
                for img in images {
                    input.push(img.clone());
                }
                let pol = codex::policy_for(to_acp_access(self.launch.access));
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "turn/start",
                    "params": {
                        "threadId": self.launch.session_id,
                        "input": input,
                        "sandboxPolicy": codex::sandbox_policy_json(pol.sandbox),
                    }
                })
            }
            Provider::Acp => json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/prompt",
                "params": {
                    "sessionId": self.launch.session_id,
                    "prompt": [{"type": "text", "text": text}],
                }
            }),
        }
    }

    fn interrupt_payload(&self) -> Value {
        match self.launch.account.provider {
            Provider::Claude => {
                claude_driver::build_control_request("int-1", json!({"subtype": "interrupt"}))
            }
            Provider::Pi => pi_driver::msg_abort("abort-1"),
            Provider::Codex => json!({
                "jsonrpc": "2.0",
                "id": "int-1",
                "method": "turn/interrupt",
                "params": { "threadId": self.launch.session_id }
            }),
            Provider::Acp => json!({
                "jsonrpc": "2.0",
                "method": "session/cancel",
                "params": { "sessionId": self.launch.session_id }
            }),
        }
    }

    fn configure_payload(&self, config: &Value) -> Value {
        match self.launch.account.provider {
            Provider::Claude => claude_driver::build_control_request(
                "cfg-1",
                json!({
                    "subtype": "set_permission_mode",
                    "mode": config.get("access").and_then(Value::as_str).unwrap_or("default")
                }),
            ),
            Provider::Pi => {
                if let Some(m) = config.get("model").and_then(Value::as_str) {
                    pi_driver::msg_set_model("cfg-model", m)
                        .unwrap_or_else(|_| pi_driver::msg_get_state("cfg-state"))
                } else if let Some(t) = config.get("effort").and_then(Value::as_str) {
                    pi_driver::msg_set_thinking_level("cfg-think", t)
                } else {
                    pi_driver::msg_get_state("cfg-state")
                }
            }
            Provider::Codex => json!({
                "jsonrpc": "2.0",
                "id": "cfg-1",
                "method": "thread/update",
                "params": config,
            }),
            Provider::Acp => {
                let candidates = acp::mode_candidates(to_acp_access(self.launch.access));
                json!({
                    "jsonrpc": "2.0",
                    "id": "cfg-1",
                    "method": "session/set_mode",
                    "params": {
                        "sessionId": self.launch.session_id,
                        "modeCandidates": candidates,
                    }
                })
            }
        }
    }
}

impl SessionDriver for SubprocessDriver {
    fn start(&self) -> DriverFuture<'_, ()> {
        Box::pin(async move {
            let (bin, args) = self.launch.build_command()?;
            let mut cmd = Command::new(&bin);
            cmd.args(&args)
                .current_dir(&self.launch.cwd)
                .env_clear()
                .envs(self.launch.build_env())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Failed to spawn {bin}: {e}"))?;
            let pid = child.id();
            let stdin = child.stdin.take();
            let stdout = child.stdout.take();

            self.pid.store(pid, Ordering::SeqCst);
            self.alive.store(true, Ordering::SeqCst);
            *self.stdin.lock().unwrap_or_else(|e| e.into_inner()) = stdin;
            *self.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);

            if let Some(stdout) = stdout {
                let on_line = Arc::clone(&self.on_line);
                let alive = Arc::clone(&self.alive);
                thread::spawn(move || {
                    let reader = BufReader::new(stdout);
                    for line in reader.lines().map_while(Result::ok) {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                            on_line(val);
                        }
                    }
                    alive.store(false, Ordering::SeqCst);
                });
            }
            Ok(())
        })
    }

    fn send<'a>(&'a self, text: &'a str, images: &'a [Value], id: &'a str) -> DriverFuture<'a, ()> {
        Box::pin(async move {
            let payload = self.send_payload(text, images, id);
            self.write_json(&payload)
        })
    }

    fn interrupt(&self) -> DriverFuture<'_, ()> {
        Box::pin(async move {
            let payload = self.interrupt_payload();
            self.write_json(&payload)
        })
    }

    fn answer<'a>(&'a self, id: &'a str, answer: &'a Value) -> DriverFuture<'a, ()> {
        Box::pin(async move {
            let msg = match self.launch.account.provider {
                Provider::Claude => json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": id,
                        "response": answer,
                    }
                }),
                _ => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": answer,
                }),
            };
            self.write_json(&msg)
        })
    }

    fn configure<'a>(&'a self, config: &'a Value) -> DriverFuture<'a, bool> {
        Box::pin(async move {
            let payload = self.configure_payload(config);
            self.write_json(&payload)?;
            Ok(true)
        })
    }

    fn close(&self) -> DriverFuture<'_, ()> {
        Box::pin(async move {
            drop(self.stdin.lock().unwrap_or_else(|e| e.into_inner()).take());
            let child_opt = self.child.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(mut child) = child_opt {
                let pid = child.id() as libc::pid_t;
                if pid > 0 {
                    unsafe {
                        libc::kill(pid, libc::SIGTERM);
                    }
                }
                let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
                while std::time::Instant::now() < deadline {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            self.alive.store(false, Ordering::SeqCst);
                            return Ok(());
                        }
                        Ok(None) => thread::sleep(std::time::Duration::from_millis(10)),
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
            }
            self.alive.store(false, Ordering::SeqCst);
            Ok(())
        })
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn pid(&self) -> Option<u32> {
        let p = self.pid.load(Ordering::SeqCst);
        (p > 0).then_some(p)
    }
}

/// Factory returning a concrete `SessionDriver` for any configured Baton account.
pub fn spawn_driver(launch: DriverLaunch, on_line: LineHandler) -> Arc<dyn SessionDriver> {
    Arc::new(SubprocessDriver::new(launch, on_line))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AccountGroup;

    fn test_account(provider: Provider, bin: &str) -> Account {
        Account {
            id: "test".into(),
            provider,
            label: "Test".into(),
            badge: "T".into(),
            color: "#000000".into(),
            family: "test".into(),
            group: AccountGroup::Personal,
            enabled: true,
            config_dir: None,
            account_file: None,
            bin: bin.into(),
            args: None,
            quota_key: None,
            history: None,
            policy: None,
            metered: None,
            terminal: "bash".into(),
            installed: Some(true),
        }
    }

    #[test]
    fn pi_driver_refuses_read_only_and_plan_access() {
        let launch = DriverLaunch {
            account: test_account(Provider::Pi, "pi"),
            cwd: "/tmp".into(),
            session_id: None,
            model: None,
            effort: None,
            access: Access::Plan,
            read_only: false,
            fork: false,
            mcp_config_path: None,
        };
        assert!(launch.build_command().is_err());

        let ro = DriverLaunch {
            access: Access::Ask,
            read_only: true,
            ..launch
        };
        assert!(ro.build_command().is_err());
    }

    #[test]
    fn build_command_and_payloads_per_provider() {
        for (provider, expected_bin) in [
            (Provider::Claude, "claude"),
            (Provider::Codex, "codex"),
            (Provider::Acp, "agy"),
            (Provider::Pi, "pi"),
        ] {
            let launch = DriverLaunch {
                account: test_account(provider, expected_bin),
                cwd: "/tmp".into(),
                session_id: Some("sess-1".into()),
                model: Some("m1".into()),
                effort: None,
                access: Access::Ask,
                read_only: false,
                fork: false,
                mcp_config_path: None,
            };
            let (bin, _args) = launch.build_command().expect("command");
            assert_eq!(bin, expected_bin);
            let drv = SubprocessDriver::new(launch, Arc::new(|_| {}));
            let sent = drv.send_payload("hello", &[], "req-1");
            assert!(sent.is_object());
            let intr = drv.interrupt_payload();
            assert!(intr.is_object());
            let cfg = drv.configure_payload(&json!({"access": "ask"}));
            assert!(cfg.is_object());
        }
    }
}
