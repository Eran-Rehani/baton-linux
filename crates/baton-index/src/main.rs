use serde::Serialize;
use serde_json::Value;
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

#[derive(Serialize)]
struct PiSummary {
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
    texts: Vec<String>,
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

const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

fn parse_pi_file(path: &Path) -> Option<PiSummary> {
    let f = File::open(path).ok()?;
    // Verify regular file on the opened descriptor to avoid blocking on FIFOs/devices.
    if !f.metadata().ok()?.is_file() {
        return None;
    }
    let mut reader = BufReader::with_capacity(64 * 1024, f);
    let mtime = file_mtime_ms(path);

    let mut id = String::new();
    let mut cwd = String::new();
    let mut created = mtime;
    let mut updated = mtime;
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
    let mut texts: Vec<String> = Vec::new();

    let mut line = Vec::with_capacity(4096);
    loop {
        line.clear();
        let n = (&mut reader).take((MAX_LINE_BYTES + 1) as u64).read_until(b'\n', &mut line).ok()?;
        if n == 0 {
            break;
        }
        if line.len() > MAX_LINE_BYTES {
            // Drain the rest of the oversized line without retaining it.
            let mut sink = [0u8; 4096];
            loop {
                match reader.read(&mut sink) {
                    Ok(0) => break,
                    Ok(k) if sink[..k].contains(&b'\n') => break,
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
            continue;
        }
        let trimmed = match std::str::from_utf8(&line) {
            Ok(s) => s.trim(),
            Err(_) => continue,
        };
        if trimmed.is_empty() {
            continue;
        }
        let Ok(o) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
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
                if let Some(ms) = m.get("timestamp").and_then(|x| x.as_i64()) {
                    if ms > updated {
                        updated = ms;
                    }
                    if created == mtime && ms > 0 {
                        created = ms;
                    }
                }
                match m.get("role").and_then(|r| r.as_str()) {
                    Some("user") => {
                        turns += 1;
                        let t = text_of(m.get("content").unwrap_or(&Value::Null)).trim().to_string();
                        if !t.is_empty() {
                            if first_prompt.is_empty() {
                                first_prompt = clip(&t, 400);
                            }
                            preview = one_line(&t, 160);
                            if texts.len() < 40 {
                                texts.push(clip(&t, 4000));
                            } else {
                                texts.remove(0);
                                texts.push(clip(&t, 4000));
                            }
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
                            for b in arr {
                                match b.get("type").and_then(|t| t.as_str()) {
                                    Some("text") => {
                                        if let Some(t) = b.get("text").and_then(|x| x.as_str()) {
                                            if !t.trim().is_empty() {
                                                preview = one_line(t, 160);
                                                if texts.len() >= 40 {
                                                    texts.remove(0);
                                                }
                                                texts.push(clip(t, 4000));
                                            }
                                        }
                                    }
                                    Some("toolCall") => tools += 1,
                                    _ => {}
                                }
                            }
                        }
                        if let Some(u) = m.get("usage") {
                            tok_in += u.get("input").or_else(|| u.get("inputTokens")).and_then(|x| x.as_u64()).unwrap_or(0);
                            tok_out += u.get("output").or_else(|| u.get("outputTokens")).and_then(|x| x.as_u64()).unwrap_or(0);
                            tok_cache_r += u.get("cacheRead").or_else(|| u.get("cacheReadTokens")).and_then(|x| x.as_u64()).unwrap_or(0);
                            tok_cache_w += u.get("cacheWrite").or_else(|| u.get("cacheWriteTokens")).and_then(|x| x.as_u64()).unwrap_or(0);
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
    Some(PiSummary {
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

fn scan_pi(dir: &Path) {
    if !dir.exists() {
        return;
    }
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return;
    }
    for entry in WalkDir::new(dir).follow_root_links(false).follow_links(false).into_iter() {
        let Ok(entry) = entry else {
            continue;
        };
        if entry.file_type().is_file() && entry.path().extension().and_then(|e| e.to_str()) == Some("jsonl") {
            if let Some(s) = parse_pi_file(entry.path()) {
                if let Ok(json) = serde_json::to_string(&s) {
                    println!("{json}");
                }
            }
        }
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("scan-pi") => {
            let dir = args
                .get(1)
                .map(|s| Path::new(s).to_path_buf())
                .unwrap_or_else(|| {
                    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
                    Path::new(&home).join(".pi/agent/sessions")
                });
            scan_pi(&dir);
        }
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
        }
        _ => {
            eprintln!("usage: baton-index <scan-pi [sessions_dir] | --version>");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_and_one_line_handle_unicode() {
        assert_eq!(one_line("  hello\n\tworld  ", 20), "hello world");
        assert_eq!(clip("héllo world", 6), "héllo…");
    }
}
