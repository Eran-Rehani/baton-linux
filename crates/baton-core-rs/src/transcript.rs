//! Transcript storage, Claude history reading, pagination and item normalization.
//!
//! Mirrors `core/transcript.ts`, the transcript-reading parts of
//! `core/claude-index.ts` (`readRecords`, `subagentPath`, `contextMax`,
//! `ClaudeTranscript`, `SubagentTranscript`) and the pagination in
//! `core/hub.ts` (`open`, `earlier`). Items are kept as JSON values so the
//! shapes match the TypeScript `Item` union and the note fields produced by
//! `crate::claude_parse` (`PromptNote { title, body }`).

use serde_json::{json, Map, Value};
use std::borrow::Borrow;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// One normalized transcript item, in the JSON shape of `core/types.ts` `Item`.
pub type Item = Value;

/// Number of items returned by `open` and by one `earlier` page.
pub const PAGE: usize = 160;

const SKIP_RECORD_TYPES: &[&str] = &[
    "api-request",
    "api-request-blob",
    "api-request-shape",
    "api-request-route",
    "data-flow-records",
    "data-flow-incomplete",
    "session-owner",
    "atis-latch",
    "file-history-snapshot",
    "file-history-delta",
    "queue-operation",
    "call-started",
    "tools-used",
    "derived-from",
    "cost-state",
    "last-prompt",
    "progress",
];

/// Ordered, id-addressed items of one session. Everything that changes a
/// transcript goes through [`Transcript::upsert`].
#[derive(Debug, Clone, Default)]
pub struct Transcript {
    /// Set when a sync changed the order of existing items; readers have to reload.
    pub moved: bool,
    pub items: Vec<Item>,
    pos: HashMap<String, usize>,
}

impl Transcript {
    pub fn new() -> Self {
        Self::default()
    }

    /// Insert new items and replace changed ones. Returns the items written.
    ///
    /// Accepts owned items as well as references (`&Value`, `&[Value]`, arrays).
    pub fn upsert<I, T>(&mut self, list: I) -> Vec<Item>
    where
        I: IntoIterator<Item = T>,
        T: Borrow<Item>,
    {
        let mut changed = Vec::new();
        for raw in list {
            let it = raw.borrow();
            let Some(id) = it.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            match self.pos.get(&id).copied() {
                None => {
                    let copy = it.clone();
                    self.pos.insert(id, self.items.len());
                    self.items.push(copy.clone());
                    changed.push(copy);
                }
                Some(p) => {
                    let old = &self.items[p];
                    // A late delta never overwrites a finished block.
                    if is_partial(it) && !is_partial(old) {
                        continue;
                    }
                    if old == it {
                        continue;
                    }
                    let copy = it.clone();
                    self.items[p] = copy.clone();
                    changed.push(copy);
                }
            }
        }
        changed
    }

    pub fn get(&self, id: &str) -> Option<&Item> {
        self.pos.get(id).and_then(|&p| self.items.get(p))
    }

    pub fn contains(&self, id: &str) -> bool {
        self.pos.contains_key(id)
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn remove(&mut self, id: &str) -> bool {
        let Some(&p) = self.pos.get(id) else {
            return false;
        };
        if p >= self.items.len() {
            return false;
        }
        self.items.remove(p);
        self.pos.clear();
        for (i, x) in self.items.iter().enumerate() {
            if let Some(xid) = x.get("id").and_then(Value::as_str) {
                self.pos.insert(xid.to_string(), i);
            }
        }
        true
    }

    pub fn replace<I, T>(&mut self, list: I)
    where
        I: IntoIterator<Item = T>,
        T: Borrow<Item>,
    {
        self.items.clear();
        self.pos.clear();
        self.upsert(list);
    }

    /// Bring data up to date from the underlying store. Base transcripts have
    /// no underlying store and return nothing, like `Transcript.sync()`.
    pub fn sync(&mut self) -> Vec<Item> {
        Vec::new()
    }
}

fn is_partial(it: &Item) -> bool {
    it.get("partial").and_then(Value::as_bool) == Some(true)
}

// ---------------------------------------------------------------- record reading

/// Parse complete lines of `[from, size)`. Returns the offset after the last
/// complete line, matching `readRecords()` in `core/claude-index.ts`.
pub fn read_records<F>(path: impl AsRef<Path>, from: u64, mut on: F) -> io::Result<u64>
where
    F: FnMut(&Value),
{
    read_records_inner(path.as_ref(), from, &mut on)
}

fn read_records_inner(
    path: &Path,
    from: u64,
    on: &mut dyn FnMut(&Value),
) -> io::Result<u64> {
    let size = fs::metadata(path)?.len();
    if size <= from {
        return Ok(from);
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(from))?;
    const CHUNK: usize = 4 << 20;
    let mut buf = vec![0u8; CHUNK];
    let mut carry: Vec<u8> = Vec::new();
    let mut pos = from;
    let mut done = from;
    while pos < size {
        let want = ((size - pos) as usize).min(CHUNK);
        let got = file.read(&mut buf[..want])?;
        if got == 0 {
            break;
        }
        pos += got as u64;
        let mut data = Vec::with_capacity(carry.len() + got);
        data.extend_from_slice(&carry);
        data.extend_from_slice(&buf[..got]);
        let mut s = 0usize;
        while let Some(rel) = data[s..].iter().position(|&b| b == b'\n') {
            let e = s + rel;
            let line = &data[s..e];
            if line.len() > 1 && !skip_line(line) {
                if let Ok(r) = serde_json::from_slice::<Value>(line) {
                    if is_truthy(Some(&r)) {
                        on(&r);
                    }
                }
            }
            done += (e + 1 - s) as u64;
            s = e + 1;
        }
        carry = data[s..].to_vec();
    }
    Ok(done)
}

fn skip_line(line: &[u8]) -> bool {
    let head = &line[..line.len().min(48)];
    let prefix = br#"{"type":""#;
    if let Some(rest) = head.strip_prefix(prefix) {
        if let Some(q) = rest.iter().position(|&b| b == b'"') {
            if let Ok(kind) = std::str::from_utf8(&rest[..q]) {
                return SKIP_RECORD_TYPES.contains(&kind);
            }
        }
    }
    false
}

/// Read a whole transcript file, normalizing every record into items.
pub fn read_transcript(path: impl AsRef<Path>) -> io::Result<Vec<Item>> {
    let mut out = Vec::new();
    read_records(path, 0, |r| out.extend(record_to_items(r, 0)))?;
    Ok(out)
}

/// Read all raw JSON records from a file (for callers that normalize themselves).
pub fn read_json_records(path: impl AsRef<Path>) -> io::Result<Vec<Value>> {
    let mut out = Vec::new();
    read_records(path, 0, |r| out.push(r.clone()))?;
    Ok(out)
}

// ---------------------------------------------------------------- item normalization

/// Normalize an already-shaped Baton item, or convert the first item produced
/// by a raw Claude record.
pub fn normalize_item(raw: &Value) -> Option<Item> {
    if raw.get("k").is_some() {
        normalize_canonical(raw)
    } else {
        record_to_items(raw, 0).into_iter().next()
    }
}

/// Normalize a batch of items, dropping invalid entries.
pub fn normalize_items(items: &[Item]) -> Vec<Item> {
    items.iter().filter_map(normalize_item).collect()
}

fn normalize_canonical(raw: &Value) -> Option<Item> {
    let obj = raw.as_object()?;
    let k = obj.get("k")?.as_str()?;
    if !matches!(k, "user" | "text" | "think" | "tool" | "note" | "turn") {
        return None;
    }
    let id = match obj.get("id") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => return None,
    };
    let mut out: Map<String, Value> = obj.clone();
    out.insert("k".into(), json!(k));
    out.insert("id".into(), json!(id));
    let ts = obj
        .get("ts")
        .and_then(value_to_i64)
        .or_else(|| obj.get("ts").and_then(Value::as_str).and_then(parse_iso_ms))
        .unwrap_or(0);
    out.insert("ts".into(), json!(ts));

