//! Provider-neutral description of tool calls: what the UI shows on one line, plus diffs and to-dos.
//!
//! Mirrors `core/tools.ts` (tool call/result formatting, output and diff clipping, image blobs,
//! patch parsing) and carries the tool kind/icon/verb labels from `ui/Transcript.tsx`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex, OnceLock};

pub const OUT_MAX: usize = 14_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutOut {
    pub out: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub out_cut: Option<usize>,
}

/// Clip a tool result to the prefix and suffix that matter, noting the original length.
pub fn cut_out(s: &str) -> CutOut {
    let len = s.chars().count();
    if len <= OUT_MAX {
        return CutOut {
            out: own(s),
            out_cut: None,
        };
    }
    let head = OUT_MAX * 65 / 100;
    let tail = OUT_MAX * 35 / 100;
    let start: String = s.chars().take(head).collect();
    let end: String = s.chars().skip(len - tail).collect();
    CutOut {
        out: format!("{start}\n⋯\n{end}"),
        out_cut: Some(len),
    }
}

/// Images live in memory only while a transcript is open; the UI fetches them by id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Blob {
    pub mime: String,
    pub data: String,
}

#[derive(Debug, Clone, Default)]
pub struct Blobs {
    m: HashMap<String, Blob>,
    order: VecDeque<String>,
    size: usize,
    capacity: usize,
}

impl Blobs {
    pub const DEFAULT_CAPACITY: usize = 60_000_000;

    pub fn new() -> Self {
        Self {
            m: HashMap::new(),
            order: VecDeque::new(),
            size: 0,
            capacity: Self::DEFAULT_CAPACITY,
        }
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity,
            ..Self::new()
        }
    }

    pub fn put(&mut self, mime: &str, b64: &str) -> String {
        let id = blob_id(b64);
        if !self.m.contains_key(&id) {
            self.m.insert(
                id.clone(),
                Blob {
                    mime: mime.to_string(),
                    data: b64.to_string(),
                },
            );
            self.order.push_back(id.clone());
            self.size += b64.len();
            while self.size > self.capacity && self.m.len() > 1 {
                if let Some(k) = self.order.pop_front() {
                    if let Some(v) = self.m.remove(&k) {
                        self.size = self.size.saturating_sub(v.data.len());
                    }
                }
            }
        }
        id
    }

    pub fn get(&self, id: &str) -> Option<&Blob> {
        self.m.get(id)
    }

    pub fn len(&self) -> usize {
        self.m.len()
    }

    pub fn is_empty(&self) -> bool {
        self.m.is_empty()
    }
}

fn blob_id(b64: &str) -> String {
    let mut h = Sha256::new();
    h.update(b64.as_bytes());
    let d = h.finalize();
    let n = u64::from_be_bytes([d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7]]);
    if n == 0 {
        return "0".into();
    }
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut x = n;
    let mut out = Vec::new();
    while x > 0 {
        out.push(DIGITS[(x % 36) as usize] as char);
        x /= 36;
    }
    out.iter().rev().collect()
}

static BLOBS: OnceLock<Mutex<Blobs>> = OnceLock::new();

pub fn blobs() -> &'static Mutex<Blobs> {
    BLOBS.get_or_init(|| Mutex::new(Blobs::new()))
}

static SHOWN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn shown() -> &'static Mutex<HashSet<String>> {
    SHOWN.get_or_init(|| Mutex::new(HashSet::new()))
}

fn lock_shown() -> std::sync::MutexGuard<'static, HashSet<String>> {
    shown().lock().unwrap_or_else(|e| e.into_inner())
}

/// Image files that belong to a conversation. Nothing else on disk is served as a picture.
pub fn file_url(path: &str) -> String {
    lock_shown().insert(path.to_string());
    format!("/file?path={}", encode_uri_component(path))
}

pub fn may_show(path: &str) -> bool {
    if lock_shown().contains(path) {
        return true;
    }
    let root = data_dir().join("attachments");
    within(path, &root.to_string_lossy())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Img {
    pub mime: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

pub fn img_of(mime: &str, b64: &str, name: Option<&str>) -> Img {
    let id = blobs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .put(mime, b64);
    Img {
        mime: mime.to_string(),
        path: format!("/blob/{id}"),
        name: name.map(str::to_string),
    }
}

fn encode_uri_component(s: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if keep {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 15) as usize] as char);
        }
    }
    out
}

// ---------------------------------------------------------------- diffs

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub diff: String,
    pub add: usize,
    pub del: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Todo {
    pub text: String,
    pub status: String,
}

