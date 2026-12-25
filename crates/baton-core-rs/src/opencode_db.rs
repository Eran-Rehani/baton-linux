//! Read-only SQLite reader for OpenCode sessions, mirroring `core/opencode-db.ts`.
//!
//! Reads `~/.local/share/opencode/opencode.db` with `SQLITE_OPEN_READ_ONLY` and
//! `PRAGMA query_only=1` so OpenCode's live database is never mutated.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Default OpenCode database path (`~/.local/share/opencode/opencode.db`).
pub fn default_oc_db() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    PathBuf::from(home).join(".local/share/opencode/opencode.db")
}

/// Opens an OpenCode database read-only, returning `None` if missing or lacking `session_v2`.
pub fn open_oc_db(path: &Path) -> Option<Connection> {
    if !path.exists() {
        return None;
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1500));
    let _ = conn.execute_batch("PRAGMA query_only=1;");
    let has_table: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_v2'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()?;
    has_table.map(|_| conn)
}

/// Latest modification timestamp (ms since epoch) of the DB or its `-wal` sibling.
pub fn oc_stamp(path: &Path) -> i64 {
    let mtime_ms = |p: &Path| -> i64 {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    };
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    mtime_ms(path).max(mtime_ms(&wal))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcSession {
    pub id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub cost: Option<f64>,
    pub tin: i64,
    pub tout: i64,
    pub tcr: i64,
    pub tcw: i64,
    pub created: i64,
    pub updated: i64,
    pub busy: Option<i64>,
    pub idle: Option<i64>,
    pub archived: Option<i64>,
    pub outcome: Option<String>,
    pub turns: i64,
    pub tools: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcUsageRow {
    pub uid: String,
    pub day: String,
    pub model: Option<String>,
    pub tin: i64,
    pub tout: i64,
    pub tcr: i64,
    pub tcw: i64,
    pub cost: f64,
    pub msgs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OcText {
    pub id: String,
    pub role: String,
    pub ts: i64,
    pub text: String,
}

/// Root OpenCode sessions updated after `since` (ms).
pub fn oc_sessions(conn: &Connection, since: i64) -> Vec<OcSession> {
    let sql = "SELECT s.id, s.directory, s.title, s.agent, s.model, s.cost,
        COALESCE(s.tokens_input,0), COALESCE(s.tokens_output,0),
        COALESCE(s.tokens_cache_read,0), COALESCE(s.tokens_cache_write,0),
        COALESCE(s.time_created,0), COALESCE(s.time_updated,0),
        s.time_busy, s.time_idle, s.time_archived, s.idle_outcome,
        (SELECT count(*) FROM session_message m WHERE m.session_id=s.id AND m.type='user'),
        (SELECT count(*) FROM session_part p WHERE p.session_id=s.id AND p.type='tool')
        FROM session_v2 s
        WHERE s.parent_id IS NULL AND s.time_updated > ?1
        ORDER BY s.time_updated DESC";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let rows = stmt.query_map(params![since], |r| {
        Ok(OcSession {
            id: r.get(0)?,
            cwd: r.get(1)?,
            title: r.get(2)?,
            agent: r.get(3)?,
            model: r.get(4)?,
            cost: r.get(5)?,
            tin: r.get(6)?,
            tout: r.get(7)?,
            tcr: r.get(8)?,
            tcw: r.get(9)?,
            created: r.get(10)?,
            updated: r.get(11)?,
            busy: r.get(12)?,
            idle: r.get(13)?,
            archived: r.get(14)?,
            outcome: r.get(15)?,
            turns: r.get(16)?,
            tools: r.get(17)?,
        })
    });
    rows.map(|iter| iter.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

pub fn oc_ids(conn: &Connection) -> Vec<String> {
    let Ok(mut stmt) = conn.prepare("SELECT id FROM session_v2") else {
        return Vec::new();
    };
    stmt.query_map([], |r| r.get::<_, String>(0))
        .map(|iter| iter.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

pub fn oc_first(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT COALESCE(min(time_created), 0) FROM session_message",
        [],
        |r| r.get(0),
    )
    .unwrap_or(0)
}

/// Usage per day/model of whole session trees, attributed to the root session.
pub fn oc_usage(conn: &Connection, since: i64, until: i64) -> Vec<OcUsageRow> {
    let sql = "WITH RECURSIVE t(id,root) AS (
            SELECT id,id FROM session_v2 WHERE parent_id IS NULL
            UNION ALL
            SELECT s.id,t.root FROM session_v2 s JOIN t ON s.parent_id=t.id
        )
        SELECT t.root,
               date(m.time_created/1000,'unixepoch','localtime'),
               json_extract(m.data,'$.model.providerID')||'/'||json_extract(m.data,'$.model.id'),
               COALESCE(sum(json_extract(m.data,'$.tokens.input')),0),
               COALESCE(sum(json_extract(m.data,'$.tokens.output')),0),
               COALESCE(sum(json_extract(m.data,'$.tokens.cache.read')),0),
               COALESCE(sum(json_extract(m.data,'$.tokens.cache.write')),0),
               COALESCE(sum(json_extract(m.data,'$.cost')),0.0),
               count(*)
        FROM session_message m JOIN t ON t.id=m.session_id
        WHERE m.type='assistant' AND m.time_created >= ?1 AND m.time_created < ?2
        GROUP BY 1,2,3";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    stmt.query_map(params![since, until], |r| {
        Ok(OcUsageRow {
            uid: r.get(0)?,
            day: r.get(1)?,
            model: r.get(2)?,
            tin: r.get(3)?,
            tout: r.get(4)?,
            tcr: r.get(5)?,
            tcw: r.get(6)?,
            cost: r.get(7)?,
            msgs: r.get(8)?,
        })
    })
    .map(|iter| iter.filter_map(Result::ok).collect())
    .unwrap_or_default()
}

pub fn oc_texts(conn: &Connection, id: &str) -> Vec<OcText> {
    let mut out = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, time_created, json_extract(data,'$.text')
         FROM session_message WHERE session_id=?1 AND type='user'",
    ) {
        if let Ok(rows) = stmt.query_map(params![id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        }) {
            for row in rows.flatten() {
                if let Some(text) = row.2.filter(|t| !t.is_empty()) {
                    out.push(OcText {
                        id: row.0,
                        role: "user".into(),
                        ts: row.1,
                        text,
                    });
                }
            }
        }
    }
    if let Ok(mut stmt) = conn.prepare(
        "SELECT message_id||':'||ordinal, time_created, json_extract(data,'$.text')
         FROM session_part WHERE session_id=?1 AND type='text'",
    ) {
        if let Ok(rows) = stmt.query_map(params![id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        }) {
            for row in rows.flatten() {
                if let Some(text) = row.2.filter(|t| !t.is_empty()) {
                    out.push(OcText {
                        id: row.0,
                        role: "assistant".into(),
                        ts: row.1,
                        text,
                    });
                }
            }
        }
    }
    out
}

