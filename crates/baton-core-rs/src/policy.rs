use crate::config::{Account, AccountGroup, Prefs, Provider};
use crate::baton_env::{dedup_strings, expand, tilde, within};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FolderVerdict {
    Ok,
    Ask,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfirmItem {
    pub key: String,
    pub title: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Verdict {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirm: Option<Vec<ConfirmItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refuse: Option<String>,
}

/// Raw path, symlink-resolved path, and (for Git worktrees) corresponding parent repo path.
pub fn variants(cwd: &Path) -> Vec<PathBuf> {
    let mut out = vec![cwd.to_path_buf()];
    let real = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    out.push(real.clone());
    let mut d = real.as_path();
    while let Some(parent) = d.parent() {
        let dot_git = d.join(".git");
        if dot_git.exists() {
            if dot_git.is_file() {
                if let Ok(content) = fs::read_to_string(&dot_git) {
                    if let Some(rest) = content.trim().strip_prefix("gitdir:") {
                        let target = rest.trim();
                        if let Some(idx) = target.find("/.git/worktrees/") {
                            let repo_root = PathBuf::from(&target[..idx]);
                            let resolved = if repo_root.is_absolute() {
                                repo_root
                            } else {
                                d.join(repo_root)
                            };
                            let rel = real.strip_prefix(d).unwrap_or_else(|_| Path::new(""));
                            out.push(resolved.join(rel));
                        }
                    }
                }
            }
            break;
        }
        if parent == d {
            break;
        }
        d = parent;
    }
    let mut seen = Vec::new();
    for p in out {
        if !seen.contains(&p) {
            seen.push(p);
        }
    }
    seen
}

fn roots(p: &str) -> Vec<String> {
    let e = expand(p);
    let mut out = vec![e.to_string_lossy().to_string()];
    if let Ok(real) = fs::canonicalize(&e) {
        let r = real.to_string_lossy().to_string();
        if !out.contains(&r) {
            out.push(r);
        }
    }
    out
}

fn longest_match(path: &str, list: &[String]) -> Option<usize> {
    list.iter()
        .flat_map(|p| roots(p))
        .filter(|r| within(path, r))
        .map(|r| r.len())
        .max()
}

pub fn folder_verdict(a: &Account, prefs: &Prefs, cwd: &Path) -> FolderVerdict {
    let Some(policy) = &a.policy else {
        return FolderVerdict::Ok;
    };
    let deny = policy.deny.as_deref().unwrap_or(&[]);
    let allow = policy.allow.as_deref().unwrap_or(&[]);
    let mut ok = false;
    for v in variants(cwd) {
        let vs = v.to_string_lossy();
        let d = longest_match(&vs, deny);
        let y = longest_match(&vs, allow);
        // Ties go to deny!
        if d.is_some() && d >= y {
            return FolderVerdict::Deny;
        }
        if y.is_some() || prefs.policy_ok.get(&format!("{}|{vs}", a.id)) == Some(&true) {
            ok = true;
        }
    }
    if ok || policy.ask.is_none() {
        FolderVerdict::Ok
    } else {
        FolderVerdict::Ask
    }
}

pub fn is_metered(a: &Account, model: Option<&str>) -> bool {
    let Some(m) = model else {
        return false;
    };
    a.metered
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .any(|prefix| m.starts_with(prefix))
}

pub fn check(accounts: &[Account], prefs: &Prefs, account_id: &str, cwd: &str, model: Option<&str>, confirmed: &[String]) -> Verdict {
    let Some(a) = accounts.iter().find(|x| x.id == account_id) else {
        return Verdict {
            ok: false,
            confirm: None,
            refuse: Some("Unknown account".into()),
        };
    };
    if !a.enabled {
        return Verdict {
            ok: false,
            confirm: None,
            refuse: Some(format!("{} is turned off in Settings.", a.label)),
        };
    }
    if !a.installed.unwrap_or(false) {
        return Verdict {
            ok: false,
            confirm: None,
            refuse: Some(format!("{} is not installed or not set up on this machine.", a.label)),
        };
    }
    let mut items = Vec::new();
    match folder_verdict(a, prefs, Path::new(cwd)) {
        FolderVerdict::Deny => {
            let note = a.policy.as_ref().and_then(|p| p.note.as_deref()).unwrap_or("");
            let msg = format!(
                "{} may not be used in {}: it is listed as a personal project. {}",
                a.label,
                tilde(cwd),
                note
            )
            .trim()
            .to_string();
            return Verdict {
                ok: false,
                confirm: None,
                refuse: Some(msg),
            };
        }
        FolderVerdict::Ask => {
            let ask = a.policy.as_ref().and_then(|p| p.ask.as_deref()).unwrap_or("");
            items.push(ConfirmItem {
                key: format!("folder:{}|{cwd}", a.id),
                title: format!("Is {} part of your work?", tilde(cwd)),
                text: format!("{ask} Confirm once and Baton remembers it for this folder."),
            });
        }
        FolderVerdict::Ok => {}
    }
    if is_metered(a, model) && !prefs.allow_metered {
        let m = model.unwrap_or("");
        items.push(ConfirmItem {
            key: format!("metered:{m}"),
            title: "This model bills per token".into(),
            text: format!("{m} uses a paid API key in {}, not a subscription. Each request costs money.", a.label),
        });
    }
    let left: Vec<ConfirmItem> = items.into_iter().filter(|i| !confirmed.contains(&i.key)).collect();
    if left.is_empty() {
        Verdict {
            ok: true,
            confirm: None,
            refuse: None,
        }
    } else {
        Verdict {
            ok: false,
            confirm: Some(left),
            refuse: None,
        }
    }
}

pub fn can_move(from: &Account, to: &Account) -> Option<String> {
    if from.id == to.id {
        return Some("Same account".into());
    }
    if from.provider != Provider::Claude || to.provider != Provider::Claude {
        return Some("Only between Claude accounts".into());
    }
    if from.group != to.group || to.group == AccountGroup::Institutional {
        return Some("Personal and institutional history stay separate; use a brief instead".into());
    }
    None
}

pub fn can_brief(to: &Account, prefs: &Prefs, source_cwd: &Path) -> Option<String> {
    if folder_verdict(to, prefs, source_cwd) == FolderVerdict::Deny {
        Some(format!("{} may not receive content from {}", to.label, tilde(&source_cwd.to_string_lossy())))
    } else {
        None
    }
}

pub fn crosses(from: &Account, to: &Account) -> bool {
    to.group == AccountGroup::Institutional && from.group != AccountGroup::Institutional
}

pub fn families(accounts: &[Account]) -> Vec<String> {
    dedup_strings(accounts.iter().map(|a| a.family.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_accounts;

    #[test]
    fn deny_wins_tie_and_blocks_institutional_moves() {
        let defs = default_accounts();
        let mut cw = defs.iter().find(|a| a.id == "claude-work").unwrap().clone();
        cw.installed = Some(true);
        cw.policy.as_mut().unwrap().allow = Some(vec!["/tmp/shared".into()]);
        cw.policy.as_mut().unwrap().deny = Some(vec!["/tmp/shared".into()]);
        assert_eq!(folder_verdict(&cw, &Prefs::default(), Path::new("/tmp/shared")), FolderVerdict::Deny);
        assert!(can_move(&cw, &cw).is_some());
        let c1 = defs.iter().find(|a| a.id == "claude-1").unwrap();
        assert!(can_move(c1, &cw).is_some());
        assert!(crosses(c1, &cw));
    }
}
