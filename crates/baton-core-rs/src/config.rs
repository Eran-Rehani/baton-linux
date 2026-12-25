use crate::baton_env::{dedup_strings, expand, which};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Codex,
    Acp,
    Pi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Plan,
    Ask,
    Edits,
    Auto,
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountGroup {
    Personal,
    Institutional,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PolicyRule {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deny: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub provider: Provider,
    pub label: String,
    pub badge: String,
    pub color: String,
    pub family: String,
    pub group: AccountGroup,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_file: Option<String>,
    pub bin: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<PolicyRule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metered: Option<Vec<String>>,
    pub terminal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Reserve {
    pub week: f64,
    pub five: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotifyPrefs {
    pub needs: bool,
    pub done: bool,
    pub external: bool,
}

impl Default for NotifyPrefs {
    fn default() -> Self {
        Self {
            needs: true,
            done: true,
            external: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountDefault {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prefs {
    pub hibernate_min: u64,
    pub keep_awake: bool,
    pub notify: NotifyPrefs,
    pub overage_breaker: bool,
    pub go_on: bool,
    pub allow_metered: bool,
    pub reserve: HashMap<String, Reserve>,
    pub defaults: HashMap<String, AccountDefault>,
    pub policy_ok: HashMap<String, bool>,
    pub show_automated: bool,
    pub theme: Theme,
    pub privacy: bool,
    pub font_scale: f64,
}

impl Default for Prefs {
    fn default() -> Self {
        let mut reserve = HashMap::new();
        reserve.insert("openai-plus".into(), Reserve { week: 20.0, five: 20.0 });
        Self {
            hibernate_min: 10,
            keep_awake: true,
            notify: NotifyPrefs::default(),
            overage_breaker: true,
            go_on: true,
            allow_metered: false,
            reserve,
            defaults: HashMap::new(),
            policy_ok: HashMap::new(),
            show_automated: false,
            theme: Theme::System,
            privacy: false,
            font_scale: 1.0,
        }
    }
}

fn claude_account(
    id: &str,
    label: &str,
    badge: &str,
    color: &str,
    dir: Option<&str>,
    quota_key: &str,
    group: AccountGroup,
    policy: Option<PolicyRule>,
) -> Account {
    let account_file = dir
        .map(|d| format!("{d}/.claude.json"))
        .unwrap_or_else(|| "~/.claude.json".to_string());
    Account {
        id: id.into(),
        provider: Provider::Claude,
        label: label.into(),
        badge: badge.into(),
        color: color.into(),
        family: "anthropic".into(),
        group,
        enabled: true,
        config_dir: dir.map(String::from),
        account_file: Some(account_file),
        bin: "claude".into(),
        args: None,
        quota_key: Some(quota_key.into()),
        history: None,
        policy,
        metered: None,
        terminal: "claude".into(),
        installed: None,
    }
}

pub fn default_accounts() -> Vec<Account> {
    let wb = "~/workspace";
    let work_folders: Vec<String> = [
        "research",
        "simulations",
        "report",
        "studies",
        "analysis",
        "data",
        "cluster-ops",
        "automation",
    ]
    .iter()
    .map(|d| format!("{wb}/{d}"))
    .collect();
    let personal: Vec<String> = ["home-server", "photos", "personal-site", "side-projects"]
        .iter()
        .map(|d| format!("{wb}/{d}"))
        .collect();
    let metered = vec![
        "google/".into(),
        "deepseek/".into(),
        "inception/".into(),
        "anthropic/".into(),
        "openrouter/".into(),
    ];
    vec![
        claude_account("claude-1", "Claude 1", "C1", "blue", None, "claude-pro", AccountGroup::Personal, None),
        claude_account(
            "claude-2",
            "Claude 2",
            "C2",
            "orange",
            Some("~/.claude-secondary"),
            "claude-pro-secondary",
            AccountGroup::Personal,
            None,
        ),
        claude_account(
            "claude-work",
            "Claude Work",
            "CW",
            "purple",
            Some("~/.claude-work"),
            "claude-work",
            AccountGroup::Institutional,
            Some(PolicyRule {
                allow: Some(work_folders),
                deny: Some(personal),
                ask: Some("Claude Work is the company seat: work projects only.".into()),
                note: Some("Company seat: work projects only".into()),
            }),
        ),
        Account {
            id: "openai-plus".into(),
            provider: Provider::Codex,
            label: "Codex".into(),
            badge: "CX".into(),
            color: "green".into(),
            family: "openai".into(),
            group: AccountGroup::Personal,
            enabled: true,
            config_dir: Some("~/.codex".into()),
            account_file: None,
            bin: "codex".into(),
            args: None,
            quota_key: Some("openai".into()),
            history: None,
            policy: None,
            metered: None,
            terminal: "codex".into(),
            installed: None,
        },
        Account {
            id: "gemini-antigravity".into(),
            provider: Provider::Acp,
            label: "Antigravity".into(),
            badge: "AG".into(),
            color: "amber".into(),
            family: "google".into(),
            group: AccountGroup::Personal,
            enabled: true,
            config_dir: None,
            account_file: None,
            bin: "agy".into(),
            args: Some(vec!["acp".into()]),
            quota_key: Some("antigravity".into()),
            history: Some("acp".into()),
            policy: None,
            metered: None,
            terminal: "agy".into(),
            installed: None,
        },
        Account {
            id: "opencode".into(),
            provider: Provider::Acp,
            label: "OpenCode".into(),
            badge: "OC".into(),
            color: "rose".into(),
            family: "mixed".into(),
            group: AccountGroup::Personal,
            enabled: true,
            config_dir: None,
            account_file: None,
            bin: "opencode".into(),
            args: Some(vec!["acp".into()]),
            quota_key: None,
            history: Some("opencode-db".into()),
            policy: None,
            metered: Some(metered.clone()),
            terminal: "opencode".into(),
            installed: None,
        },
        Account {
            id: "pi".into(),
            provider: Provider::Pi,
            label: "Pi".into(),
            badge: "PI".into(),
            color: "purple".into(),
            family: "mixed".into(),
            group: AccountGroup::Personal,
            enabled: true,
            config_dir: Some("~/.pi/agent".into()),
            account_file: None,
            bin: "pi".into(),
            args: None,
            quota_key: None,
            history: None,
            policy: None,
            metered: Some(metered),
            terminal: "pi".into(),
            installed: None,
        },
    ]
}

fn write_json_atomic(path: &Path, val: &Value) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec_pretty(val).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    fs::write(&tmp, bytes)?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    fs::rename(&tmp, path)?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(())
}

/// Merge saved accounts.json over defaults while keeping built-in deny rules immutable.
pub fn load_accounts(path: &Path, search_path: Option<&str>) -> Vec<Account> {
    let saved_arr: Vec<Value> = fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    let base = default_accounts();
    let mut order: HashMap<String, usize> = HashMap::new();
    for (i, s) in saved_arr.iter().enumerate() {
        if let Some(id) = s.get("id").and_then(Value::as_str) {
            order.insert(id.to_string(), i);
        }
    }

    let mut out: Vec<Account> = base
        .iter()
        .map(|d| {
            let mut merged = serde_json::to_value(d).unwrap_or(Value::Object(Map::new()));
            if let Some(own) = saved_arr.iter().find(|s| s.get("id").and_then(Value::as_str) == Some(d.id.as_str())) {
                if let (Some(dst), Some(src)) = (merged.as_object_mut(), own.as_object()) {
                    for (k, v) in src {
                        if k == "badge" && v.as_str() == Some("Work") {
                            continue;
                        }
                        if k == "policy" {
                            continue; // merged below
                        }
                        dst.insert(k.clone(), v.clone());
                    }
                }
            }
            let mut acc: Account = serde_json::from_value(merged).unwrap_or_else(|_| d.clone());
            // Built-in deny rules can NEVER be dropped by saved config.
            if let Some(bp) = &d.policy {
                let own_pol = saved_arr
                    .iter()
                    .find(|s| s.get("id").and_then(Value::as_str) == Some(d.id.as_str()))
                    .and_then(|s| s.get("policy"))
                    .and_then(|p| serde_json::from_value::<PolicyRule>(p.clone()).ok());
                let mut deny = bp.deny.clone().unwrap_or_default();
                if let Some(op) = &own_pol {
                    if let Some(extra) = &op.deny {
                        deny.extend(extra.iter().cloned());
                    }
                }
                acc.policy = Some(PolicyRule {
                    allow: own_pol.and_then(|op| op.allow).or_else(|| bp.allow.clone()),
                    deny: Some(dedup_strings(deny)),
                    ask: bp.ask.clone(),
                    note: bp.note.clone(),
                });
            }
            acc
        })
        .collect();

    for s in &saved_arr {
        if let Ok(mut extra) = serde_json::from_value::<Account>(s.clone()) {
            if !extra.id.is_empty() && !extra.bin.is_empty() && !base.iter().any(|d| d.id == extra.id) {
                if extra.terminal.is_empty() {
                    extra.terminal = extra.bin.clone();
                }
                out.push(extra);
            }
        }
    }

    out.sort_by_key(|a| *order.get(&a.id).unwrap_or(&99));
    for a in &mut out {
        let bin_ok = which(&a.bin, search_path).is_some();
        let file_ok = a.provider != Provider::Claude
            || a.account_file
                .as_deref()
                .map(|p| expand(p).exists())
                .unwrap_or(false);
        a.installed = Some(bin_ok && file_ok);
    }
    out
}

/// Persist diff-only representation of built-in accounts (stripping computed `installed`).
pub fn save_accounts(path: &Path, accounts: &[Account]) -> io::Result<()> {
    let base: HashMap<String, Value> = default_accounts()
        .into_iter()
        .map(|d| (d.id.clone(), serde_json::to_value(d).unwrap_or(Value::Null)))
        .collect();
    let arr: Vec<Value> = accounts
        .iter()
        .map(|a| {
            let mut val = serde_json::to_value(a).unwrap_or(Value::Object(Map::new()));
            if let Some(obj) = val.as_object_mut() {
                obj.remove("installed");
                if let Some(def) = base.get(&a.id).and_then(Value::as_object) {
                    obj.retain(|k, v| k == "id" || def.get(k) != Some(v));
                }
            }
            val
        })
        .collect();
    write_json_atomic(path, &Value::Array(arr))
}

/// Returns CLAUDE_CONFIG_DIR override; explicitly None (unset!) for primary Claude account.
pub fn account_env(a: &Account) -> Vec<(&'static str, Option<String>)> {
    if a.provider == Provider::Claude {
        vec![(
            "CLAUDE_CONFIG_DIR",
            a.config_dir.as_deref().map(|d| expand(d).to_string_lossy().to_string()),
        )]
    } else {
        Vec::new()
    }
}

pub fn load_prefs(path: &Path) -> Prefs {
    let mut base = serde_json::to_value(Prefs::default()).unwrap_or(Value::Object(Map::new()));
    if let Some(saved) = fs::read_to_string(path).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
        if let (Some(dst), Some(src)) = (base.as_object_mut(), saved.as_object()) {
            for (k, v) in src {
                if k == "floorPct" {
                    continue;
                }
                if k == "notify" {
                    if let (Some(nd), Some(ns)) = (dst.get_mut("notify").and_then(Value::as_object_mut), v.as_object()) {
                        for (nk, nv) in ns {
                            nd.insert(nk.clone(), nv.clone());
                        }
                    }
                } else {
                    dst.insert(k.clone(), v.clone());
                }
            }
        }
    }
    serde_json::from_value(base).unwrap_or_default()
}

pub fn save_prefs(path: &Path, prefs: &Prefs) -> io::Result<()> {
    let v = serde_json::to_value(prefs).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    write_json_atomic(path, &v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primary_claude_unsets_config_dir() {
        let defs = default_accounts();
        let c1 = defs.iter().find(|a| a.id == "claude-1").unwrap();
        let c2 = defs.iter().find(|a| a.id == "claude-2").unwrap();
        assert_eq!(account_env(c1), vec![("CLAUDE_CONFIG_DIR", None)]);
        assert!(account_env(c2)[0].1.is_some());
    }

    #[test]
    fn builtin_deny_rules_survive_saved_config() {
        let dir = std::path::PathBuf::from(format!("/tmp/baton-cfg-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let p = dir.join("accounts.json");
        fs::write(&p, r#"[{"id":"claude-work","policy":{"deny":["~/custom-secret"]},"badge":"Work"}]"#).unwrap();
        let list = load_accounts(&p, None);
        let _ = fs::remove_dir_all(&dir);
        let cw = list.iter().find(|a| a.id == "claude-work").unwrap();
        assert_eq!(cw.badge, "CW");
        let deny = cw.policy.as_ref().unwrap().deny.as_ref().unwrap();
        assert!(deny.contains(&"~/workspace/personal-site".to_string()));
        assert!(deny.contains(&"~/custom-secret".to_string()));
    }
}
