use crate::baton_env::rid;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

const CODE_MS: i64 = 5 * 60_000;
const MAX_TRIES: u32 = 5;
const IDLE_MS: i64 = 90 * 86_400_000;
const AUDIT_RETENTION_MS: i64 = 60 * 86_400_000;
const LAST_SEEN_TOUCH_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    View,
    Act,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub scope: Scope,
    pub created_at: i64,
    pub last_seen: i64,
    pub push: Option<Subscription>,
    pub details: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingOffer {
    pub code: String,
    pub until: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Redeemed {
    pub cookie: String,
    pub device: Device,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub at: i64,
    pub device: String,
    pub action: String,
    pub target: String,
}

struct ActiveOffer {
    hash: String,
    scope: Scope,
    until: i64,
    tries: u32,
}

static OFFER: Mutex<Option<ActiveOffer>> = Mutex::new(None);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sha256_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    hex::encode(h.finalize())
}

fn same_ct(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn sanitize_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '.' | ',' | '\'' | '’' | '(' | ')' | '-'))
        .collect::<String>()
        .trim()
        .chars()
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "Phone".to_string()
    } else {
        cleaned
    }
}

pub fn begin_devices(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS devices(
            id TEXT PRIMARY KEY,
            name TEXT,
            hash TEXT,
            scope TEXT,
            createdAt INTEGER,
            lastSeen INTEGER,
            push TEXT,
            details INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS audit(
            at INTEGER,
            device TEXT,
            action TEXT,
            target TEXT
        );
        ",
    )?;
    conn.execute("DELETE FROM audit WHERE at < ?1", params![now_ms() - AUDIT_RETENTION_MS])?;
    Ok(())
}

pub fn offer_code(scope: Scope) -> PairingOffer {
    let mut raw = [0u8; 8];
    let _ = getrandom::getrandom(&mut raw);
    let n0 = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) % 10_000;
    let n1 = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) % 10_000;
    let code = format!("{n0:04}{n1:04}");
    let until = now_ms() + CODE_MS;
    if let Ok(mut guard) = OFFER.lock() {
        *guard = Some(ActiveOffer {
            hash: sha256_hex(&code),
            scope,
            until,
            tries: 0,
        });
    }
    PairingOffer { code, until }
}

pub fn cancel_code() {
    if let Ok(mut guard) = OFFER.lock() {
        *guard = None;
    }
}

pub fn pairing_until() -> Option<i64> {
    let guard = OFFER.lock().ok()?;
    let o = guard.as_ref()?;
    (o.until > now_ms()).then_some(o.until)
}

pub fn redeem(conn: &Connection, raw_code: &str, name: &str) -> Option<Redeemed> {
    let digits: String = raw_code.chars().filter(|c| c.is_ascii_digit()).collect();
    let scope = {
        let mut guard = OFFER.lock().ok()?;
        let o = guard.as_mut()?;
        if o.until < now_ms() {
            *guard = None;
            return None;
        }
        if !same_ct(&sha256_hex(&digits), &o.hash) {
            o.tries += 1;
            if o.tries >= MAX_TRIES {
                *guard = None;
            }
            return None;
        }
        let sc = o.scope;
        *guard = None;
        sc
    };
    let id = rid(12);
    let mut sec = [0u8; 32];
    getrandom::getrandom(&mut sec).ok()?;
    let secret = URL_SAFE_NO_PAD.encode(sec);
    let hash = sha256_hex(&secret);
    let now = now_ms();
    let clean_name = sanitize_name(name);
    let scope_str = if scope == Scope::Act { "act" } else { "view" };
    conn.execute(
        "INSERT INTO devices(id, name, hash, scope, createdAt, lastSeen, push, details) VALUES(?1,?2,?3,?4,?5,?6,NULL,0)",
        params![id, clean_name, hash, scope_str, now, now],
    )
    .ok()?;
    Some(Redeemed {
        cookie: format!("{id}.{secret}"),
        device: Device {
            id,
            name: clean_name,
            scope,
            created_at: now,
            last_seen: now,
            push: None,
            details: false,
        },
    })
}

pub fn authenticate(conn: &Connection, cookie: Option<&str>) -> Option<Device> {
    let raw = cookie?;
    let (id, secret) = raw.split_once('.')?;
    if id.len() != 12 || !id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7')) {
        return None;
    }
    if secret.len() != 43 || !secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return None;
    }
    let row = conn
        .query_row(
            "SELECT name, hash, scope, createdAt, lastSeen, push, details FROM devices WHERE id=?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, i64>(6)?,
                ))
            },
        )
        .ok()?;
    if !same_ct(&sha256_hex(secret), &row.1) {
        return None;
    }
    let now = now_ms();
    if now - row.4 > IDLE_MS {
        let _ = conn.execute("DELETE FROM devices WHERE id=?1", params![id]);
        return None;
    }
    let last_seen = if now - row.4 > LAST_SEEN_TOUCH_MS {
        let _ = conn.execute("UPDATE devices SET lastSeen=?1 WHERE id=?2", params![now, id]);
        now
    } else {
        row.4
    };
    Some(Device {
        id: id.to_string(),
        name: row.0,
        scope: if row.2 == "act" { Scope::Act } else { Scope::View },
        created_at: row.3,
        last_seen,
        push: row.5.and_then(|s| serde_json::from_str(&s).ok()),
        details: row.6 != 0,
    })
}

pub fn record(conn: &Connection, device: &str, action: &str, target: &str) {
    let clipped: String = target.chars().take(200).collect();
    let _ = conn.execute(
        "INSERT INTO audit(at, device, action, target) VALUES(?1,?2,?3,?4)",
        params![now_ms(), device, action, clipped],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_redeem_and_auth_roundtrip() {
        let conn = Connection::open_in_memory().unwrap();
        begin_devices(&conn).unwrap();
        let offer = offer_code(Scope::Act);
        assert_eq!(offer.code.len(), 8);
        assert!(redeem(&conn, "00000000", "Pixel").is_none());
        let formatted = format!("{}-{}", &offer.code[..4], &offer.code[4..]);
        let r = redeem(&conn, &formatted, "Pixel 9").unwrap();
        let d = authenticate(&conn, Some(&r.cookie)).unwrap();
        assert_eq!(d.name, "Pixel 9");
        assert_eq!(d.scope, Scope::Act);
        assert!(authenticate(&conn, Some("bad.cookie")).is_none());
    }
}