    match k {
        "note" => {
            // `claude_parse::PromptNote` calls the note text `title`; the Item
            // union calls it `text`.
            if out.get("text").and_then(Value::as_str).is_none() {
                let t = out
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                out.insert("text".into(), json!(t));
            }
            out.remove("title");
            let level = match out.get("level").and_then(Value::as_str) {
                Some("warn") => "warn",
                Some("error") => "error",
                _ => "info",
            };
            out.insert("level".into(), json!(level));
        }
        "user" | "text" | "think" => {
            if !matches!(out.get("text"), Some(Value::String(_))) {
                out.insert("text".into(), json!(""));
            }
        }
        "tool" => {
            if !matches!(out.get("name"), Some(Value::String(_))) {
                out.insert("name".into(), json!(""));
            }
            if !matches!(out.get("kind"), Some(Value::String(_))) {
                out.insert("kind".into(), json!("other"));
            }
            if !matches!(out.get("title"), Some(Value::String(_))) {
                let title = out
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                out.insert("title".into(), json!(title));
            }
            if !matches!(out.get("status"), Some(Value::String(_))) {
                out.insert("status".into(), json!("run"));
            }
        }
        _ => {}
    }
    Some(Value::Object(out))
}

/// Convert one stored Claude record (or an already-normalized item) into items.
pub fn record_to_items(raw: &Value, fallback_ts: i64) -> Vec<Item> {
    if raw.get("k").is_some() {
        return normalize_canonical(raw).into_iter().collect();
    }
    let at = ts_of(raw, fallback_ts);
    let r = match raw.as_object() {
        Some(o) => o,
        None => return Vec::new(),
    };
    match r.get("type").and_then(Value::as_str) {
        Some("assistant") => assistant_items(raw, r, at),
        Some("user") => user_items(raw, r, at),
        Some("system") => system_items(raw, r, at),
        Some("attachment") => attachment_items(raw, r, at),
        _ => Vec::new(),
    }
}

pub fn normalize_record(raw: &Value) -> Vec<Item> {
    record_to_items(raw, 0)
}

fn assistant_items(_raw: &Value, r: &Map<String, Value>, at: i64) -> Vec<Item> {
    if is_truthy(r.get("isSidechain")) || is_truthy(r.get("parent_tool_use_id")) {
        return Vec::new();
    }
    let Some(m) = r.get("message").and_then(Value::as_object) else {
        return Vec::new();
    };
    let model = m.get("model").and_then(Value::as_str);
    if model == Some("<synthetic>") || is_truthy(r.get("isApiErrorMessage")) {
        let text = content_blocks(m.get("content"))
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        let text = text.trim();
        if text.is_empty() || text.starts_with("No response requested") {
            return Vec::new();
        }
        let id = r
            .get("uuid")
            .and_then(Value::as_str)
            .or_else(|| m.get("id").and_then(Value::as_str))
            .map(str::to_string)
            .unwrap_or_else(|| format!("a-{at}"));
        return vec![json!({
            "k": "note",
            "id": id,
            "ts": at,
            "level": "error",
            "text": clip(text, 600),
        })];
    }
    let base = m
        .get("id")
        .and_then(Value::as_str)
        .or_else(|| r.get("uuid").and_then(Value::as_str))
        .unwrap_or("assistant");
    let idx_override = r.get("apiBlockIndex").and_then(Value::as_i64);
    let mut out = Vec::new();
    for (i, b) in content_blocks(m.get("content")).iter().enumerate() {
        let block = match b.as_object() {
            Some(o) => o,
            None => continue,
        };
        let id = format!("{}:{}", base, idx_override.unwrap_or(i as i64));
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        let mut item = json!({
                            "k": "text",
                            "id": id,
                            "ts": at,
                            "text": text,
                        });
                        if let Some(model) = model.filter(|m| !m.is_empty()) {
                            item["model"] = json!(model);
                        }
                        out.push(item);
                    }
                }
            }
            Some("thinking") => {
                if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        let mut item = json!({
                            "k": "think",
                            "id": id,
                            "ts": at,
                            "text": text,
                        });
                        if let Some(ms) = r.get("thinkingDurationMs").and_then(value_to_i64) {
                            item["ms"] = json!(ms);
                        }
                        out.push(item);
                    }
                }
            }
            Some("tool_use") | Some("server_tool_use") | Some("mcp_tool_use") => {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                let input = block.get("input").cloned().unwrap_or(Value::Null);
                let kind = tool_kind_from_name(name);
                let title = tool_title(name, &input);
                let id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or(id);
                out.push(json!({
                    "k": "tool",
                    "id": id,
                    "ts": at,
                    "name": name,
                    "kind": kind,
                    "title": title,
                    "status": "run",
                }));
            }
            _ => {}
        }
    }
    out
}

