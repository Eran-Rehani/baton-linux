use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Plan,
    Ask,
    Edits,
    Auto,
    Full,
}

/// Mode fallback precedence per provider-neutral Access level (matching core/acp.ts).
pub fn mode_candidates(access: Access) -> &'static [&'static str] {
    match access {
        Access::Plan => &["plan", "read-only", "ask"],
        Access::Ask => &["default", "build", "agent", "ask"],
        Access::Edits => &["accept-edits", "acceptEdits", "auto-edit", "build"],
        Access::Auto => &["auto", "autoEdit"],
        Access::Full => &["yolo", "bypassPermissions", "full-access"],
    }
}

pub fn pick_mode(access: Access, available: &[String]) -> Option<String> {
    mode_candidates(access)
        .iter()
        .find(|cand| available.iter().any(|a| a == *cand))
        .map(|s| (*s).to_string())
}

pub fn access_for_mode(mode_id: &str) -> Option<Access> {
    for acc in [Access::Plan, Access::Ask, Access::Edits, Access::Auto, Access::Full] {
        if mode_candidates(acc).contains(&mode_id) {
            return Some(acc);
        }
    }
    None
}

pub fn tool_kind(raw: &str) -> &'static str {
    match raw {
        "read" => "read",
        "edit" | "delete" | "move" => "edit",
        "search" => "search",
        "execute" => "shell",
        "fetch" => "web",
        _ => "other",
    }
}

/// Map an ACP permission option kind and sort order: allow -> always -> deny.
pub fn permission_option_kind(option_id: &str, name: &str) -> &'static str {
    let low = format!("{option_id} {name}").to_lowercase();
    if option_id.starts_with("reject") || low.contains("deny") || low.contains("reject") {
        "deny"
    } else if option_id == "allow_always" || low.contains("always") {
        "always"
    } else {
        "allow"
    }
}

pub fn build_permission_choices(options: &[Value]) -> Vec<Value> {
    let mut mapped: Vec<(u8, Value)> = options
        .iter()
        .filter_map(|o| {
            let id = o.get("optionId").and_then(Value::as_str)?;
            let label = o.get("name").and_then(Value::as_str).unwrap_or(id);
            let kind = permission_option_kind(id, label);
            let order = match kind {
                "allow" => 0,
                "always" => 1,
                _ => 2,
            };
            Some((order, json!({ "id": id, "label": label, "kind": kind })))
        })
        .collect();
    mapped.sort_by_key(|(ord, _)| *ord);
    mapped.into_iter().map(|(_, v)| v).collect()
}

pub fn resolve_permission_outcome(choice: &str, choices: &[Value]) -> Value {
    let picked = if choice == "deny" {
        choices
            .iter()
            .find(|c| c.get("kind").and_then(Value::as_str) == Some("deny"))
            .and_then(|c| c.get("id").and_then(Value::as_str))
    } else {
        Some(choice)
    };
    match picked {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_selection_follows_precedence() {
        let avail = vec!["ask".to_string(), "build".to_string(), "yolo".to_string()];
        assert_eq!(pick_mode(Access::Plan, &avail), Some("ask".into()));
        assert_eq!(pick_mode(Access::Edits, &avail), Some("build".into()));
        assert_eq!(pick_mode(Access::Full, &avail), Some("yolo".into()));
        assert_eq!(access_for_mode("read-only"), Some(Access::Plan));
    }

    #[test]
    fn permission_choices_sort_allow_always_deny() {
        let opts = vec![
            json!({"optionId": "reject_once", "name": "Deny"}),
            json!({"optionId": "allow_always", "name": "Always"}),
            json!({"optionId": "allow_once", "name": "Allow"}),
        ];
        let c = build_permission_choices(&opts);
        assert_eq!(c[0]["kind"], "allow");
        assert_eq!(c[1]["kind"], "always");
        assert_eq!(c[2]["kind"], "deny");
        let out = resolve_permission_outcome("deny", &c);
        assert_eq!(out["outcome"]["optionId"], "reject_once");
    }
}
