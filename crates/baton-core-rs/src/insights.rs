use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct SessionMeta {
    pub account: String,
    pub cwd: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Bucket {
    pub key: String,
    pub tokens: i64,
    pub out: i64,
    pub cached: i64,
    pub cost: f64,
    pub unpriced: i64,
    pub msgs: i64,
    pub sessions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InsightsReport {
    pub from: String,
    pub days: Vec<Bucket>,
    pub accounts: Vec<Bucket>,
    pub models: Vec<Bucket>,
    pub projects: Vec<Bucket>,
    pub sessions: Vec<Bucket>,
    pub total: Option<Bucket>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    pub uid: String,
    pub item: String,
    pub role: String,
    pub ts: i64,
    pub snip: String,
}

struct Acc {
    key: String,
    tokens: i64,
    out: i64,
    cached: i64,
    cost: f64,
    unpriced: i64,
    msgs: i64,
    sessions: HashSet<String>,
    day: Option<String>,
    account: Option<String>,
    title: Option<String>,
}

impl Acc {
    fn new(key: String) -> Self {
        Self {
            key,
            tokens: 0,
            out: 0,
            cached: 0,
            cost: 0.0,
            unpriced: 0,
            msgs: 0,
            sessions: HashSet::new(),
            day: None,
            account: None,
            title: None,
        }
    }

    fn into_bucket(self) -> Bucket {
        Bucket {
            key: self.key,
            tokens: self.tokens,
            out: self.out,
            cached: self.cached,
            cost: self.cost,
            unpriced: self.unpriced,
            msgs: self.msgs,
            sessions: self.sessions.len(),
            day: self.day,
            account: self.account,
            title: self.title,
        }
    }
}

fn strip_date_suffix(model: &str) -> String {
    if model.len() > 9 {
        let (head, tail) = model.split_at(model.len() - 9);
        if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) {
            return head.to_string();
        }
    }
    model.to_string()
}

fn finalize(map: HashMap<String, Acc>, limit: usize) -> Vec<Bucket> {
    let mut v: Vec<Bucket> = map.into_values().map(Acc::into_bucket).collect();
    v.sort_by(|a, b| {
        b.cost
            .total_cmp(&a.cost)
            .then_with(|| b.tokens.cmp(&a.tokens))
    });
    v.truncate(limit);
    v
}

pub fn insights<F, P>(conn: &Connection, from_day: &str, row_of: F, project_of: P) -> rusqlite::Result<InsightsReport>
where
    F: Fn(&str) -> Option<SessionMeta>,
    P: Fn(&str) -> String,
{
    let mut stmt = conn.prepare(
        "SELECT uid, day, model, tin, tout, tcr, tcw, cost, msgs FROM usage WHERE day >= ?1",
    )?;
    let mut days_map = HashMap::<String, Acc>::new();
    let mut acc_map = HashMap::<String, Acc>::new();
    let mut mod_map = HashMap::<String, Acc>::new();
    let mut prj_map = HashMap::<String, Acc>::new();
    let mut ses_map = HashMap::<String, Acc>::new();
    let mut tot_map = HashMap::<String, Acc>::new();

    let rows = stmt.query_map(params![from_day], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, Option<f64>>(7)?,
            r.get::<_, i64>(8)?,
        ))
    })?;

    for row in rows.flatten() {
        let (uid, day, model, tin, tout, tcr, tcw, cost, msgs) = row;
        let Some(meta) = row_of(&uid) else {
            continue;
        };
        let tokens = tin + tout + tcr + tcw;
        let add = |m: &mut HashMap<String, Acc>, key: String, day_opt: Option<String>, acc_opt: Option<String>, title_opt: Option<String>| {
            let e = m.entry(key.clone()).or_insert_with(|| {
                let mut a = Acc::new(key);
                a.day = day_opt;
                a.account = acc_opt;
                a.title = title_opt;
                a
            });
            e.tokens += tokens;
            e.out += tout;
            e.cached += tcr;
            match cost {
                Some(c) => e.cost += c,
                None => e.unpriced += msgs,
            }
            e.msgs += msgs;
            e.sessions.insert(uid.clone());
        };
        add(&mut days_map, format!("{day}|{}", meta.account), Some(day.clone()), Some(meta.account.clone()), None);
        add(&mut acc_map, meta.account.clone(), None, None, None);
        add(&mut mod_map, strip_date_suffix(&model), None, None, None);
        let prj = project_of(&meta.cwd);
        add(&mut prj_map, if prj.is_empty() { "unknown".into() } else { prj }, None, None, None);
        add(&mut ses_map, uid.clone(), None, Some(meta.account.clone()), Some(meta.title.clone()));
        add(&mut tot_map, "all".into(), None, None, None);
    }

    let total = finalize(tot_map, 1).into_iter().next();
    Ok(InsightsReport {
        from: from_day.to_string(),
        days: finalize(days_map, 1000),
        accounts: finalize(acc_map, 1000),
        models: finalize(mod_map, 14),
        projects: finalize(prj_map, 14),
        sessions: finalize(ses_map, 12),
        total,
    })
}

/// FTS5 prefix search matching core/insights.ts (exact \x01 / \x02 snippet markers and recency boost).
pub fn search_with_recency<F>(conn: &Connection, query: &str, limit: usize, row_exists: F) -> Vec<SearchHit>
where
    F: Fn(&str) -> bool,
{
    let words: Vec<String> = query
        .trim()
        .split_whitespace()
        .map(|w| format!("\"{}\"", w.replace('"', "\"\"")))
        .collect();
    if words.is_empty() {
        return Vec::new();
    }
    let last = words.len() - 1;
    let mut parts = words;
    parts[last].push('*');
    let match_q = parts.join(" ");

    let sql = "
        SELECT m.uid, m.item, m.role, m.ts,
               snippet(fts, 0, char(1), char(2), '…', 18) AS snip
        FROM fts
        JOIN ftsmap m ON m.rowid = fts.rowid
        WHERE fts MATCH ?1
        ORDER BY bm25(fts) - (m.ts / 1000.0 - 1700000000) / 2.0e7
        LIMIT ?2
    ";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let rows = match stmt.query_map(params![match_q, (limit * 4) as i64], |r| {
        Ok(SearchHit {
            uid: r.get(0)?,
            item: r.get(1)?,
            role: r.get(2)?,
            ts: r.get(3)?,
            snip: r.get(4)?,
        })
    }) {
        Ok(it) => it,
        Err(_) => return Vec::new(),
    };
    rows.filter_map(Result::ok)
        .filter(|h| row_exists(&h.uid))
        .take(limit)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_date_suffix_merges_model_snapshots() {
        assert_eq!(strip_date_suffix("claude-sonnet-4-20250514"), "claude-sonnet-4");
        assert_eq!(strip_date_suffix("gpt-6.2-sol"), "gpt-6.2-sol");
    }
}