fn user_items(_raw: &Value, r: &Map<String, Value>, at: i64) -> Vec<Item> {
    if is_truthy(r.get("isSidechain")) || is_truthy(r.get("parent_tool_use_id")) {
        return Vec::new();
    }
    let content = r
        .get("message")
        .and_then(|m| m.get("content"))
        .cloned()
        .unwrap_or(Value::Null);
    let uuid = r
        .get("uuid")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("u-{at}"));
    if is_truthy(r.get("isCompactSummary")) {
        let body = match &content {
            Value::String(s) => s.clone(),
            v => content_blocks(Some(v))
                .iter()
                .map(|b| b.get("text").and_then(Value::as_str).unwrap_or("").to_string())
                .collect::<Vec<_>>()
                .join("\n"),
        };
        return vec![json!({
            "k": "note",
            "id": uuid,
            "ts": at,
            "level": "info",
            "text": "Earlier conversation summarized",
            "body": body,
        })];
    }
    if is_truthy(r.get("isMeta")) || is_truthy(r.get("isVisibleInTranscriptOnly")) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let raw_text = match &content {
        Value::String(s) => s.clone(),
        v => content_blocks(Some(v))
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n\n"),
    };
    let images: Vec<Value> = content_blocks(Some(&content))
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("image"))
        .filter_map(|b| {
            let src = b.get("source")?;
            let data = src.get("data").and_then(Value::as_str)?;
            let mime = src.get("media_type").and_then(Value::as_str).unwrap_or("");
            Some(json!({ "mime": mime, "data": data }))
        })
        .collect();
    if raw_text.trim().is_empty() && images.is_empty() {
        return out;
    }
    if raw_text.trim().starts_with("[Request interrupted by user") {
        out.push(json!({
            "k": "note",
            "id": uuid,
            "ts": at,
            "level": "warn",
            "text": "Interrupted",
        }));
        return out;
    }
    let (text, notes) = clean_prompt(&raw_text);
    for (i, n) in notes.iter().enumerate() {
        out.push(json!({
            "k": "note",
            "id": format!("{}:n{}", uuid, i),
            "ts": at,
            "level": "info",
            "text": n.title,
            "body": n.body,
        }));
    }
    if !text.is_empty() || !images.is_empty() {
        let kind = r
            .get("origin")
            .and_then(|o| o.get("kind"))
            .and_then(Value::as_str);
        if let Some(kind) = kind.filter(|k| !matches!(*k, "human" | "sdk")) {
            let title = match kind {
                "peer" => "Message from another agent".to_string(),
                "task-notification" => "Background task update".to_string(),
                other => format!("Message ({other})"),
            };
            out.push(json!({
                "k": "note",
                "id": uuid,
                "ts": at,
                "level": "info",
                "text": title,
                "body": text,
            }));
        } else {
            let mut item = json!({
                "k": "user",
                "id": uuid,
                "ts": at,
                "text": text,
            });
            if !images.is_empty() {
                item["images"] = Value::Array(images);
            }
            out.push(item);
        }
    }
    out
}

fn attachment_items(_raw: &Value, r: &Map<String, Value>, at: i64) -> Vec<Item> {
    let Some(a) = r.get("attachment").and_then(Value::as_object) else {
        return Vec::new();
    };
    if a.get("type").and_then(Value::as_str) != Some("queued_command")
        || is_truthy(r.get("isSidechain"))
    {
        return Vec::new();
    }
    let raw = match a.get("prompt") {
        Some(Value::String(s)) => s.clone(),
        Some(v) => content_blocks(Some(v))
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        None => String::new(),
    };
    let (text, notes) = clean_prompt(&raw);
    let uuid = r
        .get("uuid")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("a-{at}"));
    let human = a
        .get("origin")
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        .map(|k| k == "human")
        .unwrap_or(true);
    let mut out: Vec<Item> = notes
        .iter()
        .enumerate()
        .map(|(i, n)| {
            json!({
                "k": "note",
                "id": format!("{}:n{}", uuid, i),
                "ts": at,
                "level": "info",
                "text": n.title,
                "body": n.body,
            })
        })
        .collect();
    if !text.is_empty() {
        if human && a.get("commandMode").and_then(Value::as_str) != Some("task-notification") {
            let id = a
                .get("source_uuid")
                .and_then(Value::as_str)
                .unwrap_or(&uuid)
                .to_string();
            out.push(json!({ "k": "user", "id": id, "ts": at, "text": text }));
        } else {
            out.push(json!({
                "k": "note",
                "id": uuid,
                "ts": at,
                "level": "info",
                "text": "Background update",
                "body": text,
            }));
        }
    }
    out
}

