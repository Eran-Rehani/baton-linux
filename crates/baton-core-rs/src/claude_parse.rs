use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptNote {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// Strip ANSI CSI escape sequences (`\x1b[...<letter>`).
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            while let Some(x) = chars.next() {
                if x.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn remove_tag(s: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut cur = s.to_string();
    while let Some(start) = cur.find(&open) {
        if let Some(rel_end) = cur[start..].find(&close) {
            cur.replace_range(start..start + rel_end + close.len(), "");
        } else {
            break;
        }
    }
    cur
}

fn extract_tag(s: &str, tag: &str) -> (String, Vec<String>) {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut cur = s.to_string();
    let mut found = Vec::new();
    while let Some(start) = cur.find(&open) {
        if let Some(rel_end) = cur[start..].find(&close) {
            let inner = cur[start + open.len()..start + rel_end].to_string();
            found.push(inner);
            cur.replace_range(start..start + rel_end + close.len(), "");
        } else {
            break;
        }
    }
    (cur, found)
}

/// Clean Claude Code injected XML tags from a user prompt and collect extracted notes.
pub fn clean_prompt(raw: &str) -> (String, Vec<PromptNote>) {
    let mut s = raw.to_string();
    let mut notes = Vec::new();
    for tag in ["system-reminder", "local-command-caveat", "ide_opened_file", "ide_selection"] {
        s = remove_tag(&s, tag);
    }
    let (next, tasks) = extract_tag(&s, "task-notification");
    s = next;
    for t in tasks {
        let (_, sums) = extract_tag(&t, "summary");
        let title = format!("Background task: {}", sums.first().map(|x| x.trim()).filter(|x| !x.is_empty()).unwrap_or("update"));
        notes.push(PromptNote { title, body: Some(t.trim().to_string()) });
    }
    for tag in ["local-command-stdout", "local-command-stderr"] {
        let (next, outs) = extract_tag(&s, tag);
        s = next;
        for o in outs {
            let clean = strip_ansi(&o).trim().to_string();
            if !clean.is_empty() {
                let one: String = clean.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
                let body = (clean.len() > 200 || clean.contains('\n')).then_some(clean);
                notes.push(PromptNote { title: one, body });
            }
        }
    }
    let (next, bash_in) = extract_tag(&s, "bash-input");
    s = next;
    if let Some(b) = bash_in.first() {
        s = format!("! {}\n{s}", b.trim());
    }
    for tag in ["bash-stdout", "bash-stderr"] {
        let (next, outs) = extract_tag(&s, tag);
        s = next;
        for o in outs {
            let clean = strip_ansi(&o).trim().to_string();
            if !clean.is_empty() {
                notes.push(PromptNote { title: "Shell output".into(), body: Some(clean) });
            }
        }
    }
    let (next, cmd_names) = extract_tag(&s, "command-name");
    if let Some(cmd) = cmd_names.first() {
        let (_, cmd_args) = extract_tag(&next, "command-args");
        let c = cmd.trim();
        let slash = if c.starts_with('/') { c.to_string() } else { format!("/{c}") };
        s = match cmd_args.first().map(|a| a.trim()).filter(|a| !a.is_empty()) {
            Some(a) => format!("{slash} {a}"),
            None => slash,
        };
    } else {
        s = next;
    }
    for tag in ["user_query", "user-prompt"] {
        s = s.replace(&format!("<{tag}>"), "").replace(&format!("</{tag}>"), "");
    }
    (s.trim().to_string(), notes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_escape_codes() {
        assert_eq!(strip_ansi("\x1b[32mOK\x1b[0m done"), "OK done");
    }

    #[test]
    fn clean_prompt_extracts_reminders_and_commands() {
        let (text, notes) = clean_prompt("<system-reminder>secret</system-reminder><command-name>status</command-name><command-args>--all</command-args>");
        assert_eq!(text, "/status --all");
        assert!(notes.is_empty());

        let (text2, notes2) = clean_prompt("hi <task-notification><summary>build finished</summary>ok</task-notification>");
        assert_eq!(text2, "hi");
        assert_eq!(notes2[0].title, "Background task: build finished");
    }
}
