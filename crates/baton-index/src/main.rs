use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::{Write, BufRead, BufReader, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
const MAX_TEXTS: usize = 40;

#[derive(Serialize)]
struct SessionSummary {
    id: String,
    path: String,
    cwd: String,
    title: String,
    preview: String,
    first_prompt: String,
    model: String,
    effort: String,
    created: i64,
    updated: i64,
    turns: u32,
    tools: u32,
    tok_in: u64,
    tok_out: u64,
    tok_cache_r: u64,
    tok_cache_w: u64,
    cost: Option<f64>,
    texts: Vec<IndexedText>,
}

#[derive(Serialize)]
struct IndexedText {
    id: String,
    role: &'static str,
    ts: i64,
    text: String,
}

fn text_of(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    let Some(arr) = v.as_array() else {
        return String::new();
    };
    let mut out = Vec::new();
    for b in arr {
        if b.get("type").and_then(|t| t.as_str()) == Some("text") {
            if let Some(s) = b.get("text").and_then(|t| t.as_str()) {
                out.push(s);
            }
        }
    }
    out.join("\n")
}

fn clip(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
    out = out.trim_end().to_string();
    out.push('…');
    out
}

fn one_line(s: &str, max_chars: usize) -> String {
    let joined = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&joined, max_chars)
}

fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parse either epoch milliseconds (number) or a minimal ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS`).
fn parse_ts(v: Option<&Value>) -> Option<i64> {
    let val = v?;
    if let Some(n) = val.as_i64() {
        return (n > 0).then_some(n);
    }
    let s = val.as_str()?;
    // Parse YYYY-MM-DDTHH:MM:SS(.sss)?Z without pulling in chrono.
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let y: i64 = s.get(0..4)?.parse().ok()?;
    let mo: i64 = s.get(5..7)?.parse().ok()?;
    let d: i64 = s.get(8..10)?.parse().ok()?;
    let h: i64 = s.get(11..13)?.parse().ok()?;
    let mi: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    // Howard Hinnant days_from_civil
    let y_adj = if mo <= 2 { y - 1 } else { y };
    let era = y_adj.div_euclid(400);
    let yoe = y_adj - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut ms = (days * 86_400 + h * 3600 + mi * 60 + sec) * 1000;
    if let Some(rest) = s.get(19..).and_then(|r| r.strip_prefix('.')) {
        let frac: String = rest.chars().take(3).take_while(|c| c.is_ascii_digit()).collect();
        if !frac.is_empty() {
            let padded = format!("{frac:0<3}");
            if let Ok(fms) = padded.parse::<i64>() {
                ms += fms;
            }
        }
    }
    Some(ms)
}

fn push_text(texts: &mut Vec<IndexedText>, item: IndexedText) {
    if texts.len() >= MAX_TEXTS {
        texts.remove(0);
    }
    texts.push(item);
}

/// Read JSONL records from a regular file (verified on opened descriptor) with bounded line size.
fn read_records(path: &Path) -> Option<(Vec<Value>, i64)> {
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let f = File::open(path).ok()?;
    if !f.metadata().ok()?.is_file() {
        return None;
    }
    let mtime = file_mtime_ms(path);
    let mut reader = BufReader::with_capacity(64 * 1024, f);
    let mut records = Vec::new();
    let mut line = Vec::with_capacity(4096);
    loop {
        line.clear();
        let n = (&mut reader).take((MAX_LINE_BYTES + 1) as u64).read_until(b'\n', &mut line).ok()?;
        if n == 0 {
            break;
        }
        if line.len() > MAX_LINE_BYTES {
            // Consume only the rest of this record. A block read can swallow the next turn.
            if !line.ends_with(b"\n") {
                reader.skip_until(b'\n').ok()?;
            }
            continue;
        }
        let Ok(trimmed) = std::str::from_utf8(&line).map(str::trim) else {
            continue;
        };
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(o @ Value::Object(_)) = serde_json::from_str::<Value>(trimmed) {
            records.push(o);
        }
    }
    Some((records, mtime))
}

/// Reconstruct the active branch ending at the last record via parentId links.
/// Falls back to physical order if no parentId links exist.
fn active_branch<'a>(records: &'a [Value]) -> Vec<&'a Value> {
    let mut by_id: HashMap<&'a str, &'a Value> = HashMap::new();
    let mut has_parent = false;
    let mut last_id: Option<&'a str> = None;
    for r in records {
        if let Some(id) = r.get("id").and_then(|x| x.as_str()) {
            by_id.insert(id, r);
            last_id = Some(id);
        }
        if r.get("parentId").and_then(|x| x.as_str()).is_some() {
            has_parent = true;
        }
    }
    if !has_parent {
        return records.iter().collect();
    }
    let Some(mut cur) = last_id else {
        return records.iter().collect();
    };
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    while let Some(node) = by_id.get(cur) {
        if !seen.insert(cur) {
            break; // cycle guard
        }
        chain.push(*node);
        match node.get("parentId").and_then(|x| x.as_str()) {
            Some(p) if by_id.contains_key(p) => cur = p,
            _ => break,
        }
    }
    chain.reverse();
    // Always preserve the session header record if it wasn't linked as an ancestor.
    if let Some(hdr) = records.iter().find(|r| r.get("type").and_then(|t| t.as_str()) == Some("session")) {
        if chain.first().and_then(|r| r.get("type").and_then(|t| t.as_str())) != Some("session") {
            chain.insert(0, hdr);
        }
    }
    chain
}

fn parse_pi_records(path: &Path, records: &[Value], mtime: i64) -> Option<SessionSummary> {
    let branch = active_branch(records);
    let mut id = String::new();
    let mut cwd = String::new();
    let mut created = mtime;
    let mut updated = mtime;
    let mut has_created = false;
    let mut model = String::new();
    let mut effort = String::new();
    let mut first_prompt = String::new();
    let mut preview = String::new();
    let mut turns = 0u32;
    let mut tools = 0u32;
    let mut tok_in = 0u64;
    let mut tok_out = 0u64;
    let mut tok_cache_r = 0u64;
    let mut tok_cache_w = 0u64;
    let mut cost = 0.0f64;
    let mut has_cost = false;
    let mut texts: Vec<IndexedText> = Vec::new();

    for (idx, o) in branch.iter().enumerate() {
        let top_ts = parse_ts(o.get("timestamp"));
        if let Some(ms) = top_ts {
            if ms > updated {
                updated = ms;
            }
            if !has_created {
                created = ms;
                has_created = true;
            }
        }
        match o.get("type").and_then(|t| t.as_str()) {
            Some("session") => {
                if let Some(s) = o.get("id").and_then(|x| x.as_str()) {
                    id = s.to_string();
                }
                if let Some(s) = o.get("cwd").and_then(|x| x.as_str()) {
                    cwd = s.to_string();
                }
            }
            Some("model_change") => {
                let prov = o.get("provider").and_then(|x| x.as_str());
                let mid = o.get("modelId").and_then(|x| x.as_str());
                if let (Some(p), Some(m)) = (prov, mid) {
                    model = format!("{p}/{m}");
                } else if let Some(m) = mid {
                    model = m.to_string();
                }
            }
            Some("thinking_level_change") => {
                if let Some(s) = o.get("thinkingLevel").and_then(|x| x.as_str()) {
                    effort = s.to_string();
                }
            }
            Some("message") => {
                let Some(m) = o.get("message") else {
                    continue;
                };
                let ts = top_ts.or_else(|| parse_ts(m.get("timestamp"))).unwrap_or(mtime);
                if ts > updated {
                    updated = ts;
                }
                let item_id = o
                    .get("id")
                    .and_then(|x| x.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("pi_{idx}"));
                match m.get("role").and_then(|r| r.as_str()) {
                    Some("user") => {
                        turns += 1;
                        let t = text_of(m.get("content").unwrap_or(&Value::Null)).trim().to_string();
                        if !t.is_empty() {
                            if first_prompt.is_empty() {
                                first_prompt = clip(&t, 400);
                            }
                            preview = one_line(&t, 160);
                            push_text(
                                &mut texts,
                                IndexedText {
                                    id: item_id,
                                    role: "user",
                                    ts,
                                    text: clip(&t, 4000),
                                },
                            );
                        }
                    }
                    Some("assistant") => {
                        let prov = m.get("provider").and_then(|x| x.as_str());
                        let mid = m.get("model").and_then(|x| x.as_str());
                        if let (Some(p), Some(mname)) = (prov, mid) {
                            model = format!("{p}/{mname}");
                        }
                        if let Some(e) = m.get("thinkingLevel").and_then(|x| x.as_str()) {
                            effort = e.to_string();
                        }
                        if let Some(arr) = m.get("content").and_then(|c| c.as_array()) {
                            for (part, b) in arr.iter().enumerate() {
                                match b.get("type").and_then(|t| t.as_str()) {
                                    Some("text") => {
                                        if let Some(t) = b.get("text").and_then(|x| x.as_str()) {
                                            if !t.trim().is_empty() {
                                                preview = one_line(t, 160);
                                                push_text(
                                                    &mut texts,
                                                    IndexedText {
                                                        id: format!("{item_id}_t{}", part + 1),
                                                        role: "assistant",
                                                        ts,
                                                        text: clip(t, 4000),
                                                    },
                                                );
                                            }
                                        }
                                    }
                                    Some("toolCall") => tools += 1,
                                    _ => {}
                                }
                            }
                        }
                        if let Some(u) = m.get("usage") {
                            tok_in = tok_in.saturating_add(u.get("input").or_else(|| u.get("inputTokens")).and_then(|x| x.as_u64()).unwrap_or(0));
                            tok_out = tok_out.saturating_add(u.get("output").or_else(|| u.get("outputTokens")).and_then(|x| x.as_u64()).unwrap_or(0));
                            tok_cache_r = tok_cache_r.saturating_add(u.get("cacheRead").or_else(|| u.get("cacheReadTokens")).and_then(|x| x.as_u64()).unwrap_or(0));
                            tok_cache_w = tok_cache_w.saturating_add(u.get("cacheWrite").or_else(|| u.get("cacheWriteTokens")).and_then(|x| x.as_u64()).unwrap_or(0));
                            let c = u
                                .get("cost")
                                .and_then(|x| x.as_f64().or_else(|| x.get("total").and_then(|t| t.as_f64())));
                            if let Some(cv) = c {
                                if cv.is_finite() {
                                    cost += cv;
                                    has_cost = true;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    if id.is_empty() {
        return None;
    }
    let title = one_line(if first_prompt.is_empty() { "Pi session" } else { &first_prompt }, 80);
    Some(SessionSummary {
        id,
        path: path.to_string_lossy().to_string(),
        cwd,
        title: title.clone(),
        preview: if preview.is_empty() { title } else { preview },
        first_prompt,
        model,
        effort,
        created,
        updated,
        turns,
        tools,
        tok_in,
        tok_out,
        tok_cache_r,
        tok_cache_w,
        cost: if has_cost { Some(cost) } else { None },
        texts,
    })
}

fn parse_claude_records(path: &Path, records: &[Value], mtime: i64) -> Option<SessionSummary> {
    let id = path.file_stem()?.to_str()?.to_string();
    let mut cwd = String::new();
    let mut created = mtime;
    let mut updated = mtime;
    let mut has_created = false;
    let mut model = String::new();
    let mut first_prompt = String::new();
    let mut preview = String::new();
    let mut turns = 0u32;
    let mut tools = 0u32;
    let mut tok_in = 0u64;
    let mut tok_out = 0u64;
    let mut tok_cache_r = 0u64;
    let mut tok_cache_w = 0u64;
    let mut texts: Vec<IndexedText> = Vec::new();

    for (idx, o) in records.iter().enumerate() {
        if cwd.is_empty() {
            if let Some(c) = o.get("cwd").and_then(|x| x.as_str()) {
                cwd = c.to_string();
            }
        }
        let ts = parse_ts(o.get("timestamp")).unwrap_or(mtime);
        if !has_created && o.get("timestamp").is_some() {
            created = ts;
            has_created = true;
        }
        if ts > updated {
            updated = ts;
        }
        let item_id = o
            .get("uuid")
            .and_then(|x| x.as_str())
            .map(String::from)
            .unwrap_or_else(|| format!("cl_{idx}"));
        match o.get("type").and_then(|t| t.as_str()) {
            Some("user") => {
                if let Some(msg) = o.get("message") {
                    let t = text_of(msg.get("content").unwrap_or(&Value::Null)).trim().to_string();
                    if !t.is_empty() {
                        turns += 1;
                        if first_prompt.is_empty() {
                            first_prompt = clip(&t, 400);
                        }
                        preview = one_line(&t, 160);
                        push_text(
                            &mut texts,
                            IndexedText {
                                id: item_id,
                                role: "user",
                                ts,
                                text: clip(&t, 4000),
                            },
                        );
                    }
                }
            }
            Some("assistant") => {
                if let Some(msg) = o.get("message") {
                    if let Some(m) = msg.get("model").and_then(|x| x.as_str()) {
                        model = m.to_string();
                    }
                    if let Some(arr) = msg.get("content").and_then(|c| c.as_array()) {
                        for (part, b) in arr.iter().enumerate() {
                            match b.get("type").and_then(|t| t.as_str()) {
                                Some("text") => {
                                    if let Some(t) = b.get("text").and_then(|x| x.as_str()) {
                                        if !t.trim().is_empty() {
                                            preview = one_line(t, 160);
                                            push_text(
                                                &mut texts,
                                                IndexedText {
                                                    id: format!("{item_id}_t{}", part + 1),
                                                    role: "assistant",
                                                    ts,
                                                    text: clip(t, 4000),
                                                },
                                            );
                                        }
                                    }
                                }
                                Some("tool_use") => tools += 1,
                                _ => {}
                            }
                        }
                    }
                    if let Some(u) = msg.get("usage") {
                        tok_in = tok_in.saturating_add(u.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0));
                        tok_out = tok_out.saturating_add(u.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0));
                        tok_cache_r = tok_cache_r.saturating_add(u.get("cache_read_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0));
                        tok_cache_w = tok_cache_w.saturating_add(u.get("cache_creation_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0));
                    }
                }
            }
            _ => {}
        }
    }
    let title = one_line(if first_prompt.is_empty() { "Claude session" } else { &first_prompt }, 80);
    Some(SessionSummary {
        id,
        path: path.to_string_lossy().to_string(),
        cwd,
        title: title.clone(),
        preview: if preview.is_empty() { title } else { preview },
        first_prompt,
        model,
        effort: String::new(),
        created,
        updated,
        turns,
        tools,
        tok_in,
        tok_out,
        tok_cache_r,
        tok_cache_w,
        cost: None,
        texts,
    })
}

fn scan_dir(dir: &Path, kind: &str) -> std::io::Result<()> {
    match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && kind != "pi" => return Ok(()),
        Err(e) => return Err(e),
        Ok(meta) if !meta.is_dir() => return Err(std::io::ErrorKind::InvalidInput.into()),
        Ok(_) => {}
    }
    let mut stdout = std::io::stdout().lock();
    for entry in WalkDir::new(dir).follow_root_links(false).follow_links(false).into_iter() {
        let entry = entry.map_err(std::io::Error::other)?;
        if entry.file_type().is_file() && entry.path().extension().and_then(|e| e.to_str()) == Some("jsonl") {
            let (records, mtime) = read_records(entry.path()).ok_or(std::io::ErrorKind::InvalidData)?;
            let summary = match kind {
                "pi" => parse_pi_records(entry.path(), &records, mtime),
                "claude" => parse_claude_records(entry.path(), &records, mtime),
                _ => None,
            };
            if kind == "pi" && summary.is_none() {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            if let Some(s) = summary {
                serde_json::to_writer(&mut stdout, &s)?;
                writeln!(stdout)?;
            }
        }
    }
    stdout.flush()
}

fn main() -> std::io::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some(cmd @ ("scan-pi" | "scan-claude")) => {
            let (kind, subdir) = if cmd == "scan-pi" {
                ("pi", ".pi/agent/sessions")
            } else {
                ("claude", ".claude/projects")
            };
            let dir = match args.get(1) {
                Some(dir) => Path::new(dir).to_path_buf(),
                None => {
                    let home = env::var_os("HOME").filter(|h| Path::new(h).is_absolute())
                        .ok_or(std::io::ErrorKind::InvalidInput)?;
                    Path::new(&home).join(subdir)
                }
            };
            scan_dir(&dir, kind)?;
        }
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
        }
        _ => {
            eprintln!("usage: baton-index <scan-pi [dir] | scan-claude [dir] | --version>");
            std::process::exit(2);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn clip_and_one_line_handle_unicode() {
        assert_eq!(one_line("  hello\n\tworld  ", 20), "hello world");
        assert_eq!(clip("héllo world", 6), "héllo…");
    }

    #[test]
    fn iso_timestamp_parsing() {
        let v = json!("2026-12-24T21:30:00.500Z");
        let ms = parse_ts(Some(&v)).unwrap();
        assert!(ms > 1_798_000_000_000);
        assert_eq!(ms % 1000, 500);
    }

    #[test]
    fn active_branch_excludes_abandoned_siblings() {
        let recs = vec![
            json!({"type": "session", "id": "s1", "cwd": "/tmp"}),
            json!({"type": "message", "id": "m1", "parentId": null, "message": {"role": "user", "content": "root"}}),
            json!({"type": "message", "id": "m2_dead", "parentId": "m1", "message": {"role": "user", "content": "abandoned branch"}}),
            json!({"type": "message", "id": "m2_live", "parentId": "m1", "message": {"role": "user", "content": "active branch"}}),
        ];
        let s = parse_pi_records(Path::new("/tmp/s1.jsonl"), &recs, 1000).unwrap();
        assert_eq!(s.turns, 2);
        assert!(s.texts.iter().any(|t| t.text == "active branch"));
        assert!(!s.texts.iter().any(|t| t.text == "abandoned branch"));
    }

    #[test]
    fn claude_summary_parses_usage_and_tools() {
        let recs = vec![
            json!({"type": "user", "uuid": "u1", "cwd": "/home/test", "timestamp": "2026-12-24T10:00:00Z", "message": {"content": "hello"}}),
            json!({"type": "assistant", "uuid": "a1", "timestamp": "2026-12-24T10:00:05Z", "message": {"model": "claude-opus-4", "content": [{"type": "text", "text": "hi"}, {"type": "tool_use", "name": "bash"}], "usage": {"input_tokens": 100, "output_tokens": 50}}}),
        ];
        let s = parse_claude_records(Path::new("/tmp/abc.jsonl"), &recs, 1000).unwrap();
        assert_eq!(s.id, "abc");
        assert_eq!(s.turns, 1);
        assert_eq!(s.tools, 1);
        assert_eq!(s.tok_in, 100);
        assert_eq!(s.tok_out, 50);
    }

    #[test]
    fn invalid_usage_cannot_overflow_session_totals() {
        let records = vec![
            serde_json::json!({"type":"session","id":"test"}),
            serde_json::json!({"type":"message","message":{"role":"assistant","usage":{"input":u64::MAX}}}),
            serde_json::json!({"type":"message","message":{"role":"assistant","usage":{"input":10}}}),
        ];
        let summary = parse_pi_records(Path::new("test.jsonl"), &records, 0).unwrap();
        assert_eq!(summary.tok_in, u64::MAX);
    }

    #[test]
    fn oversized_record_preserves_next_line() {
        let path = env::temp_dir().join(format!("baton-index-{}.jsonl", std::process::id()));
        let mut file = File::create_new(&path).unwrap();
        file.write_all(&vec![b'x'; MAX_LINE_BYTES + 5]).unwrap();
        file.write_all(b"\n{\"id\":2}\n").unwrap();
        let (records, _) = read_records(&path).unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(records, vec![serde_json::json!({"id": 2})]);
    }
}