/// Unified diff of two texts (line LCS on the changed middle, 3 context lines).
/// `whole`: nothing is cut, for what the owner decides about.
pub fn make_diff(path: &str, a: &str, b: &str, start_line: usize, whole: bool) -> DiffFile {
    let av: Vec<&str> = if a.is_empty() {
        Vec::new()
    } else {
        a.strip_suffix('\n').unwrap_or(a).split('\n').collect()
    };
    let bv: Vec<&str> = if b.is_empty() {
        Vec::new()
    } else {
        b.strip_suffix('\n').unwrap_or(b).split('\n').collect()
    };
    let mut s = 0usize;
    while s < av.len() && s < bv.len() && av[s] == bv[s] {
        s += 1;
    }
    let mut e = 0usize;
    while e < av.len() - s && e < bv.len() - s && av[av.len() - 1 - e] == bv[bv.len() - 1 - e] {
        e += 1;
    }
    let x = &av[s..av.len() - e];
    let y = &bv[s..bv.len() - e];
    let mut mid: Vec<String>;
    if x.len().saturating_mul(y.len()) > 4_000_000 {
        mid = Vec::with_capacity(x.len() + y.len());
        mid.extend(x.iter().map(|l| format!("-{l}")));
        mid.extend(y.iter().map(|l| format!("+{l}")));
    } else {
        let n = x.len();
        let m = y.len();
        let w = m + 1;
        let mut t = vec![0u32; (n + 1) * w];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                t[i * w + j] = if x[i] == y[j] {
                    t[(i + 1) * w + j + 1] + 1
                } else {
                    t[(i + 1) * w + j].max(t[i * w + j + 1])
                };
            }
        }
        mid = Vec::new();
        let mut i = 0usize;
        let mut j = 0usize;
        while i < n && j < m {
            if x[i] == y[j] {
                mid.push(format!(" {}", x[i]));
                i += 1;
                j += 1;
            } else if t[(i + 1) * w + j] >= t[i * w + j + 1] {
                mid.push(format!("-{}", x[i]));
                i += 1;
            } else {
                mid.push(format!("+{}", y[j]));
                j += 1;
            }
        }
        while i < n {
            mid.push(format!("-{}", x[i]));
            i += 1;
        }
        while j < m {
            mid.push(format!("+{}", y[j]));
            j += 1;
        }
    }
    let mut all: Vec<String> = Vec::new();
    for l in &av[s.saturating_sub(3)..s] {
        all.push(format!(" {l}"));
    }
    all.extend(mid.iter().cloned());
    let after = av.len().saturating_sub(e);
    for l in &av[after..(after + 3).min(av.len())] {
        all.push(format!(" {l}"));
    }
    let at = s.saturating_sub(3) + start_line;
    let add = mid.iter().filter(|l| l.starts_with('+')).count();
    let del = mid.iter().filter(|l| l.starts_with('-')).count();
    let diff = if all.is_empty() {
        String::new()
    } else {
        let old_at = if av.is_empty() { 0 } else { at };
        let new_at = if bv.is_empty() { 0 } else { at };
        let body = if whole {
            all.join("\n")
        } else {
            cap_lines(&all, 600)
        };
        format!("@@ -{old_at} +{new_at} @@\n{body}")
    };
    DiffFile {
        path: path.to_string(),
        diff,
        add,
        del,
    }
}

fn clip_line(x: &str) -> String {
    if x.chars().count() > 600 {
        format!("{}…", x.chars().take(600).collect::<String>())
    } else {
        x.to_string()
    }
}

fn cap_lines(l: &[String], n: usize) -> String {
    let mut out: Vec<String> = Vec::new();
    let upto = l.len().min(n);
    for x in &l[..upto] {
        out.push(clip_line(x));
    }
    if l.len() > n {
        out.push(format!("⋯ {} more lines", l.len() - n));
    }
    out.join("\n")
}

pub fn patch_diff(path: &str, hunks: &[Value]) -> DiffFile {
    let mut add = 0usize;
    let mut del = 0usize;
    let mut out: Vec<String> = Vec::new();
    for h in hunks {
        out.push(format!(
            "@@ -{},{} +{},{} @@",
            num_or_undefined(h.get("oldStart")),
            num_or_undefined(h.get("oldLines")),
            num_or_undefined(h.get("newStart")),
            num_or_undefined(h.get("newLines"))
        ));
        if let Some(lines) = h.get("lines").and_then(Value::as_array) {
            for l in lines {
                let s = match l {
                    Value::String(s) => s.clone(),
                    _ => js_string(l),
                };
                if s.starts_with('+') {
                    add += 1;
                } else if s.starts_with('-') {
                    del += 1;
                }
                out.push(s);
            }
        }
    }
    DiffFile {
        path: path.to_string(),
        diff: cap_lines(&out, 600),
        add,
        del,
    }
}

pub fn patch_diff_json(path: &str, hunks: &Value) -> DiffFile {
    match hunks.as_array() {
        Some(a) => patch_diff(path, a),
        None => patch_diff(path, &[]),
    }
}

fn num_or_undefined(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Number(n)) => js_number(n),
        Some(Value::Null) => "null".into(),
        Some(other) => js_string(other),
    }
}

fn is_diff_header(l: &str) -> bool {
    l.starts_with("diff --git")
        || l.starts_with("index ")
        || l.starts_with("--- ")
        || l.starts_with("+++ ")
        || l.starts_with("new file")
        || l.starts_with("deleted file")
        || l.starts_with("old mode")
        || l.starts_with("new mode")
        || l.starts_with("similarity")
        || l.starts_with("rename ")
        || l.starts_with("Binary ")
}

pub fn count_diff(path: &str, diff: &str) -> DiffFile {
    // Headers end at the first hunk. After it, "--- x" is a removed line that begins with "-- ", not a header.
    let raw = diff.strip_suffix('\n').unwrap_or(diff);
    let all: Vec<&str> = raw.split('\n').collect();
    let hunk = all.iter().position(|l| l.starts_with("@@"));
    let lines: Vec<String> = all
        .iter()
        .enumerate()
        .filter(|(i, l)| hunk.map(|h| *i >= h).unwrap_or(false) || !is_diff_header(l))
        .map(|(_, l)| (*l).to_string())
        .collect();
    let add = lines.iter().filter(|l| l.starts_with('+')).count();
    let del = lines.iter().filter(|l| l.starts_with('-')).count();
    DiffFile {
        path: path.to_string(),
        diff: cap_lines(&lines, 600),
        add,
        del,
    }
}

// ---------------------------------------------------------------- tool names

const FILE_KEYS: &[&str] = &[
    "file_path",
    "filePath",
    "path",
    "notebook_path",
    "absolute_path",
    "AbsolutePath",
    "TargetFile",
];

fn short_value(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(p)) => tilde(p),
        _ => String::new(),
    }
}

fn short_str(p: Option<&str>) -> String {
    p.map(tilde).unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolView {
    pub kind: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<DiffFile>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub todos: Option<Vec<Todo>>,
}

fn get<'a>(obj: &'a Value, key: &str) -> Option<&'a Value> {
    obj.as_object().and_then(|m| m.get(key))
}

fn get_nn<'a>(obj: &'a Value, key: &str) -> Option<&'a Value> {
    get(obj, key).filter(|v| !v.is_null())
}

fn first_nn<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| get_nn(obj, k))
}