fn system_items(_raw: &Value, r: &Map<String, Value>, at: i64) -> Vec<Item> {
    let id = r
        .get("uuid")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("sys-{at}"));
    match r.get("subtype").and_then(Value::as_str) {
        Some("compact_boundary") => {
            let pre = r
                .get("compactMetadata")
                .and_then(|m| m.get("preTokens"))
                .and_then(value_to_i64);
            let text = match pre.filter(|p| *p != 0) {
                Some(p) => format!(
                    "Context compacted · {}k tokens before",
                    (p as f64 / 1000.0).round() as i64
                ),
                None => "Context compacted".to_string(),
            };
            vec![json!({ "k": "note", "id": id, "ts": at, "level": "info", "text": text })]
        }
        Some("api_error") => {
            let retry = r.get("retryAttempt").and_then(value_to_i64);
            let max = r.get("maxRetries").and_then(value_to_i64);
            let text = match retry.filter(|n| *n != 0) {
                Some(n) => format!(
                    "Provider error, retrying ({}/{})",
                    n,
                    max.unwrap_or(0)
                ),
                None => "Provider error, retrying".to_string(),
            };
            let body = r.get("error").filter(|e| !e.is_null()).map(|e| {
                let inner = e.get("error").unwrap_or(e);
                clip(&inner.to_string(), 1200)
            });
            let mut item = json!({ "k": "note", "id": id, "ts": at, "level": "warn", "text": text });
            if let Some(body) = body {
                item["body"] = json!(body);
            }
            vec![item]
        }
        Some("away_summary") => match r.get("content").filter(|c| is_truthy(Some(*c))) {
            Some(c) => vec![json!({
                "k": "note",
                "id": id,
                "ts": at,
                "level": "info",
                "text": "Recap",
                "body": value_text(c),
            })],
            None => Vec::new(),
        },
        Some("local_command") => {
            let raw = r
                .get("content")
                .map(value_text)
                .unwrap_or_default();
            let (text, notes) = clean_prompt(&raw);
            let mut out = Vec::new();
            if !text.is_empty() {
                out.push(json!({ "k": "user", "id": id, "ts": at, "text": text }));
            }
            for (i, n) in notes.iter().enumerate() {
                out.push(json!({
                    "k": "note",
                    "id": format!("{}:n{}", id, i),
                    "ts": at,
                    "level": "info",
                    "text": n.title,
                    "body": n.body,
                }));
            }
            out
        }
        Some("informational") => match r.get("content").filter(|c| is_truthy(Some(*c))) {
            Some(c) if !is_truthy(r.get("isMeta")) => {
                let level = match r.get("level").and_then(Value::as_str) {
                    Some("warning") => "warn",
                    Some("error") => "error",
                    _ => "info",
                };
                vec![json!({
                    "k": "note",
                    "id": id,
                    "ts": at,
                    "level": level,
                    "text": one_line(&strip_ansi(&value_text(c)), 300),
                })]
            }
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn content_blocks(v: Option<&Value>) -> Vec<Value> {
    // Also handle Option<Value> passed as references from callers.
    match v {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    }
}

fn tool_kind_from_name(name: &str) -> &'static str {
    let low = name.to_ascii_lowercase();
    if matches!(low.as_str(), "bash" | "shell" | "execute" | "powershell") {
        "shell"
    } else if matches!(low.as_str(), "todowrite" | "taskcreate" | "taskupdate") {
        "todo"
    } else if matches!(low.as_str(), "edit" | "write" | "multiedit" | "apply_patch") {
        "edit"
    } else if matches!(low.as_str(), "read" | "read_file" | "view") {
        "read"
    } else if low.contains("search") || matches!(low.as_str(), "glob" | "grep") {
        "search"
    } else if low.contains("web") || low == "fetch" {
        "web"
    } else if matches!(low.as_str(), "task" | "agent") {
        "agent"
    } else if low == "askuserquestion" {
        "ask"
    } else if low.starts_with("mcp__") {
        "mcp"
    } else {
        "other"
    }
}

fn tool_title(name: &str, input: &Value) -> String {
    if let Some(desc) = input.get("description").and_then(Value::as_str) {
        if !desc.trim().is_empty() {
            return one_line(desc, 160);
        }
    }
    if let Some(cmd) = input.get("command") {
        let text = match cmd {
            Value::String(s) => s.clone(),
            Value::Array(a) => a
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" "),
            _ => String::new(),
        };
        if !text.trim().is_empty() {
            return one_line(&text, 160);
        }
    }
    if let Some(path) = input.get("file_path").and_then(Value::as_str) {
        if !path.trim().is_empty() {
            return one_line(path, 160);
        }
    }
    name.to_string()
}

// ---------------------------------------------------------------- prompt cleaning

