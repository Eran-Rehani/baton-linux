use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub diff: String,
    pub add: usize,
    pub del: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangeFile {
    #[serde(flatten)]
    pub file: DiffFile,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Changes {
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ahead: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub behind: Option<u32>,
    pub files: Vec<ChangeFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cut: Option<bool>,
}

const MAX_DIFF_BYTES: usize = 3_000_000;
const UNTRACKED_CAP: usize = 60;
const UNTRACKED_FILE_MAX: u64 = 200_000;
const FILES_CAP: usize = 200;

fn run_git(cwd: &str, args: &[&str]) -> Option<(i32, String, bool)> {
    let out = Command::new("git")
        .args(["--no-optional-locks", "-c", "core.quotePath=false", "-C", cwd])
        .args(args)
        .output()
        .ok()?;
    let code = out.status.code().unwrap_or(1);
    let cut = out.stdout.len() > MAX_DIFF_BYTES;
    let slice = if cut { &out.stdout[..MAX_DIFF_BYTES] } else { &out.stdout[..] };
    Some((code, String::from_utf8_lossy(slice).to_string(), cut))
}

pub fn count_diff(path: &str, raw: &str) -> DiffFile {
    let mut add = 0usize;
    let mut del = 0usize;
    let mut in_hunk = false;
    let mut kept = Vec::new();
    for line in raw.lines() {
        if line.starts_with("@@") {
            in_hunk = true;
        } else if in_hunk {
            if line.starts_with('+') {
                add += 1;
            } else if line.starts_with('-') {
                del += 1;
            }
        }
        if kept.len() < 600 {
            let clipped: String = line.chars().take(600).collect();
            kept.push(clipped);
        }
    }
    DiffFile {
        path: path.to_string(),
        diff: kept.join("\n"),
        add,
        del,
    }
}

pub fn changes(cwd: &str) -> Changes {
    if !std::path::Path::new(cwd).exists() {
        return Changes {
            repo: None,
            branch: None,
            ahead: None,
            behind: None,
            files: Vec::new(),
            more: None,
            cut: None,
        };
    }
    let Some((0, top_raw, _)) = run_git(cwd, &["rev-parse", "--show-toplevel"]) else {
        return Changes {
            repo: None,
            branch: None,
            ahead: None,
            behind: None,
            files: Vec::new(),
            more: None,
            cut: None,
        };
    };
    let top = top_raw.trim().to_string();
    if top.is_empty() {
        return Changes {
            repo: None,
            branch: None,
            ahead: None,
            behind: None,
            files: Vec::new(),
            more: None,
            cut: None,
        };
    }
    let status_out = run_git(&top, &["status", "--porcelain=v2", "--branch", "--untracked-files=normal"])
        .map(|(_, s, _)| s)
        .unwrap_or_default();
    let (diff_out, cut) = run_git(&top, &["diff", "HEAD", "--no-color", "--no-ext-diff", "-U3"])
        .map(|(_, s, c)| (s, c))
        .unwrap_or_default();

    let mut branch = None;
    let mut ahead = None;
    let mut behind = None;
    let mut status_map: HashMap<String, String> = HashMap::new();
    let mut fresh: Vec<String> = Vec::new();

    for line in status_out.lines() {
        if let Some(b) = line.strip_prefix("# branch.head ") {
            branch = Some(b.to_string());
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            let mut it = ab.split_whitespace();
            ahead = it.next().and_then(|s| s.trim_start_matches('+').parse().ok());
            behind = it.next().and_then(|s| s.trim_start_matches('-').parse().ok());
        } else if let Some(rest) = line.strip_prefix("1 ") {
            let fields: Vec<&str> = rest.splitn(8, ' ').collect();
            if fields.len() >= 8 {
                let xy = fields[0];
                let st = xy.chars().find(|c| *c != '.').unwrap_or('M').to_string();
                status_map.insert(fields[7].to_string(), st);
            }
        } else if let Some(rest) = line.strip_prefix("2 ") {
            let fields: Vec<&str> = rest.splitn(9, ' ').collect();
            if fields.len() >= 9 {
                let p = fields[8].split('\t').next().unwrap_or(fields[8]);
                status_map.insert(p.to_string(), "R".to_string());
            }
        } else if let Some(p) = line.strip_prefix("? ") {
            fresh.push(p.to_string());
        }
    }

    let mut files: Vec<ChangeFile> = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();
    for block in diff_out.split("\ndiff --git ") {
        if block.trim().is_empty() {
            continue;
        }
        let full = if block.starts_with("diff --git ") {
            block.to_string()
        } else {
            format!("diff --git {block}")
        };
        let path = full
            .lines()
            .find_map(|l| l.strip_prefix("+++ b/"))
            .or_else(|| full.lines().find_map(|l| l.strip_prefix("--- a/")))
            .unwrap_or("?")
            .to_string();
        let st = status_map.get(&path).cloned().unwrap_or_else(|| "M".into());
        seen_paths.insert(path.clone());
        files.push(ChangeFile {
            file: count_diff(&path, &full),
            status: st,
        });
    }
    for (p, st) in status_map {
        if !seen_paths.contains(&p) {
            files.push(ChangeFile {
                file: DiffFile { path: p, diff: String::new(), add: 0, del: 0 },
                status: st,
            });
        }
    }
    let extra_untracked = fresh.len().saturating_sub(UNTRACKED_CAP);
    for p in fresh.into_iter().take(UNTRACKED_CAP) {
        let full_path = std::path::Path::new(&top).join(&p);
        let mut diff = String::new();
        let mut add = 0usize;
        // Never follow symlinks when inspecting untracked files.
        if let Ok(meta) = std::fs::symlink_metadata(&full_path) {
            if meta.is_file() && meta.len() < UNTRACKED_FILE_MAX {
                if let Ok(bytes) = std::fs::read(&full_path) {
                    let probe = &bytes[..bytes.len().min(4000)];
                    if !probe.contains(&0) {
                        let text = String::from_utf8_lossy(&bytes);
                        let lines: Vec<String> = text.lines().take(600).map(|l| format!("+{l}")).collect();
                        add = text.lines().count();
                        diff = format!("@@ -0,0 +1,{add} @@\n{}", lines.join("\n"));
                    }
                }
            }
        }
        files.push(ChangeFile {
            file: DiffFile { path: p, diff, add, del: 0 },
            status: "?".into(),
        });
    }
    let total = files.len() + extra_untracked;
    let more = (total > FILES_CAP).then_some(total - FILES_CAP);
    files.truncate(FILES_CAP);

    Changes {
        repo: Some(top),
        branch,
        ahead,
        behind,
        files,
        more,
        cut: cut.then_some(true),
    }
}

pub fn score_file(path: &str, query_lower: &str) -> i32 {
    if query_lower.is_empty() {
        return 100 - path.matches('/').count() as i32;
    }
    let lower = path.to_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    if base == query_lower {
        return 1000;
    }
    if base.starts_with(query_lower) {
        return 800 - path.len() as i32;
    }
    if base.contains(query_lower) {
        return 600 - path.len() as i32;
    }
    if lower.contains(query_lower) {
        return 400 - path.len() as i32;
    }
    let mut qi = query_lower.chars();
    let mut cur = qi.next();
    for ch in lower.chars() {
        if Some(ch) == cur {
            cur = qi.next();
            if cur.is_none() {
                return 100 - (path.len() as i32 / 4);
            }
        }
    }
    -1
}

#[allow(dead_code)]
pub fn to_json(c: &Changes) -> Value {
    serde_json::to_value(c).unwrap_or_else(|_| json!({ "repo": null, "files": [] }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn count_diff_treats_triple_dash_in_hunk_as_deletion() {
        let raw = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,1 @@\n--- deleted comment\n+added\n";
        let d = count_diff("x", raw);
        assert_eq!(d.add, 1);
        assert_eq!(d.del, 1);
    }

    #[test]
    fn file_scoring_prefers_exact_basename() {
        assert!(score_file("src/main.rs", "main.rs") > score_file("src/main_test.rs", "main.rs"));
        assert!(score_file("src/foo/bar.rs", "fbr") > 0);
        assert_eq!(score_file("src/foo.rs", "zzz"), -1);
    }
}