fn js_number(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    if let Some(f) = n.as_f64() {
        if f.fract() == 0.0 && f.abs() < 1e15 {
            return format!("{}", f as i64);
        }
        return format!("{f}");
    }
    n.to_string()
}

fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                _ => js_string(x),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn first_string(obj: &Value, keys: &[&str]) -> String {
    first_nn(obj, keys).map(js_string).unwrap_or_default()
}

fn empty_object() -> Value {
    Value::Object(Default::default())
}

pub fn describe_tool(name: &str, input: &Value) -> ToolView {
    let empty = empty_object();
    let obj = match input {
        Value::Object(_) | Value::Array(_) => input,
        _ => &empty,
    };
    let n = name.to_lowercase();
    let n = n.strip_prefix("functions.").unwrap_or(&n);
    let file = first_nn(obj, FILE_KEYS);

    if matches!(
        n,
        "bash"
            | "shell"
            | "exec_command"
            | "run_command"
            | "run_shell_command"
            | "local_shell"
            | "compute"
            | "powershell"
    ) {
        let cmd = match get_nn(obj, "command") {
            Some(Value::Array(a)) => a
                .iter()
                .map(|x| match x {
                    Value::Null => String::new(),
                    _ => js_string(x),
                })
                .collect::<Vec<_>>()
                .join(" "),
            Some(v) => js_string(v),
            None => first_string(obj, &["cmd", "CommandLine"]),
        };
        let desc = get_nn(obj, "description").filter(|v| truthy(v));
        let title_src = desc.map(js_string).unwrap_or_else(|| cmd.clone());
        return ToolView {
            kind: "shell".into(),
            title: one_line(&title_src, 140),
            detail: desc.map(|_| one_line(&cmd, 200)),
            input: Some(cmd),
            files: None,
            todos: None,
        };
    }

    if matches!(
        n,
        "edit"
            | "multiedit"
            | "notebookedit"
            | "str_replace"
            | "replace"
            | "apply_patch"
            | "patch"
    ) {
        let p = file.map(js_string).unwrap_or_default();
        let files: Option<Vec<DiffFile>> = if get(obj, "old_string").map(Value::is_string).unwrap_or(false)
            || get(obj, "oldString").map(Value::is_string).unwrap_or(false)
        {
            let old = get_nn(obj, "old_string")
                .or_else(|| get_nn(obj, "oldString"))
                .map(js_string)
                .unwrap_or_default();
            let new = get_nn(obj, "new_string")
                .or_else(|| get_nn(obj, "newString"))
                .map(js_string)
                .unwrap_or_default();
            Some(vec![make_diff(&p, &old, &new, 1, false)])
        } else if let Some(Value::Array(edits)) = get(obj, "edits") {
            let diffs: Vec<DiffFile> = edits
                .iter()
                .map(|e| {
                    let old = get_nn(e, "old_string")
                        .or_else(|| get_nn(e, "oldString"))
                        .map(js_string)
                        .unwrap_or_default();
                    let new = get_nn(e, "new_string")
                        .or_else(|| get_nn(e, "newString"))
                        .map(js_string)
                        .unwrap_or_default();
                    make_diff(&p, &old, &new, 1, false)
                })
                .collect();
            Some(vec![merge_diffs(&p, &diffs)])
        } else {
            let patch = get_nn(obj, "patch")
                .or_else(|| get_nn(obj, "patchText"))
                .or_else(|| get_nn(obj, "input"));
            match patch {
                Some(Value::String(s)) => Some(parse_patch_text(s)),
                _ => None,
            }
        };
        let title = match &files {
            Some(f) if f.len() > 1 => format!("{} files", f.len()),
            Some(f) => {
                let raw = if !p.is_empty() {
                    Some(p.as_str())
                } else {
                    f.first().map(|x| x.path.as_str())
                };
                let s = short_str(raw);
                if s.is_empty() {
                    name.to_string()
                } else {
                    s
                }
            }
            None => {
                let s = if !p.is_empty() { tilde(&p) } else { String::new() };
                if s.is_empty() {
                    name.to_string()
                } else {
                    s
                }
            }
        };
        return ToolView {
            kind: "edit".into(),
            title,
            detail: None,
            input: None,
            files,
            todos: None,
        };
    }

    if matches!(n, "write" | "write_file" | "create_file") {
        let files = match get(obj, "content") {
            Some(Value::String(c)) => {
                let path = file
                    .map(js_string)
                    .unwrap_or_else(|| "undefined".to_string());
                Some(vec![make_diff(&path, "", c, 1, false)])
            }
            _ => None,
        };
        return ToolView {
            kind: "write".into(),
            title: short_value(file),
            detail: None,
            input: None,
            files,
            todos: None,
        };
    }

    if matches!(n, "read" | "read_file" | "view_file" | "read_many_files") {
        let title = {
            let s = short_value(file);
            if !s.is_empty() {
                s
            } else {
                let json = serde_json::to_string(obj).unwrap_or_default();
                one_line(&json, 80)
            }
        };
        let detail = get_nn(obj, "offset").filter(|v| truthy(v)).map(|v| {
            let off = match v {
                Value::String(s) => s.clone(),
                other => js_string(other),
            };
            format!("from line {off}")
        });
        return ToolView {
            kind: "read".into(),
            title,
            detail,
            input: None,
            files: None,
            todos: None,
        };
    }

    if matches!(
        n,
        "grep" | "search" | "codesearch" | "search_file_content" | "grep_search"
    ) {
        let title = first_nn(obj, &["pattern", "query", "Query"])
            .map(js_string)
            .unwrap_or_default();
        let short_path = short_value(file);
        let detail = if !short_path.is_empty() {
            Some(short_path)
        } else if let Some(g) = get(obj, "glob").filter(|v| truthy(v)) {
            Some(js_string(g))
        } else {
            get(obj, "include")
                .filter(|v| !v.is_null())
                .map(js_string)
        };
        return ToolView {
            kind: "search".into(),
            title,
            detail,
            input: None,
            files: None,
            todos: None,
        };
    }

    if matches!(
        n,
        "glob" | "list" | "ls" | "find_by_name" | "list_dir" | "list_directory"
    ) {
        let title = match get_nn(obj, "pattern") {
            Some(v) => js_string(v),
            None => short_value(first_nn(obj, &["path", "DirectoryPath"])),
        };
        return ToolView {
            kind: "search".into(),
            title,
            detail: Some(short_value(get_nn(obj, "path"))),
            input: None,
            files: None,
            todos: None,
        };
    }

    if matches!(n, "websearch" | "web_search" | "google_web_search" | "search_web") {
        let title = first_nn(obj, &["query", "search_query"])
            .map(js_string)
            .unwrap_or_else(|| "Web search".to_string());
        return ToolView {
            kind: "web".into(),
            title,
            detail: None,
            input: None,
            files: None,
            todos: None,
        };
    }

    if matches!(n, "webfetch" | "web_fetch" | "fetch" | "read_url_content") {
        let title = first_nn(obj, &["url", "Url"])
            .map(js_string)
            .unwrap_or_default();
        let detail = get_nn(obj, "prompt").filter(|v| truthy(v)).map(|p| {
            let s = match p {
                Value::String(s) => s.clone(),
                other => js_string(other),
            };
            one_line(&s, 140)
        });
        return ToolView {
            kind: "web".into(),
            title,
            detail,
            input: None,
            files: None,
            todos: None,
        };
    }

    if matches!(n, "agent" | "task" | "subagent" | "delegate") {
        let title = first_nn(obj, &["description", "title"])
            .map(js_string)
            .unwrap_or_else(|| "Subagent".to_string());
        let detail = first_string(obj, &["subagent_type", "agent", "model"]);
        let input = get_nn(obj, "prompt").filter(|v| truthy(v)).map(|p| {
            let s = match p {
                Value::String(s) => s.clone(),
                other => js_string(other),
            };
            clip(&s, 6000)
        });
        return ToolView {
            kind: "agent".into(),
            title,
            detail: Some(detail),
            input,
            files: None,
            todos: None,
        };
    }

    if matches!(n, "todowrite" | "update_plan" | "todo_write" | "write_todos") {
        let list = get_nn(obj, "todos")
            .or_else(|| get_nn(obj, "plan"))
            .and_then(Value::as_array);
        let todos: Vec<Todo> = list
            .map(|arr| {
                arr.iter()
                    .map(|t| {
                        let text = first_string(t, &["content", "step", "text", "description"]);
                        let status = match get(t, "status") {
                            Some(Value::Null) => "null".to_string(),
                            Some(v) => js_string(v),
                            None => "undefined".to_string(),
                        };
                        let st = if status.contains("prog") {
                            "in_progress"
                        } else if status.contains("compl") || status.contains("done") {
                            "completed"
                        } else {
                            "pending"
                        };
                        Todo {
                            text,
                            status: st.to_string(),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        let done = todos.iter().filter(|t| t.status == "completed").count();
        return ToolView {
            kind: "todo".into(),
            title: format!("{done} of {} done", todos.len()),
            detail: None,
            input: None,
            files: None,
            todos: Some(todos),
        };
    }

    if n == "taskcreate" {
        let title = first_nn(obj, &["subject", "description"])
            .map(js_string)
            .unwrap_or_else(|| "New task".to_string());
        return ToolView {
            kind: "todo".into(),
            title,
            detail: None,
            input: None,
            files: None,
            todos: None,
        };
    }

    if n == "taskupdate" {
        let task_id = first_nn(obj, &["taskId"]).map(js_string).unwrap_or_default();
        let status_part = get_nn(obj, "status").filter(|v| truthy(v)).map(|v| {
            let s = match v {
                Value::String(s) => s.clone(),
                other => js_string(other),
            };
            format!(" → {}", s.replacen('_', " ", 1))
        });
        return ToolView {
            kind: "todo".into(),
            title: format!("Task {task_id}{}", status_part.unwrap_or_default()),
            detail: None,
            input: None,
            files: None,
            todos: None,
        };
    }

    if n == "exitplanmode" || n == "exit_plan_mode" {
        let input = get(obj, "plan").and_then(Value::as_str).map(str::to_string);
        return ToolView {
            kind: "plan".into(),
            title: "Plan ready".into(),
            detail: None,
            input,
            files: None,
            todos: None,
        };
    }

    if n == "askuserquestion" || n == "question" {
        let joined = match get_nn(obj, "questions").and_then(Value::as_array) {
            Some(qs) => qs
                .iter()
                .map(|q| match get(q, "question") {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => js_string(v),
                })
                .collect::<Vec<_>>()
                .join(" · "),
            None => String::new(),
        };
        let title = one_line(
            if joined.is_empty() { "Question" } else { &joined },
            200,
        );
        return ToolView {
            kind: "ask".into(),
            title,
            detail: None,
            input: None,
            files: None,
            todos: None,
        };
    }

    if n == "skill" {
        let title = first_nn(obj, &["skill", "name"])
            .map(js_string)
            .unwrap_or_else(|| "skill".to_string());
        let detail = get(obj, "args")
            .filter(|v| !v.is_null())
            .map(js_string);
        return ToolView {
            kind: "other".into(),
            title,
            detail,
            input: None,
            files: None,
            todos: None,
        };
    }

    // Baton's own tools: what counts is the account and what is done there.
    if let Some(own) = own_connection_tool(n) {
        let conn = get_nn(obj, "connection")
            .filter(|v| truthy(v))
            .map(js_string)
            .unwrap_or_default();
        let name_s = conn.replace('-', " ");
        let at = cap_first(&name_s);
        if own == "connections" {
            return ToolView {
                kind: "mcp".into(),
                title: if !at.is_empty() {
                    format!("What {at} offers")
                } else {
                    "Connected accounts".into()
                },
                detail: None,
                input: None,
                files: None,
                todos: None,
            };
        }
        let empty_args = empty_object();
        let args = match get(obj, "arguments") {
            Some(v) if v.is_object() || v.is_array() => v,
            _ => &empty_args,
        };
        let what = [
            "subject", "query", "text", "title", "summary", "name", "path", "message",
        ]
        .iter()
        .find_map(|k| match get(args, k) {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            _ => None,
        });
        let tool = get(obj, "tool");
        if !tool.map(truthy).unwrap_or(false) {
            return ToolView {
                kind: "mcp".into(),
                title: if !at.is_empty() {
                    at
                } else {
                    "Connected account".into()
                },
                detail: None,
                input: None,
                files: None,
                todos: None,
            };
        }
        let tool_s = js_string(tool.unwrap()).replace('_', " ");
        let mut parts = vec![tool_s];
        if let Some(w) = what {
            if !w.is_empty() {
                parts.push(w);
            }
        }
        return ToolView {
            kind: "mcp".into(),
            title: one_line(&parts.join(": "), 140),
            detail: Some(at),
            input: pretty(args),
            files: None,
            todos: None,
        };
    }

    if n.starts_with("mcp__") {
        let parts: Vec<&str> = name.split("__").collect();
        let server = parts.get(1).copied().unwrap_or("");
        let t = if parts.len() > 2 {
            parts[2..].join("__")
        } else {
            String::new()
        };
        return ToolView {
            kind: "mcp".into(),
            title: t.replace('_', " "),
            detail: Some(server.replace('_', " ")),
            input: pretty(obj),
            files: None,
            todos: None,
        };
    }

    let main = first_nn(
        obj,
        &[
            "query",
            "description",
            "title",
            "file_path",
            "filePath",
            "path",
            "notebook_path",
            "absolute_path",
            "AbsolutePath",
            "TargetFile",
            "name",
            "command",
        ],
    );
    let title = match main {
        Some(Value::String(s)) => one_line(s, 140),
        _ => String::new(),
    };
    ToolView {
        kind: "other".into(),
        title,
        detail: None,
        input: pretty(obj),
        files: None,
        todos: None,
    }
}

fn own_connection_tool(n: &str) -> Option<&'static str> {
    for verb in ["use_connection", "connections"] {
        if let Some(before) = n.strip_suffix(verb) {
            let pre = before.trim_end_matches('_');
            let underscores = before.len() - pre.len();
            if underscores >= 1 && pre.ends_with("baton") {
                let at = pre.len() - "baton".len();
                if at == 0 || pre.as_bytes()[at - 1] == b'_' {
                    return Some(verb);
                }
            }
        }
    }
    None
}

fn cap_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn pretty(i: &Value) -> Option<String> {
    let raw = serde_json::to_string_pretty(i).ok()?;
    let one = raw
        .lines()
        .map(|line| {
            let spaces = line.len() - line.trim_start_matches(' ').len();
            let level = spaces / 2;
            let body = &line[spaces..];
            format!("{}{}", " ".repeat(level), body)
        })
        .collect::<Vec<_>>()
        .join("\n");
    if one.is_empty() || one == "{}" {
        None
    } else {
        Some(clip(&one, 4000))
    }
}

pub fn merge_diffs(path: &str, d: &[DiffFile]) -> DiffFile {
    DiffFile {
        path: path.to_string(),
        diff: d
            .iter()
            .map(|x| x.diff.as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        add: d.iter().map(|x| x.add).sum(),
        del: d.iter().map(|x| x.del).sum(),
    }
}

/// "*** Update File: x" envelopes used by apply_patch.
pub fn parse_patch_text(t: &str) -> Vec<DiffFile> {
    let mut out = Vec::new();
    let mut cur: Option<Vec<String>> = None;
    let mut path = String::new();
    fn flush(cur: &mut Option<Vec<String>>, path: &str, out: &mut Vec<DiffFile>) {
        if let Some(lines) = cur.take() {
            out.push(count_diff(path, &lines.join("\n")));
        }
    }
    for l in t.split('\n') {
        if let Some(p) = patch_envelope(l) {
            flush(&mut cur, &path, &mut out);
            path = p.trim().to_string();
            cur = Some(Vec::new());
            continue;
        }
        if l.starts_with("*** Begin Patch") || l.starts_with("*** End Patch") {
            continue;
        }
        if let Some(c) = cur.as_mut() {
            c.push(l.to_string());
        }
    }
    flush(&mut cur, &path, &mut out);
    out
}

fn patch_envelope(l: &str) -> Option<&str> {
    let rest = l.strip_prefix("*** ")?;
    for kind in ["Add", "Update", "Delete"] {
        if let Some(after) = rest.strip_prefix(kind) {
            if let Some(path) = after.strip_prefix(" File: ") {
                if !path.is_empty() {
                    return Some(path);
                }
            }
        }
    }
    None
}

pub fn tool_base(p: &str) -> String {
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

// ---------------------------------------------------------------- icon and label mapping

/// Map a provider tool name to the provider-neutral tool kind (also the UI icon name).
pub fn tool_kind(name: &str) -> &'static str {
    let low = name.to_lowercase();
    let n = low.strip_prefix("functions.").unwrap_or(&low);
    if matches!(
        n,
        "bash"
            | "shell"
            | "exec_command"
            | "run_command"
            | "run_shell_command"
            | "local_shell"
            | "compute"
            | "powershell"
    ) {
        "shell"
    } else if matches!(
        n,
        "edit"
            | "multiedit"
            | "notebookedit"
            | "str_replace"
            | "replace"
            | "apply_patch"
            | "patch"
    ) {
        "edit"
    } else if matches!(n, "write" | "write_file" | "create_file") {
        "write"
    } else if matches!(n, "read" | "read_file" | "view_file" | "read_many_files") {
        "read"
    } else if matches!(
        n,
        "grep"
            | "search"
            | "codesearch"
            | "search_file_content"
            | "grep_search"
            | "glob"
            | "list"
            | "ls"
            | "find_by_name"
            | "list_dir"
            | "list_directory"
    ) {
        "search"
    } else if matches!(
        n,
        "websearch"
            | "web_search"
            | "google_web_search"
            | "search_web"
            | "webfetch"
            | "web_fetch"
            | "fetch"
            | "read_url_content"
    ) {
        "web"
    } else if matches!(n, "agent" | "task" | "subagent" | "delegate") {
        "agent"
    } else if matches!(
        n,
        "todowrite" | "update_plan" | "todo_write" | "write_todos" | "taskcreate" | "taskupdate"
    ) {
        "todo"
    } else if n == "exitplanmode" || n == "exit_plan_mode" {
        "plan"
    } else if n == "askuserquestion" || n == "question" {
        "ask"
    } else if own_connection_tool(n).is_some() || n.starts_with("mcp__") {
        "mcp"
    } else {
        "other"
    }
}

/// The icon name used by the UI for a kind (unknown kinds fall back to `other`).
pub fn tool_icon(kind: &str) -> &'static str {
    match kind {
        "shell" => "shell",
        "edit" => "edit",
        "write" => "write",
        "read" => "read",
        "search" => "search",
        "web" => "web",
        "agent" => "agent",
        "todo" => "todo",
        "plan" => "plan",
        "ask" => "ask",
        "mcp" => "mcp",
        _ => "other",
    }
}

/// Past-tense label for a finished tool call (matches `VERB` in `ui/Transcript.tsx`).
pub fn tool_label(kind: &str) -> &'static str {
    match kind {
        "shell" => "Ran",
        "edit" => "Edited",
        "write" => "Wrote",
        "read" => "Read",
        "search" => "Searched",
        "web" => "Looked up",
        "agent" => "Subagent",
        "todo" => "Tasks",
        "plan" => "Plan",
        "ask" => "Asked",
        "mcp" => "Used",
        _ => "",
    }
}

/// Present-tense label for a running tool call (matches `NOW` in `ui/Transcript.tsx`).
pub fn tool_now_label(kind: &str) -> &'static str {
    match kind {
        "shell" => "Running",
        "edit" => "Editing",
        "write" => "Writing",
        "read" => "Reading",
        "search" => "Searching",
        "web" => "Looking up",
        "agent" => "Subagent",
        "mcp" => "Using",
        _ => "",
    }
}

// ---------------------------------------------------------------- small helpers (core/util.ts)

pub fn own(s: &str) -> String {
    // Owned copy; Rust owns its strings, unlike a JS slice that pins the original buffer.
    s.to_string()
}

pub fn home_dir() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string())
}