struct PromptNote {
    title: String,
    body: Option<String>,
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for x in chars.by_ref() {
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

/// Same behaviour and note shape (`title` / `body`) as `claude_parse::clean_prompt`.
fn clean_prompt(raw: &str) -> (String, Vec<PromptNote>) {
    let mut s = raw.to_string();
    let mut notes = Vec::new();
    for tag in ["system-reminder", "local-command-caveat", "ide_opened_file", "ide_selection"] {
        s = remove_tag(&s, tag);
    }
    let (next, tasks) = extract_tag(&s, "task-notification");
    s = next;
    for t in tasks {
        let (_, sums) = extract_tag(&t, "summary");
        let title = format!(
            "Background task: {}",
            sums.first()
                .map(|x| x.trim())
                .filter(|x| !x.is_empty())
                .unwrap_or("update")
        );
        notes.push(PromptNote {
            title,
            body: Some(t.trim().to_string()),
        });
    }
    for tag in ["local-command-stdout", "local-command-stderr"] {
        let (next, outs) = extract_tag(&s, tag);
        s = next;
        for o in outs {
            let clean = strip_ansi(&o).trim().to_string();
            if !clean.is_empty() {
                let one = one_line(&clean, 200);
                let body = (clean.chars().count() > 200 || clean.contains('\n')).then_some(clean);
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
                notes.push(PromptNote {
                    title: "Shell output".into(),
                    body: Some(clean),
                });
            }
        }
    }
    let (next, cmd_names) = extract_tag(&s, "command-name");
    if let Some(cmd) = cmd_names.first() {
        let (_, cmd_args) = extract_tag(&next, "command-args");
        let c = cmd.trim();
        let slash = if c.starts_with('/') {
            c.to_string()
        } else {
            format!("/{c}")
        };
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
    s = s.replace("<pasted_content id=\"1\">\n", "");
    let close_pasted = "</pasted_content id=\"1\">";
    if let Some(start) = s.find("<pasted_content") {
        if let Some(end_rel) = s[start..].find('>') {
            s.replace_range(start..start + end_rel + 1, "");
        }
    }
    s = s.replace(close_pasted, "");
    (s.trim().to_string(), notes)
}

// ---------------------------------------------------------------- Claude transcripts

/// Incremental reader for a Claude session transcript file.
#[derive(Debug, Clone, Default)]
pub struct ClaudeTranscript {
    pub path: PathBuf,
    pub transcript: Transcript,
    offset: u64,
}

impl ClaudeTranscript {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            transcript: Transcript::new(),
            offset: 0,
        }
    }

    pub fn items(&self) -> &[Item] {
        &self.transcript.items
    }

    pub fn live(&mut self, event: &Value) -> Vec<Item> {
        self.transcript.upsert(record_to_items(event, 0))
    }

    pub fn sync(&mut self) -> io::Result<Vec<Item>> {
        if self.path.as_os_str().is_empty() || !self.path.exists() {
            return Ok(Vec::new());
        }
        let size = fs::metadata(&self.path)?.len();
        if size < self.offset {
            self.offset = 0;
            self.transcript.replace(Vec::<Item>::new());
            self.transcript.moved = true;
        }
        if self.offset == 0 && !self.transcript.items.is_empty() {
            let mut stored = Transcript::new();
            let end = read_records(&self.path, 0, |r| {
                stored.upsert(record_to_items(r, 0));
            })?;
            self.offset = end;
            let had: Vec<String> = self
                .transcript
                .items
                .iter()
                .filter_map(|x| x.get("id").and_then(Value::as_str).map(str::to_string))
                .collect();
            let mut all: Vec<Item> = stored.items.clone();
            for x in &self.transcript.items {
                let id = x.get("id").and_then(Value::as_str).unwrap_or("");
                if stored.get(id).is_none() {
                    all.push(x.clone());
                }
            }
            self.transcript.replace(all.clone());
            if had.iter().enumerate().any(|(i, id)| {
                all.get(i).and_then(|x| x.get("id")).and_then(Value::as_str) != Some(id.as_str())
            }) {
                self.transcript.moved = true;
            }
            return Ok(self.transcript.items.clone());
        }
        let mut changed = Vec::new();
        let end = read_records(&self.path, self.offset, |r| {
            let c = self.transcript.upsert(record_to_items(r, 0));
            if !c.is_empty() {
                changed.extend(c);
            }
        })?;
        self.offset = end;
        Ok(changed)
    }
}

/// Subagent transcript stored next to the session (`<session>/subagents/agent-<id>.jsonl`).
#[derive(Debug, Clone)]
pub struct SubagentTranscript {
    pub path: PathBuf,
    pub transcript: Transcript,
}

impl SubagentTranscript {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            transcript: Transcript::new(),
        }
    }

    pub fn items(&self) -> &[Item] {
        &self.transcript.items
    }

    pub fn sync(&mut self) -> io::Result<Vec<Item>> {
        let mut all = Vec::new();
        read_records(&self.path, 0, |r| {
            let mut rec = r.clone();
            if let Some(o) = rec.as_object_mut() {
                o.remove("isSidechain");
            }
            all.extend(record_to_items(&rec, 0));
        })?;
        self.transcript.replace(all);
        Ok(self.transcript.items.clone())
    }
}

/// Subagent transcript path, if it exists. Matches `subagentPath()` in `core/claude-index.ts`.
pub fn subagent_path(session_path: &str, agent_id: &str) -> Option<String> {
    let base = session_path.strip_suffix(".jsonl").unwrap_or(session_path);
    let cleaned: String = agent_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let p = Path::new(base)
        .join("subagents")
        .join(format!("agent-{cleaned}.jsonl"));
    if p.exists() {
        p.to_str().map(str::to_string)
    } else {
        None
    }
}

/// Read a subagent transcript file into items, ignoring `isSidechain` like
/// `SubagentTranscript.sync()`.
pub fn subagent_items(path: impl AsRef<Path>) -> io::Result<Vec<Item>> {
    let mut t = SubagentTranscript::new(path.as_ref());
    t.sync()
}

/// Resolve and read a subagent transcript next to `session_path`.
pub fn subagent(session_path: &str, agent_id: &str) -> io::Result<Vec<Item>> {
    let p = subagent_path(session_path, agent_id).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "No transcript was stored for this subagent",
        )
    })?;
    subagent_items(p)
}

// ---------------------------------------------------------------- pagination

/// First page of a session: the last [`PAGE`] items plus `more` and `total`.
pub fn open(items: &[Item]) -> Value {
    open_page(items, PAGE)
}

pub fn open_page(items: &[Item], page: usize) -> Value {
    let total = items.len();
    let start = total.saturating_sub(page);
    json!({
        "items": Value::Array(items[start..].to_vec()),
        "more": total > page,
        "total": total,
    })
}

/// Same as [`open`], with the session view attached, matching `hub.open()`.
pub fn open_with_session(session: &Value, items: &[Item]) -> Value {
    let mut v = open(items);
    if let Some(o) = v.as_object_mut() {
        o.insert("session".into(), session.clone());
    }
    v
}