/// Incremental transcript reader for an OpenCode session.
#[derive(Debug, Default)]
pub struct OpenCodeTranscript {
    pub id: String,
    stamp: i64,
    pub hold: bool,
    pub items: Vec<Value>,
}

impl OpenCodeTranscript {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            stamp: 0,
            hold: false,
            items: Vec::new(),
        }
    }

    pub fn sync(&mut self, conn: &Connection) -> Vec<Value> {
        if self.hold {
            return Vec::new();
        }
        let v: i64 = conn
            .query_row(
                "SELECT COALESCE(time_updated,0) FROM session_v2 WHERE id=?1",
                params![self.id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0);
        let n: i64 = conn
            .query_row(
                "SELECT COALESCE(max(time_updated),0) FROM session_part WHERE session_id=?1",
                params![self.id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0);
        let s = v.max(n);
        if s == self.stamp {
            return Vec::new();
        }
        self.stamp = s;

        let mut parts: HashMap<String, Vec<(i64, String, i64, String)>> = HashMap::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, ordinal, type, time_created, data
             FROM session_part WHERE session_id=?1 ORDER BY message_id, ordinal",
        ) {
            if let Ok(rows) = stmt.query_map(params![self.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                ))
            }) {
                for row in rows.flatten() {
                    parts
                        .entry(row.0)
                        .or_default()
                        .push((row.1, row.2, row.3, row.4));
                }
            }
        }

        let mut out = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, type, time_created, data
             FROM session_message WHERE session_id=?1 ORDER BY seq",
        ) {
            if let Ok(rows) = stmt.query_map(params![self.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                for (mid, mtype, ts, data_str) in rows.flatten() {
                    let x: Value = serde_json::from_str(&data_str).unwrap_or(Value::Null);
                    match mtype.as_str() {
                        "user" => {
                            if let Some(t) = x.get("text").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                                out.push(serde_json::json!({"k":"user","id":mid,"ts":ts,"text":t}));
                            }
                        }
                        "synthetic" => {
                            let desc = x.get("description").and_then(Value::as_str).unwrap_or("Background update");
                            let body = clip(x.get("text").and_then(Value::as_str).unwrap_or(""), 6000);
                            out.push(serde_json::json!({"k":"note","id":mid,"ts":ts,"level":"info","text":desc,"body":body}));
                        }
                        "compaction" => {
                            out.push(serde_json::json!({"k":"note","id":mid,"ts":ts,"level":"info","text":"Context compacted","body":x.get("summary")}));
                        }
                        "model-switched" => {
                            let prev = x.pointer("/previous/id").and_then(Value::as_str);
                            let next = x.pointer("/model/id").and_then(Value::as_str).unwrap_or("");
                            let text = match prev {
                                Some(p) if !p.is_empty() => format!("Model: {p} → {next}"),
                                _ => format!("Model: {next}"),
                            };
                            out.push(serde_json::json!({"k":"note","id":mid,"ts":ts,"level":"info","text":text}));
                        }
                        "assistant" => {
                            let model = x.pointer("/model/id").and_then(Value::as_str);
                            if let Some(plist) = parts.get(&mid) {
                                for (ord, ptype, pts, pdata) in plist {
                                    let y: Value = serde_json::from_str(pdata).unwrap_or(Value::Null);
                                    let id = format!("{mid}:{ord}");
                                    match ptype.as_str() {
                                        "text" => {
                                            if let Some(t) = y.get("text").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                                                out.push(serde_json::json!({"k":"text","id":id,"ts":pts,"text":t,"model":model}));
                                            }
                                        }
                                        "reasoning" => {
                                            if let Some(t) = y.get("text").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                                                let ms = match (y.pointer("/time/completed").and_then(Value::as_i64), y.pointer("/time/created").and_then(Value::as_i64)) {
                                                    (Some(c), Some(s)) => Some(c - s),
                                                    _ => None,
                                                };
                                                out.push(serde_json::json!({"k":"think","id":id,"ts":pts,"text":t,"ms":ms}));
                                            }
                                        }
                                        "tool" => {
                                            let s = y.get("state").cloned().unwrap_or(Value::Null);
                                            let status = match s.get("status").and_then(Value::as_str) {
                                                Some("completed") => "ok",
                                                Some("error") => "err",
                                                _ => "run",
                                            };
                                            let name = y.get("name").and_then(Value::as_str).unwrap_or("");
                                            out.push(serde_json::json!({
                                                "k": "tool",
                                                "id": id,
                                                "ts": y.pointer("/time/created").and_then(Value::as_i64).unwrap_or(*pts),
                                                "end": y.pointer("/time/completed").and_then(Value::as_i64),
                                                "name": name,
                                                "status": status,
                                            }));
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            if let Some(err) = x.get("error").filter(|v| !v.is_null()) {
                                let msg = err
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .or_else(|| err.pointer("/data/message").and_then(Value::as_str))
                                    .map(str::to_string)
                                    .unwrap_or_else(|| err.to_string());
                                out.push(serde_json::json!({"k":"note","id":format!("{mid}:err"),"ts":ts,"level":"error","text":clip(&msg, 500)}));
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        self.items = out.clone();
        out
    }
}

fn clip(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, agent TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, time_archived INTEGER, idle_outcome TEXT);
             CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
             CREATE TABLE session_part(message_id TEXT, ordinal INTEGER, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
             INSERT INTO session_v2 VALUES('s1', NULL, '/tmp/proj', 'Demo', 'opencode', 'deepseek', 0.01, 10, 20, 0, 0, 1000, 2000, NULL, NULL, NULL, NULL);
             INSERT INTO session_v2 VALUES('s2', 's1', '/tmp/proj', 'Sub', 'opencode', 'deepseek', 0.02, 5, 5, 0, 0, 1100, 1500, NULL, NULL, NULL, NULL);
             INSERT INTO session_message VALUES('m1', 's1', 1, 'user', 1000, '{\"text\":\"hello\"}');
             INSERT INTO session_message VALUES('m2', 's1', 2, 'assistant', 1200, '{\"model\":{\"providerID\":\"p\",\"id\":\"m\"},\"tokens\":{\"input\":10,\"output\":20,\"cache\":{\"read\":0,\"write\":0}},\"cost\":0.01}');
             INSERT INTO session_message VALUES('m3', 's2', 1, 'assistant', 1300, '{\"model\":{\"providerID\":\"p\",\"id\":\"m\"},\"tokens\":{\"input\":5,\"output\":5,\"cache\":{\"read\":0,\"write\":0}},\"cost\":0.02}');
             INSERT INTO session_part VALUES('m2', 0, 's1', 'text', 1200, 2000, '{\"text\":\"world\"}');
             INSERT INTO session_part VALUES('m2', 1, 's1', 'tool', 1250, 2000, '{\"name\":\"shell\",\"state\":{\"status\":\"completed\"}}');",
        )
        .unwrap();
        conn
    }

    #[test]
    fn sessions_ids_first_and_texts() {
        let conn = seed_db();
        let sess = oc_sessions(&conn, 0);
        assert_eq!(sess.len(), 1);
        assert_eq!(sess[0].id, "s1");
        assert_eq!(sess[0].turns, 1);
        assert_eq!(sess[0].tools, 1);
        assert_eq!(oc_ids(&conn).len(), 2);
        assert_eq!(oc_first(&conn), 1000);
        let texts = oc_texts(&conn, "s1");
        assert_eq!(texts.len(), 2);
        assert!(texts.iter().any(|t| t.role == "user" && t.text == "hello"));
        assert!(texts.iter().any(|t| t.role == "assistant" && t.text == "world"));
    }

    #[test]
    fn usage_aggregates_subtree_to_root() {
        let conn = seed_db();
        let rows = oc_usage(&conn, 0, 5000);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].uid, "s1");
        assert_eq!(rows[0].tin, 15);
        assert_eq!(rows[0].tout, 25);
        assert_eq!(rows[0].msgs, 2);
    }

    #[test]
    fn transcript_syncs_and_caches_stamp() {
        let conn = seed_db();
        let mut tr = OpenCodeTranscript::new("s1");
        let first = tr.sync(&conn);
        assert_eq!(first.len(), 3);
        assert_eq!(first[0]["k"], "user");
        assert_eq!(first[1]["k"], "text");
        assert_eq!(first[2]["k"], "tool");
        assert!(tr.sync(&conn).is_empty());
    }
}