pub fn data_dir() -> std::path::PathBuf {
    if let Ok(d) = std::env::var("BATON_DATA") {
        if !d.is_empty() {
            return std::path::PathBuf::from(d);
        }
    }
    let home = home_dir();
    if cfg!(target_os = "macos") {
        return std::path::PathBuf::from(home).join("Library/Application Support/Baton");
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if xdg.starts_with('/') {
            return std::path::PathBuf::from(xdg).join("baton");
        }
    }
    std::path::PathBuf::from(home).join(".local/share/baton")
}

pub fn expand(p: &str) -> String {
    let home = home_dir();
    if p == "~" {
        home
    } else if let Some(rest) = p.strip_prefix("~/") {
        std::path::Path::new(&home)
            .join(rest)
            .to_string_lossy()
            .to_string()
    } else {
        p.to_string()
    }
}

pub fn tilde(p: &str) -> String {
    let home = home_dir();
    if p == home {
        "~".to_string()
    } else if let Some(rest) = p.strip_prefix(&(home.clone() + "/")) {
        format!("~/{rest}")
    } else {
        p.to_string()
    }
}

/// True when `path` is `root` or inside it.
pub fn within(path: &str, root: &str) -> bool {
    let r = expand(root).trim_end_matches('/').to_string();
    path == r || path.starts_with(&(r + "/"))
}