/// Items strictly before `before`. With `until`, starts four items before its
/// position, matching `hub.earlier()`.
pub fn earlier(items: &[Item], before: &str, until: Option<&str>) -> Value {
    earlier_page(items, before, until, PAGE)
}

pub fn earlier_page(
    items: &[Item],
    before: &str,
    until: Option<&str>,
    page: usize,
) -> Value {
    let Some(i) = items
        .iter()
        .position(|x| x.get("id").and_then(Value::as_str) == Some(before))
    else {
        return json!({ "items": [], "more": false });
    };
    let j = match until {
        Some(u) => {
            let idx = items
                .iter()
                .position(|x| x.get("id").and_then(Value::as_str) == Some(u))
                .map(|n| n as isize)
                .unwrap_or(-1);
            (idx - 4).max(0) as usize
        }
        None => i.saturating_sub(page),
    };
    let slice = if j < i && i <= items.len() {
        items[j..i].to_vec()
    } else {
        Vec::new()
    };
    json!({
        "items": Value::Array(slice),
        "more": j > 0,
    })
}

// ---------------------------------------------------------------- context

/// Context window size for a Claude model, matching `contextMax()`.
pub fn context_max(model: &str) -> i64 {
    let big = ["opus-5", "sonnet-5", "fable-5", "haiku-5"]
        .iter()
        .any(|p| model.contains(p))
        || ["opus-4-6", "opus-4-7", "opus-4-8"]
            .iter()
            .any(|p| model.contains(p))
        || model.contains("sonnet-4-6")
        || model.contains("[1m]");
    if big {
        1_000_000
    } else {
        200_000
    }
}

/// Response of the `context` RPC: the driver's context detail, or null.
pub fn context_detail(detail: Option<&Value>) -> Value {
    detail.cloned().unwrap_or(Value::Null)
}

pub fn context(detail: Option<&Value>) -> Value {
    context_detail(detail)
}

// ---------------------------------------------------------------- small helpers

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() > max {
        s.chars().take(max).collect()
    } else {
        s.to_string()
    }
}

fn one_line(s: &str, max: usize) -> String {
    let joined = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&joined, max)
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn value_to_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f as i64)),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn ts_of(r: &Value, fallback: i64) -> i64 {
    if let Some(s) = r.get("timestamp").and_then(Value::as_str) {
        if let Some(ms) = parse_iso_ms(s) {
            return ms;
        }
    }
    if let Some(n) = r.get("timestamp").and_then(value_to_i64) {
        return n;
    }
    r.get("_ts")
        .and_then(value_to_i64)
        .or_else(|| r.get("ts").and_then(value_to_i64))
        .unwrap_or(fallback)
}

