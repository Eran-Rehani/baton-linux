//! Pure quota advice helpers matching `core/advice.ts`.
//!
//! Quota that expires unused is lost, so the subscription that resets first is
//! recommended first: the week decides, then the 5-hour window.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

pub const POOL: &str = "Claude/GPT";
/// Below this share a window counts as used up: the next request would run into the limit.
const SPENT: f64 = 3.0;
const HOUR_MS: f64 = 3_600_000.0;
const FAR_FUTURE: f64 = 1e15;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaWindow {
    pub label: String,
    pub used: Option<f64>,
    #[serde(rename = "resetsAt")]
    pub resets_at: Option<i64>,
    pub span: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Quota {
    pub windows: Vec<QuotaWindow>,
    #[serde(default)]
    pub overage: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Reserve {
    pub week: f64,
    pub five: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutlookState {
    Ok,
    Spent,
    Kept,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Outlook {
    pub state: OutlookState,
    pub week: Option<i64>,
    pub five: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdviceVerdict {
    Ok,
    Ask,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ranked {
    pub account: String,
    pub verdict: AdviceVerdict,
    pub state: OutlookState,
    pub week: Option<i64>,
    pub five: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReserveHit<'a> {
    pub window: &'a QuotaWindow,
    pub keep: f64,
}

fn is_week(w: &QuotaWindow) -> bool {
    w.span > 1000.0
}

fn is_claude_or_gpt(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    lower.contains("claude") || lower.contains("gpt")
}

/// The windows that limit one model. Antigravity counts Claude/GPT apart from Gemini.
pub fn limits<'a>(q: &'a Quota, model: &str) -> Vec<&'a QuotaWindow> {
    let apart = is_claude_or_gpt(model) && q.windows.iter().any(|w| w.scope.as_deref() == Some(POOL));
    let model_lower = model.to_ascii_lowercase();
    q.windows
        .iter()
        .filter(|w| match w.scope.as_deref() {
            Some(POOL) => apart,
            Some(scope) => model_lower.contains(&scope.to_ascii_lowercase()),
            None => !apart,
        })
        .collect()
}

/// Windows down to what the owner keeps in reserve, latest reset first.
pub fn at_reserve<'a>(q: &'a Quota, keep: Option<&Reserve>, model: &str) -> Vec<ReserveHit<'a>> {
    let Some(keep) = keep else {
        return Vec::new();
    };
    let mut hits: Vec<ReserveHit<'a>> = limits(q, model)
        .into_iter()
        .map(|w| ReserveHit {
            window: w,
            keep: if is_week(w) { keep.week } else { keep.five },
        })
        .filter(|x| {
            x.keep > 0.0
                && x.window
                    .used
                    .is_some_and(|used| 100.0 - used <= x.keep)
        })
        .collect();
    hits.sort_by(|a, b| {
        b.window
            .resets_at
            .unwrap_or(0)
            .cmp(&a.window.resets_at.unwrap_or(0))
    });
    hits
}

/// When a model can be used again: latest reset of the used-up windows.
pub fn usable_at(q: &Quota, model: &str) -> Option<i64> {
    limits(q, model)
        .into_iter()
        .filter(|w| w.used.is_some_and(|used| 100.0 - used < SPENT))
        .fold(None, |acc: Option<i64>, w| match w.resets_at {
            None => acc,
            Some(ts) => Some(acc.unwrap_or(0).max(ts)),
        })
}

/// Outlook for a quota reading (spent, kept at reserve, ok, or unknown).
pub fn outlook(q: &Quota, model: &str, keep: Option<&Reserve>) -> Outlook {
    let l = limits(q, model);
    let end = |week: bool| {
        l.iter()
            .find(|w| is_week(w) == week && w.resets_at.is_some())
            .and_then(|w| w.resets_at)
    };
    let spent = q.overage || l.iter().any(|w| w.used.is_some_and(|u| 100.0 - u < SPENT));
    let state = if l.is_empty() {
        OutlookState::Unknown
    } else if spent {
        OutlookState::Spent
    } else if !at_reserve(q, keep, model).is_empty() {
        OutlookState::Kept
    } else {
        OutlookState::Ok
    };
    Outlook {
        state,
        week: end(true),
        five: end(false),
    }
}

fn tier(r: &Ranked) -> u8 {
    match (r.verdict, r.state) {
        (AdviceVerdict::Deny, _) => 5,
        (_, OutlookState::Spent) => 4,
        (_, OutlookState::Kept) => 3,
        (AdviceVerdict::Ask, _) => 2,
        (_, OutlookState::Unknown) => 1,
        _ => 0,
    }
}

fn sooner(a: Option<i64>, b: Option<i64>) -> Ordering {
    if a == b {
        return Ordering::Equal;
    }
    let ha = (a.map(|v| v as f64).unwrap_or(FAR_FUTURE) / HOUR_MS).round() as i64;
    let hb = (b.map(|v| v as f64).unwrap_or(FAR_FUTURE) / HOUR_MS).round() as i64;
    ha.cmp(&hb)
}

/// Sorting comparator: usable and soonest-expiring first.
pub fn by_expiry(a: &Ranked, b: &Ranked) -> Ordering {
    tier(a)
        .cmp(&tier(b))
        .then_with(|| sooner(a.week, b.week))
        .then_with(|| sooner(a.five, b.five))
}

/// The window worth showing in one line: the week, unless the 5-hour window is about to stop work.
pub fn telling<'a>(l: &[&'a QuotaWindow]) -> Option<&'a QuotaWindow> {
    let week = l.iter().copied().find(|w| is_week(w));
    let five = l.iter().copied().find(|w| !is_week(w));
    if let Some(f) = five {
        if f.used.is_some_and(|u| u >= 80.0 && u > week.and_then(|w| w.used).unwrap_or(0.0)) {
            return Some(f);
        }
    }
    week.or(five)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(label: &str, used: Option<f64>, resets_at: Option<i64>, span: f64, scope: Option<&str>) -> QuotaWindow {
        QuotaWindow {
            label: label.into(),
            used,
            resets_at,
            span,
            scope: scope.map(str::to_string),
        }
    }

    #[test]
    fn limits_separates_claude_gpt_pool() {
        let q = Quota {
            windows: vec![
                win("5h", Some(20.0), Some(1000), 300.0, None),
                win("pool", Some(50.0), Some(2000), 300.0, Some(POOL)),
                win("fable", Some(10.0), Some(3000), 10080.0, Some("fable")),
            ],
            overage: false,
        };
        assert_eq!(limits(&q, "gemini-2.5").len(), 1);
        assert_eq!(limits(&q, "claude-3.7")[0].label, "pool");
        assert_eq!(limits(&q, "fable-1").len(), 2);
    }

    #[test]
    fn outlook_and_reserve_classification() {
        let q = Quota {
            windows: vec![
                win("week", Some(90.0), Some(10_000), 10080.0, None),
                win("five", Some(10.0), Some(5_000), 300.0, None),
            ],
            overage: false,
        };
        let keep = Reserve { week: 15.0, five: 5.0 };
        assert_eq!(outlook(&q, "", None).state, OutlookState::Ok);
        assert_eq!(outlook(&q, "", Some(&keep)).state, OutlookState::Kept);
        assert_eq!(at_reserve(&q, Some(&keep), "").len(), 1);
        assert_eq!(usable_at(&q, ""), None);

        let spent = Quota {
            windows: vec![win("week", Some(98.0), Some(99_000), 10080.0, None)],
            overage: false,
        };
        assert_eq!(outlook(&spent, "", None).state, OutlookState::Spent);
        assert_eq!(usable_at(&spent, ""), Some(99_000));
    }

    #[test]
    fn by_expiry_orders_tier_then_reset() {
        let mut items = vec![
            Ranked { account: "deny".into(), verdict: AdviceVerdict::Deny, state: OutlookState::Ok, week: Some(1), five: None },
            Ranked { account: "later".into(), verdict: AdviceVerdict::Ok, state: OutlookState::Ok, week: Some(10 * 3_600_000), five: None },
            Ranked { account: "sooner".into(), verdict: AdviceVerdict::Ok, state: OutlookState::Ok, week: Some(2 * 3_600_000), five: None },
            Ranked { account: "spent".into(), verdict: AdviceVerdict::Ok, state: OutlookState::Spent, week: Some(0), five: None },
        ];
        items.sort_by(by_expiry);
        let ids: Vec<&str> = items.iter().map(|r| r.account.as_str()).collect();
        assert_eq!(ids, vec!["sooner", "later", "spent", "deny"]);
    }

    #[test]
    fn telling_prefers_week_unless_five_hour_is_critical() {
        let w = win("week", Some(40.0), Some(10), 10080.0, None);
        let f_ok = win("5h", Some(50.0), Some(5), 300.0, None);
        let f_hot = win("5h", Some(85.0), Some(5), 300.0, None);
        assert_eq!(telling(&[&w, &f_ok]).unwrap().label, "week");
        assert_eq!(telling(&[&w, &f_hot]).unwrap().label, "5h");
    }
}