pub fn clip(s: &str, n: usize) -> String {
    let count = s.chars().count();
    if count > n {
        let cut: String = s.chars().take(n.saturating_sub(1)).collect();
        format!("{}…", cut.trim_end())
    } else {
        s.to_string()
    }
}

pub fn one_line(s: &str, n: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&collapsed, n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cut_out_keeps_short_and_clips_long_with_marker() {
        let short = cut_out("hello");
        assert_eq!(short.out, "hello");
        assert_eq!(short.out_cut, None);

        let long = format!("{}{}{}", "a".repeat(9100), "m".repeat(100), "z".repeat(4900));
        let c = cut_out(&long);
        assert_eq!(c.out_cut, Some(long.len()));
        assert_eq!(c.out.chars().count(), OUT_MAX + 2 + 1);
        assert!(c.out.starts_with(&"a".repeat(9100)));
        assert!(c.out.contains("\n⋯\n"));
        assert!(c.out.ends_with(&"z".repeat(4900)));
        assert!(c.out.len() > 9000);
    }

    #[test]
    fn make_diff_computes_hunks_context_and_counts() {
        let a = "a\nb\nc\nd\ne\n";
        let b = "a\nb\nC\nd\ne\nf\n";
        let d = make_diff("x.txt", a, b, 1, false);
        assert_eq!(d.path, "x.txt");
        assert_eq!(d.add, 2);
        assert_eq!(d.del, 1);
        assert!(d.diff.starts_with("@@ -1 +1 @@\n"));
        assert!(d.diff.contains("-c\n+C\n"));
        assert!(d.diff.contains(" d\n e\n+f"));

        let from_empty = make_diff("new.txt", "", "one\ntwo\n", 1, false);
        assert_eq!(from_empty.add, 2);
        assert_eq!(from_empty.del, 0);
        assert!(from_empty.diff.starts_with("@@ -0 +1 @@\n+one\n+two"));

        let to_empty = make_diff("gone.txt", "one\n", "", 1, false);
        assert_eq!(to_empty.add, 0);
        assert_eq!(to_empty.del, 1);
        assert!(to_empty.diff.starts_with("@@ -1 +0 @@\n-one"));
    }

    #[test]
    fn make_diff_caps_lines_and_long_lines_unless_whole() {
        let a = String::new();
        let b = (0..605)
            .map(|i| format!("line {i} {}", "x".repeat(700)))
            .collect::<Vec<_>>()
            .join("\n");
        let capped = make_diff("big.txt", &a, &b, 1, false);
        assert_eq!(capped.add, 605);
        assert!(capped.diff.contains("⋯ 5 more lines"));
        assert!(capped.diff.lines().count() <= 605);
        assert!(capped.diff.lines().any(|l| l.ends_with('…') && l.chars().count() == 601));

        let whole = make_diff("big.txt", &a, &b, 1, true);
        assert!(!whole.diff.contains("more lines"));
        assert_eq!(whole.diff.lines().count(), 606);
    }

    #[test]
    fn patch_diff_formats_hunks_and_counts() {
        let hunks = vec![
            json!({
                "oldStart": 1, "oldLines": 2,
                "newStart": 1, "newLines": 2,
                "lines": [" ctx", "-old", "+new"]
            }),
            json!({
                "oldStart": 5, "oldLines": 1,
                "newStart": 5, "newLines": 1,
                "lines": ["-gone", "+here"]
            }),
        ];
        let d = patch_diff("a.rs", &hunks);
        assert_eq!(d.add, 2);
        assert_eq!(d.del, 2);
        assert!(d.diff.starts_with("@@ -1,2 +1,2 @@\n ctx\n-old\n+new"));
        assert!(d.diff.contains("@@ -5,1 +5,1 @@"));

        let from_json = patch_diff_json("a.rs", &json!(hunks));
        assert_eq!(from_json, d);
    }

    #[test]
    fn count_diff_ignores_headers_before_hunk_but_keeps_deletions_after() {
        let raw = "diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n--- old line\n+++ new line\n";
        let d = count_diff("x", raw);
        assert_eq!(d.add, 1);
        assert_eq!(d.del, 1);
        assert_eq!(d.diff, "@@ -1,2 +1,2 @@\n a\n--- old line\n+++ new line");

        let no_hunk = count_diff("x", "index 1..2\n--- a/x\n+++ b/x\nplain\n");
        assert_eq!(no_hunk.diff, "plain");
        assert_eq!(no_hunk.add, 0);
    }

    #[test]
    fn parse_patch_text_splits_files_and_merges_diffs() {
        let text = "*** Begin Patch\n*** Update File: src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n*** Add File: src/b.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n*** End Patch\n";
        let files = parse_patch_text(text);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].path, "src/a.ts");
        assert_eq!((files[0].add, files[0].del), (1, 1));
        assert_eq!(files[1].path, "src/b.ts");
        assert_eq!((files[1].add, files[1].del), (2, 0));

        let merged = merge_diffs("all", &files);
        assert_eq!(merged.add, 3);
        assert_eq!(merged.del, 1);
        assert_eq!(merged.diff, format!("{}\n{}", files[0].diff, files[1].diff));
        assert!(parse_patch_text("no envelopes").is_empty());
    }

    #[test]
    fn describe_tool_shell_and_edit_and_write() {
        let v = describe_tool(
            "Bash",
            &json!({"command": ["ls", "-la"], "description": "List files"}),
        );
        assert_eq!(v.kind, "shell");
        assert_eq!(v.title, "List files");
        assert_eq!(v.detail.as_deref(), Some("ls -la"));
        assert_eq!(v.input.as_deref(), Some("ls -la"));

        let v = describe_tool("functions.edit", &json!({"file_path": "a.txt", "old_string": "a", "new_string": "b"}));
        assert_eq!(v.kind, "edit");
        assert_eq!(v.files.as_ref().unwrap()[0].add, 1);
        assert_eq!(v.files.as_ref().unwrap()[0].del, 1);
        let _ = v.title;

        let v = describe_tool("write", &json!({"file_path": "/tmp/x.txt", "content": "hi\n"}));
        assert_eq!(v.kind, "write");
        assert_eq!(v.files.as_ref().unwrap()[0].add, 1);

        let v = describe_tool("multiedit", &json!({"file_path": "p", "edits": [
            {"old_string": "a", "new_string": "b"},
            {"old_string": "c", "new_string": "d"}
        ]}));
        assert_eq!(v.files.as_ref().unwrap()[0].add, 2);
        assert_eq!(v.files.as_ref().unwrap()[0].del, 2);
    }

    #[test]
    fn describe_tool_read_search_web_agent() {
        let v = describe_tool("read_file", &json!({"file_path": "/tmp/a", "offset": 12}));
        assert_eq!(v.kind, "read");
        assert_eq!(v.detail.as_deref(), Some("from line 12"));

        let v = describe_tool("read", &json!({"file_path": "/tmp/a"}));
        assert_eq!(v.title, "/tmp/a");

        let v = describe_tool("grep", &json!({"pattern": "needle", "path": "/tmp", "glob": "*.rs"}));
        assert_eq!(v.kind, "search");
        assert_eq!(v.title, "needle");
        assert_eq!(v.detail.as_deref(), Some("/tmp"));

        let v = describe_tool("glob", &json!({"path": "/tmp"}));
        assert_eq!(v.kind, "search");
        assert_eq!(v.title, "/tmp");

        let v = describe_tool("websearch", &json!({"query": "baton"}));
        assert_eq!(v.kind, "web");
        assert_eq!(v.title, "baton");

        let v = describe_tool("webfetch", &json!({"url": "https://x", "prompt": "  read   it "}));
        assert_eq!(v.detail.as_deref(), Some("read it"));

        let v = describe_tool("agent", &json!({"description": "Check", "subagent_type": "explore", "prompt": "go"}));
        assert_eq!(v.kind, "agent");
        assert_eq!(v.title, "Check");
        assert_eq!(v.detail.as_deref(), Some("explore"));
        assert_eq!(v.input.as_deref(), Some("go"));
    }

    #[test]
    fn describe_tool_todos_plan_ask_skill() {
        let v = describe_tool(
            "todowrite",
            &json!({"todos": [
                {"content": "a", "status": "completed"},
                {"content": "b", "status": "in_progress"},
                {"content": "c", "status": "pending"}
            ]}),
        );
        assert_eq!(v.kind, "todo");
        assert_eq!(v.title, "1 of 3 done");
        let todos = v.todos.unwrap();
        assert_eq!(todos[1].status, "in_progress");

        let v = describe_tool("TaskUpdate", &json!({"taskId": 7, "status": "in_progress"}));
        assert_eq!(v.title, "Task 7 → in progress");

        let v = describe_tool("exit_plan_mode", &json!({"plan": "# Plan"}));
        assert_eq!(v.kind, "plan");
        assert_eq!(v.input.as_deref(), Some("# Plan"));

        let v = describe_tool("askuserquestion", &json!({"questions": [{"question": "A?"}, {"question": "B?"}]}));
        assert_eq!(v.kind, "ask");
        assert_eq!(v.title, "A? · B?");

        let v = describe_tool("skill", &json!({"skill": "pdf", "args": "--x"}));
        assert_eq!(v.kind, "other");
        assert_eq!(v.title, "pdf");
        assert_eq!(v.detail.as_deref(), Some("--x"));
    }

    #[test]
    fn describe_tool_mcp_and_baton_connections() {
        let v = describe_tool("mcp__github__list_issues", &json!({"owner": "x"}));
        assert_eq!(v.kind, "mcp");
        assert_eq!(v.detail.as_deref(), Some("github"));
        assert_eq!(v.title, "list issues");

        let v = describe_tool("mcp__baton__connections", &json!({"connection": "my-account"}));
        assert_eq!(v.kind, "mcp");
        assert_eq!(v.title, "What My account offers");

        let v = describe_tool(
            "mcp__baton__use_connection",
            &json!({"connection": "mail-box", "tool": "send_email", "arguments": {"subject": "Hi"}}),
        );
        assert_eq!(v.detail.as_deref(), Some("Mail box"));
        assert_eq!(v.title, "send email: Hi");
        assert!(v.input.as_deref().unwrap().contains("\"subject\""));

        let v = describe_tool("mcp__baton__use_connection", &json!({"tool": "x"}));
        assert_eq!(v.title, "x");
        let v = describe_tool("mcp__baton__use_connection", &json!({}));
        assert_eq!(v.title, "Connected account");
    }

    #[test]
    fn describe_tool_other_fallback_and_pretty_is_one_space_indented() {
        let v = describe_tool("custom_tool", &json!({"title": "Do  it", "n": 1}));
        assert_eq!(v.kind, "other");
        assert_eq!(v.title, "Do it");
        let input = v.input.unwrap();
        assert!(input.starts_with("{\n \"n\": 1"));
        assert!(!input.contains("\n  \"n\""));

        let v = describe_tool("custom", &json!({}));
        assert_eq!(v.title, "");
        assert_eq!(v.input, None);
    }

    #[test]
    fn blob_store_hashes_evicts_and_img_of_builds_url() {
        let mut b = Blobs::with_capacity(8);
        let id = b.put("image/png", "abcd");
        assert_eq!(b.get(&id).unwrap().mime, "image/png");
        assert_eq!(b.put("image/png", "abcd"), id);
        let id2 = b.put("image/png", "efgh");
        assert!(b.get(&id).is_some());
        let id3 = b.put("image/png", "ijkl");
        assert!(b.get(&id2).is_some());
        assert!(b.get(&id3).is_some());
        assert!(b.get(&id).is_none());

        let img = img_of("image/jpeg", "Zm9v", Some("shot"));
        assert_eq!(img.mime, "image/jpeg");
        assert_eq!(img.name.as_deref(), Some("shot"));
        let blob_id = img.path.strip_prefix("/blob/").unwrap();
        let g = blobs().lock().unwrap();
        assert_eq!(g.get(blob_id).unwrap().data, "Zm9v");
    }

    #[test]
    fn file_url_encodes_and_may_show_limits_to_conversation_files() {
        let url = file_url("/tmp/a b/#1.png");
        assert_eq!(url, "/file?path=%2Ftmp%2Fa%20b%2F%231.png");
        assert!(may_show("/tmp/a b/#1.png"));
        assert!(!may_show("/etc/passwd"));
        let att = data_dir().join("attachments/pic.png");
        assert!(may_show(&att.to_string_lossy()));
        assert!(within("/tmp/x", "/tmp/"));
        assert!(within("/tmp/xy", "/tmp"));
        assert!(!within("/tmpxy", "/tmp"));
    }

    #[test]
    fn helpers_clip_and_base() {
        assert_eq!(clip("hello world", 5), "hell…");
        assert_eq!(clip("abc", 5), "abc");
        assert_eq!(one_line("  a\n\t b   c ", 100), "a b c");
        assert_eq!(tool_base("/a/b/file.rs"), "file.rs");
        assert_eq!(tool_base("/a/b/"), "b");
        assert_eq!(tool_base("/"), "");
        assert_eq!(tool_base("plain"), "plain");
    }

    #[test]
    fn icon_and_label_mapping_matches_ui() {
        assert_eq!(tool_kind("functions.Bash"), "shell");
        assert_eq!(tool_kind("read_file"), "read");
        assert_eq!(tool_kind("mcp__baton__use_connection"), "mcp");
        assert_eq!(tool_kind("mystery"), "other");
        assert_eq!(tool_icon("edit"), "edit");
        assert_eq!(tool_icon("mystery"), "other");
        assert_eq!(tool_label("shell"), "Ran");
        assert_eq!(tool_label("web"), "Looked up");
        assert_eq!(tool_now_label("shell"), "Running");
        assert_eq!(tool_now_label("plan"), "");
    }
}
