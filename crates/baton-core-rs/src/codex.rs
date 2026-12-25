use crate::acp::Access;
use serde_json::{json, Value};

pub struct CodexPolicy {
    pub approval_policy: &'static str,
    pub sandbox: &'static str,
    pub approvals_reviewer: &'static str,
}

pub fn policy_for(access: Access) -> CodexPolicy {
    match access {
        Access::Plan => CodexPolicy {
            approval_policy: "on-request",
            sandbox: "read-only",
            approvals_reviewer: "user",
        },
        Access::Ask => CodexPolicy {
            approval_policy: "untrusted",
            sandbox: "workspace-write",
            approvals_reviewer: "user",
        },
        Access::Edits => CodexPolicy {
            approval_policy: "on-request",
            sandbox: "workspace-write",
            approvals_reviewer: "user",
        },
        Access::Auto => CodexPolicy {
            approval_policy: "on-request",
            sandbox: "workspace-write",
            approvals_reviewer: "auto_review",
        },
        Access::Full => CodexPolicy {
            approval_policy: "never",
            sandbox: "danger-full-access",
            approvals_reviewer: "user",
        },
    }
}

pub fn sandbox_policy_json(sandbox: &str) -> Value {
    match sandbox {
        "read-only" => json!({ "type": "readOnly", "networkAccess": false }),
        "danger-full-access" => json!({ "type": "dangerFullAccess" }),
        _ => json!({ "type": "workspaceWrite", "networkAccess": true }),
    }
}

pub fn item_status(s: &str) -> &'static str {
    match s {
        "inProgress" => "run",
        "completed" => "ok",
        "declined" => "denied",
        _ => "err",
    }
}

/// Convert a Codex app-server item JSON object into a normalized Baton Item JSON object.
pub fn codex_item(item: &Value, at_ms: i64) -> Option<Value> {
    let kind = item.get("type").and_then(Value::as_str)?;
    let id = item.get("id").and_then(Value::as_str).unwrap_or("cx");
    match kind {
        "userMessage" => {
            let text = item
                .get("content")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            Some(json!({ "k": "user", "id": id, "ts": at_ms, "text": text }))
        }
        "agentMessage" => {
            let text = item.get("text").and_then(Value::as_str).unwrap_or("");
            Some(json!({ "k": "text", "id": id, "ts": at_ms, "text": text }))
        }
        "reasoning" => {
            let text = item
                .get("summary")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            Some(json!({ "k": "think", "id": id, "ts": at_ms, "text": text }))
        }
        "commandExecution" => {
            let cmd = item.get("command").and_then(Value::as_str).unwrap_or("");
            let out = item.get("aggregatedOutput").and_then(Value::as_str).unwrap_or("");
            let st = item_status(item.get("status").and_then(Value::as_str).unwrap_or(""));
            Some(json!({
                "k": "tool",
                "id": id,
                "ts": at_ms,
                "name": "Shell",
                "kind": "shell",
                "title": cmd.chars().take(160).collect::<String>(),
                "input": cmd,
                "out": out,
                "status": st,
            }))
        }
        "fileChange" => {
            let st = item_status(item.get("status").and_then(Value::as_str).unwrap_or(""));
            let files: Vec<Value> = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|c| {
                            let path = c.get("path").and_then(Value::as_str).unwrap_or("?");
                            let diff = c.get("diff").and_then(Value::as_str).unwrap_or("");
                            let add = diff.lines().filter(|l| l.starts_with('+')).count();
                            let del = diff.lines().filter(|l| l.starts_with('-')).count();
                            json!({ "path": path, "diff": diff, "add": add, "del": del })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(json!({
                "k": "tool",
                "id": id,
                "ts": at_ms,
                "name": "Edit",
                "kind": "edit",
                "title": format!("{} file{}", files.len(), if files.len() == 1 { "" } else { "s" }),
                "files": files,
                "status": st,
            }))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_mode_uses_read_only_no_network_sandbox() {
        let p = policy_for(Access::Plan);
        assert_eq!(p.sandbox, "read-only");
        let s = sandbox_policy_json(p.sandbox);
        assert_eq!(s["type"], "readOnly");
        assert_eq!(s["networkAccess"], false);
    }

    #[test]
    fn codex_item_maps_shell_and_file_change() {
        let sh = codex_item(&json!({"type": "commandExecution", "id": "1", "command": "ls", "aggregatedOutput": "a\nb", "status": "completed"}), 10).unwrap();
        assert_eq!(sh["status"], "ok");
        assert_eq!(sh["kind"], "shell");
        let fc = codex_item(&json!({"type": "fileChange", "id": "2", "status": "declined", "changes": [{"path": "a.rs", "diff": "+1\n-2"}]}), 20).unwrap();
        assert_eq!(fc["status"], "denied");
        assert_eq!(fc["files"][0]["add"], 1);
        assert_eq!(fc["files"][0]["del"], 1);
    }
}