fn is_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date, rest) = s.split_once('T').or_else(|| s.split_once(' '))?;
    let mut dp = date.split('-');
    let y: i64 = dp.next()?.parse().ok()?;
    let mo: i64 = dp.next()?.parse().ok()?;
    let d: i64 = dp.next()?.parse().ok()?;
    let (time, off_min) = if let Some(t) = rest.strip_suffix('Z').or_else(|| rest.strip_suffix('z')) {
        (t, 0i64)
    } else if let Some(idx) = rest[1..]
        .find(|c| c == '+' || c == '-')
        .map(|n| n + 1)
    {
        let (t, off) = rest.split_at(idx);
        let sign = if off.starts_with('-') { -1 } else { 1 };
        let off = &off[1..];
        let (oh, om) = off.split_once(':').unwrap_or((off, "0"));
        let oh: i64 = oh.parse().ok()?;
        let om: i64 = om.parse().unwrap_or(0);
        (t, sign * (oh * 60 + om))
    } else {
        (rest, 0)
    };
    let (hms, frac) = match time.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (time, None),
    };
    let mut tp = hms.split(':');
    let h: i64 = tp.next()?.parse().ok()?;
    let mi: i64 = tp.next().unwrap_or("0").parse().ok()?;
    let sec: i64 = tp.next().unwrap_or("0").parse().ok()?;
    let millis = frac
        .map(|f| {
            let mut digits: String = f.chars().take_while(|c| c.is_ascii_digit()).collect();
            while digits.len() < 3 {
                digits.push('0');
            }
            digits.truncate(3);
            digits.parse::<i64>().unwrap_or(0)
        })
        .unwrap_or(0);
    let days = days_from_civil(y, mo, d);
    Some((((days * 24 + h) * 60 + mi) * 60 + sec) * 1000 + millis - off_min * 60_000)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_file(name: &str, content: &str) -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "baton-transcript-test-{}-{}-{}",
            std::process::id(),
            name,
            N.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("session.jsonl");
        let mut f = File::create(&p).unwrap();
        f.write_all(content.as_bytes()).unwrap();
        p
    }

    #[test]
    fn transcript_upserts_updates_and_detects_changes() {
        let mut t = Transcript::new();
        let a = json!({"k": "user", "id": "a", "ts": 1, "text": "hi"});
        let b = json!({"k": "text", "id": "b", "ts": 2, "text": "hello"});
        assert_eq!(t.upsert(vec![a.clone(), b.clone()]).len(), 2);
        assert_eq!(t.len(), 2);
        assert_eq!(t.get("a"), Some(&a));

        // Unchanged items are not reported.
        assert!(t.upsert(vec![a.clone(), b.clone()]).is_empty());

        // Changed item replaces in place and is reported.
        let a2 = json!({"k": "user", "id": "a", "ts": 1, "text": "hi!"});
        let changed = t.upsert(vec![a2.clone()]);
        assert_eq!(changed, vec![a2.clone()]);
        assert_eq!(t.get("a"), Some(&a2));
        assert_eq!(t.items[0], a2);

        // A late partial delta never overwrites the finished item.
        let delta = json!({"k": "text", "id": "b", "ts": 2, "text": "partial", "partial": true});
        assert!(t.upsert(vec![delta]).is_empty());
        assert_eq!(t.get("b"), Some(&b));

        // A finished item does replace a partial one.
        let partial = json!({"k": "text", "id": "c", "ts": 3, "text": "typing", "partial": true});
        t.upsert(vec![partial]);
        let final_item = json!({"k": "text", "id": "c", "ts": 3, "text": "done"});
        assert_eq!(t.upsert(vec![final_item.clone()]), vec![final_item.clone()]);
        assert_eq!(t.get("c"), Some(&final_item));
    }

    #[test]
    fn transcript_remove_replaces_ids_and_sync_is_empty() {
        let mut t = Transcript::new();
        t.replace(vec![
            json!({"k": "text", "id": "a", "ts": 1, "text": "A"}),
            json!({"k": "text", "id": "b", "ts": 2, "text": "B"}),
            json!({"k": "text", "id": "c", "ts": 3, "text": "C"}),
        ]);
        assert!(t.remove("b"));
        assert!(!t.remove("missing"));
        assert_eq!(t.len(), 2);
        assert!(t.get("b").is_none());
        assert_eq!(t.get("c").unwrap()["text"], "C");
        // Position map was rebuilt: replacing c updates it, not the removed slot.
        let c2 = json!({"k": "text", "id": "c", "ts": 3, "text": "C2"});
        assert_eq!(t.upsert(vec![c2.clone()]), vec![c2]);
        assert_eq!(t.items[1]["text"], "C2");
        assert!(t.sync().is_empty());
        assert!(!t.moved);
    }

    #[test]
    fn upsert_accepts_references_and_slices() {
        let mut t = Transcript::new();
        let items = vec![json!({"k": "text", "id": "a", "ts": 1, "text": "A"})];
        assert_eq!(t.upsert(&items).len(), 1);
        assert_eq!(t.upsert(items.as_slice()).len(), 0);
    }

    #[test]
    fn read_records_skips_noise_and_handles_partial_lines() {
        let content = concat!(
            "{\"type\":\"progress\",\"n\":1}\n",
            "{\"type\":\"user\",\"uuid\":\"u1\",\"timestamp\":\"2026-12-23T10:00:00Z\",\"message\":{\"content\":\"hello\"}}\n",
            "\n",
            "not json\n",
            "{\"type\":\"assistant\",\"message\":{\"id\":\"m1\",\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}\n",
            "{\"type\":\"user\",\"uuid\":\"partial\""
        );
        let p = temp_file("records", content);
        let mut seen = Vec::new();
        let end = read_records(&p, 0, |r| seen.push(r["type"].as_str().unwrap().to_string())).unwrap();
        assert_eq!(seen, vec!["user", "assistant"]);
        // Offset stops before the incomplete trailing line.
        assert!(end < content.len() as u64);
        let got = fs::read(&p).unwrap();
        assert_eq!(&got[end as usize..], b"{\"type\":\"user\",\"uuid\":\"partial\"");

        // Appending the rest of the line resumes from the returned offset.
        let mut f = fs::OpenOptions::new().append(true).open(&p).unwrap();
        f.write_all(b",\"message\":{\"content\":\"tail\"}}\n").unwrap();
        let mut more = 0;
        let end2 = read_records(&p, end, |_| more += 1).unwrap();
        assert_eq!(more, 1);
        assert_eq!(end2, fs::metadata(&p).unwrap().len());
        // Reading from the end is a no-op.
        assert_eq!(read_records(&p, end2, |_| panic!("should not read")).unwrap(), end2);
        fs::remove_dir_all(p.parent().unwrap()).unwrap();
    }

    #[test]
    fn normalize_item_maps_prompt_note_and_defaults() {
        // `claude_parse::PromptNote` uses title/body; Item notes use text/body.
        let n = normalize_item(&json!({"k": "note", "id": "n1", "title": "Shell output", "body": "ok"})).unwrap();
        assert_eq!(n["k"], "note");
        assert_eq!(n["text"], "Shell output");
        assert_eq!(n["body"], "ok");
        assert_eq!(n["level"], "info");
        assert_eq!(n["ts"], 0);

        let t = normalize_item(&json!({"k": "tool", "id": "t1", "name": "Bash", "status": "ok"})).unwrap();
        assert_eq!(t["kind"], "other");
        assert_eq!(t["title"], "Bash");

        assert!(normalize_item(&json!({"k": "bogus", "id": "x", "ts": 1})).is_none());
        assert!(normalize_item(&json!({"k": "text", "ts": 1})).is_none());

        // Already-normalized items are unchanged apart from canonical fields.
        let item = json!({"k": "text", "id": "m1", "ts": 5, "text": "hello", "partial": true});
        assert_eq!(normalize_item(&item).unwrap(), item);
    }

    #[test]
    fn normalize_raw_claude_records() {
        let user = json!({
            "type": "user",
            "uuid": "u1",
            "timestamp": "2026-12-23T10:00:00Z",
            "message": {"content": "<system-reminder>hidden</system-reminder>Hello"}
        });
        let items = record_to_items(&user, 0);
        assert_eq!(items[0]["k"], "user");
        assert_eq!(items[0]["text"], "Hello");
        assert_eq!(items[0]["ts"], 1798020000000i64);

        let cmd = json!({
            "type": "user",
            "uuid": "u2",
            "timestamp": "2026-12-23T10:00:00Z",
            "message": {"content": "<command-name>status</command-name><command-args>--all</command-args>"}
        });
        assert_eq!(record_to_items(&cmd, 0)[0]["text"], "/status --all");

        let assistant = json!({
            "type": "assistant",
            "timestamp": "2026-12-23T10:00:03Z",
            "message": {
                "id": "m1",
                "model": "claude-opus-4-6",
                "content": [
                    {"type": "thinking", "thinking": "plan"},
                    {"type": "text", "text": "Answer"}
                ]
            }
        });
        let a = record_to_items(&assistant, 0);
        assert_eq!(a.len(), 2);
        assert_eq!(a[0]["k"], "think");
        assert_eq!(a[0]["id"], "m1:0");
        assert_eq!(a[1]["id"], "m1:1");
        assert_eq!(a[1]["model"], "claude-opus-4-6");

        // Sidechain records stay out of the main transcript, including records
        // whose isSidechain was removed for a subagent transcript.
        let side = json!({"type": "assistant", "isSidechain": true, "message": {"id": "s", "content": [{"type": "text", "text": "inner"}]}});
        assert!(record_to_items(&side, 0).is_empty());
        let mut fixed = side;
        fixed.as_object_mut().unwrap().remove("isSidechain");
        assert_eq!(record_to_items(&fixed, 0).len(), 1);
    }

    #[test]
    fn open_and_earlier_paginate_items() {
        let items: Vec<Item> = (0..200)
            .map(|i| json!({"k": "text", "id": format!("i{i}"), "ts": i, "text": format!("t{i}")}))
            .collect();
        let o = open(&items);
        assert_eq!(o["total"], 200);
        assert_eq!(o["more"], true);
        assert_eq!(o["items"].as_array().unwrap().len(), PAGE);
        assert_eq!(o["items"][0]["id"], "i40");
        assert_eq!(o["items"][PAGE - 1]["id"], "i199");

        let with = open_with_session(&json!({"uid": "a:1"}), &items);
        assert_eq!(with["session"]["uid"], "a:1");
        assert_eq!(with["total"], 200);

        let small: Vec<Item> = items[..3].to_vec();
        let so = open(&small);
        assert_eq!(so["more"], false);
        assert_eq!(so["items"].as_array().unwrap().len(), 3);

        let e = earlier(&items, "i190", None);
        assert_eq!(e["more"], true);
        assert_eq!(e["items"].as_array().unwrap().len(), PAGE);
        assert_eq!(e["items"][0]["id"], "i30");
        assert_eq!(e["items"][PAGE - 1]["id"], "i189");

        let e0 = earlier(&items, "i100", None);
        assert_eq!(e0["more"], false);
        assert_eq!(e0["items"].as_array().unwrap().len(), 100);
        assert_eq!(e0["items"][0]["id"], "i0");

        let e2 = earlier(&items, "i20", None);
        assert_eq!(e2["items"][0]["id"], "i0");
        assert_eq!(e2["more"], false);

        // `until` starts four items before its position.
        let e3 = earlier(&items, "i100", Some("i50"));
        assert_eq!(e3["items"].as_array().unwrap().len(), 54);
        assert_eq!(e3["items"][0]["id"], "i46");
        assert_eq!(e3["more"], true);

        // Missing ids produce an empty page; a missing `until` goes to the start.
        assert_eq!(earlier(&items, "missing", None), json!({"items": [], "more": false}));
        let e4 = earlier(&items, "i5", Some("missing"));
        assert_eq!(e4["more"], false);
        assert_eq!(e4["items"].as_array().unwrap().len(), 5);
    }

    #[test]
    fn subagent_path_sanitizes_and_reads_subagent_items() {
        let dir = std::env::temp_dir().join(format!(
            "baton-transcript-sub-{}-{}",
            std::process::id(),
            "path"
        ));
        let _ = fs::remove_dir_all(&dir);
        let session = dir.join("abc.jsonl");
        let sub = dir.join("abc").join("subagents");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("agent-safe_id.jsonl");
        fs::write(
            &file,
            concat!(
                "{\"type\":\"assistant\",\"isSidechain\":true,\"message\":{\"id\":\"m\",\"content\":[{\"type\":\"text\",\"text\":\"inner\"}]}}\n"
            ),
        )
        .unwrap();
        assert_eq!(subagent_path(session.to_str().unwrap(), "../safe_id"), file.to_str().map(str::to_string));
        assert!(subagent_path(session.to_str().unwrap(), "missing").is_none());
        let items = subagent_items(&file).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["text"], "inner");
        let via = subagent(session.to_str().unwrap(), "safe_id").unwrap();
        assert_eq!(via.len(), 1);
        assert!(subagent(session.to_str().unwrap(), "missing").is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn context_limits_match_model_names() {
        assert_eq!(context_max("claude-opus-5-5"), 1_000_000);
        assert_eq!(context_max("claude-sonnet-4-6"), 1_000_000);
        assert_eq!(context_max("claude-opus-4-8"), 1_000_000);
        assert_eq!(context_max("claude-haiku-5"), 1_000_000);
        assert_eq!(context_max("claude-opus-4-5"), 200_000);
        assert_eq!(context_max("claude-sonnet-4-5-20250514"), 200_000);
        assert_eq!(context_max("model[1m]"), 1_000_000);
        assert_eq!(context_detail(None), Value::Null);
        assert_eq!(context(Some(&json!({"used": 1}))), json!({"used": 1}));
    }

    #[test]
    fn claude_transcript_syncs_incrementally() {
        let p = temp_file(
            "sync",
            "{\"type\":\"assistant\",\"message\":{\"id\":\"m1\",\"content\":[{\"type\":\"text\",\"text\":\"one\"}]}}\n",
        );
        let mut t = ClaudeTranscript::new(&p);
        let first = t.sync().unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0]["text"], "one");
        assert!(t.sync().unwrap().is_empty());
        let mut f = fs::OpenOptions::new().append(true).open(&p).unwrap();
        f.write_all(b"{\"type\":\"assistant\",\"message\":{\"id\":\"m2\",\"content\":[{\"type\":\"text\",\"text\":\"two\"}]}}\n")
            .unwrap();
        let second = t.sync().unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0]["text"], "two");
        assert_eq!(t.items().len(), 2);
        fs::remove_dir_all(p.parent().unwrap()).unwrap();
    }
}
