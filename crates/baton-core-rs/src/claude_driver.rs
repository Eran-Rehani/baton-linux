use crate::acp::Access;
use serde_json::{json, Value};

pub fn claude_mode(access: Access) -> &'static str {
    match access {
        Access::Plan => "plan",
        Access::Ask => "manual",
        Access::Edits => "acceptEdits",
        Access::Auto => "auto",
        Access::Full => "bypassPermissions",
    }
}

pub fn claude_access(mode: Option<&str>) -> Access {
    match mode {
        Some("plan") => Access::Plan,
        Some("acceptEdits") => Access::Edits,
        Some("auto") => Access::Auto,
        Some("bypassPermissions") | Some("dontAsk") => Access::Full,
        _ => Access::Ask,
    }
}

pub struct ClaudeLaunchOpts {
    pub resume: Option<String>,
    pub fork: bool,
    pub account_switch: bool,
    pub new_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub access: Access,
    pub add_dirs: Vec<String>,
    pub title: Option<String>,
    pub read_only: bool,
    pub cwd: String,
    pub home: String,
    pub mcp_config_path: Option<String>,
}

/// Build CLI args for `claude -p --input-format stream-json ...`, enforcing read-only sandbox rules.
pub fn build_claude_args(o: &ClaudeLaunchOpts) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        "--permission-prompt-tool",
        "stdio",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();

    if let Some(r) = &o.resume {
        args.extend(["--resume".into(), r.clone()]);
        if o.fork {
            args.push("--fork-session".into());
        }
        if o.account_switch {
            args.push("--allow-account-switch".into());
        }
    }
    if o.resume.is_none() || o.fork {
        if let Some(id) = &o.new_id {
            args.extend(["--session-id".into(), id.clone()]);
        }
    }
    if let Some(m) = &o.model {
        if m != "default" && !m.is_empty() {
            args.extend(["--model".into(), m.clone()]);
        }
    }
    if let Some(e) = &o.effort {
        if !e.is_empty() {
            args.extend(["--effort".into(), e.clone()]);
        }
    }
    args.extend(["--permission-mode".into(), claude_mode(o.access).into()]);
    if o.access == Access::Full {
        args.push("--allow-dangerously-skip-permissions".into());
    }
    for d in &o.add_dirs {
        args.extend(["--add-dir".into(), d.clone()]);
    }
    if o.resume.is_none() {
        if let Some(t) = &o.title {
            if !t.is_empty() {
                args.extend(["--name".into(), t.clone()]);
            }
        }
    }
    if o.read_only {
        let sandbox = json!({
            "sandbox": {
                "enabled": true,
                "autoAllowBashIfSandboxed": true,
                "allowUnsandboxedCommands": false,
                "filesystem": {
                    "denyWrite": [o.cwd, o.home]
                }
            }
        });
        args.extend([
            "--strict-mcp-config".into(),
            "--disallowedTools".into(),
            "Edit,Write,NotebookEdit".into(),
            "--settings".into(),
            sandbox.to_string(),
        ]);
    }
    if let Some(cfg) = &o.mcp_config_path {
        if !o.read_only {
            args.extend(["--mcp-config".into(), cfg.clone(), "--allowedTools".into(), "mcp__baton".into()]);
        }
    }
    args
}

pub fn build_user_message(uuid: &str, text: &str, images: &[(String, String)]) -> Value {
    let mut content: Vec<Value> = images
        .iter()
        .map(|(mime, data)| {
            json!({
                "type": "image",
                "source": { "type": "base64", "media_type": mime, "data": data }
            })
        })
        .collect();
    if !text.is_empty() {
        content.push(json!({ "type": "text", "text": text }));
    }
    json!({
        "type": "user",
        "uuid": uuid,
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": Value::Null,
        "session_id": ""
    })
}

pub fn build_control_request(request_id: &str, request: Value) -> Value {
    json!({
        "type": "control_request",
        "request_id": request_id,
        "request": request,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_reviewer_enforces_sandbox_and_blocks_mcp() {
        let args = build_claude_args(&ClaudeLaunchOpts {
            resume: None,
            fork: false,
            account_switch: false,
            new_id: Some("sid".into()),
            model: Some("default".into()),
            effort: None,
            access: Access::Auto,
            add_dirs: vec![],
            title: Some("Review".into()),
            read_only: true,
            cwd: "/proj".into(),
            home: "/home/u".into(),
            mcp_config_path: Some("/tmp/door.json".into()),
        });
        assert!(args.contains(&"--strict-mcp-config".to_string()));
        assert!(args.contains(&"Edit,Write,NotebookEdit".to_string()));
        assert!(!args.contains(&"--mcp-config".to_string()));
        assert!(!args.contains(&"--model".to_string()));
    }
}
