//! SQLite storage for Baton, mirroring `core/db.ts` and Baton's live `baton.db` schema.
//!
//! The index tables (`sessions`, `files`, `usage`, `seen`, `fts`, `ftsmap`) are derived from
//! provider files and are rebuilt on a schema version change. Baton's own tables (`meta`,
//! `links`, `ensembles`, `triggers`, `kv`, `connections`, `connlog`, `devices`, `audit`,
//! `quota_samples`) are preserved across migrations.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Current schema version stored in `PRAGMA user_version` (matches `SCHEMA` in `core/db.ts`).
pub const SCHEMA_VERSION: i64 = 5;
/// Alias matching the constant name in `core/db.ts`.
pub const SCHEMA: i64 = SCHEMA_VERSION;

/// Derived tables that are dropped when the schema version changes.
pub const DERIVED_TABLES: &[&str] = &["sessions", "files", "usage", "fts", "ftsmap", "seen"];

/// Maximum characters of one searchable item stored in `fts`.
const FTS_TEXT_LIMIT: usize = 24_000;

/// All schema statements, kept byte-for-byte compatible with Baton's live `baton.db`.
const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sessions(
    uid TEXT PRIMARY KEY, account TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT, title TEXT, titleRank INTEGER DEFAULT 0, preview TEXT, firstPrompt TEXT,
    model TEXT, effort TEXT, access TEXT, created INTEGER, updated INTEGER, turns INTEGER DEFAULT 0, tools INTEGER DEFAULT 0,
    tokIn INTEGER DEFAULT 0, tokOut INTEGER DEFAULT 0, tokCacheR INTEGER DEFAULT 0, tokCacheW INTEGER DEFAULT 0, cost REAL, ctxUsed INTEGER DEFAULT 0, ctxMax INTEGER DEFAULT 0,
    origin TEXT, parent TEXT, path TEXT, branch TEXT, sig TEXT, timers TEXT);
CREATE INDEX IF NOT EXISTS s_updated ON sessions(updated DESC);
CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, uid TEXT, sub INTEGER, size INTEGER, mtime INTEGER, offset INTEGER, state TEXT);
CREATE TABLE IF NOT EXISTS usage(src TEXT, uid TEXT, day TEXT, model TEXT, tin INTEGER, tout INTEGER, tcr INTEGER, tcw INTEGER, cost REAL, msgs INTEGER, PRIMARY KEY(src, day, model)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS u_uid ON usage(uid);
CREATE TABLE IF NOT EXISTS seen(mid TEXT PRIMARY KEY, src TEXT) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS n_src ON seen(src);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, tokenize='unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS ftsmap(rowid INTEGER PRIMARY KEY, uid TEXT, item TEXT, role TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS f_uid ON ftsmap(uid);
CREATE TABLE IF NOT EXISTS meta(uid TEXT PRIMARY KEY, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, readAt INTEGER DEFAULT 0, title TEXT, note TEXT, conf TEXT);
CREATE TABLE IF NOT EXISTS links(id TEXT PRIMARY KEY, kind TEXT, a TEXT, b TEXT, at INTEGER, data TEXT);
CREATE TABLE IF NOT EXISTS ensembles(id TEXT PRIMARY KEY, at INTEGER, data TEXT);
CREATE TABLE IF NOT EXISTS triggers(id TEXT PRIMARY KEY, at INTEGER, state TEXT, data TEXT);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY, at INTEGER, data TEXT);
CREATE TABLE IF NOT EXISTS connlog(id INTEGER PRIMARY KEY, at INTEGER, conn TEXT, part TEXT, tool TEXT, look INTEGER, uid TEXT, account TEXT, state TEXT, ms INTEGER, what TEXT);
CREATE INDEX IF NOT EXISTS c_conn ON connlog(conn, id);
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
CREATE TABLE IF NOT EXISTS audit(at INTEGER, device TEXT, action TEXT, target TEXT);
CREATE TABLE IF NOT EXISTS quota_samples(account TEXT,window TEXT,at INTEGER,used REAL,resetsAt INTEGER,PRIMARY KEY(account,window,at)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS items(
    uid TEXT NOT NULL,
    id TEXT NOT NULL,
    k TEXT,
    ts INTEGER,
    data TEXT,
    PRIMARY KEY(uid, id)
) WITHOUT ROWID;
"#;

/// Default data directory, matching `data_dir()` in `baton-core-rs` and `core/util.ts`.
pub fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("BATON_DATA") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    if cfg!(target_os = "macos") {
        return home_dir().join("Library/Application Support/Baton");
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if xdg.starts_with('/') {
            return PathBuf::from(xdg).join("baton");
        }
    }
    home_dir().join(".local/share/baton")
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

/// Default database path: `$BATON_DATA/baton.db` (or the platform data directory).
pub fn default_db_path() -> PathBuf {
    data_dir().join("baton.db")
}

fn ensure_data_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        match fs::DirBuilder::new().recursive(true).mode(0o700).create(dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(e) => Err(e),
        }
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
    }
}

/// Apply the connection pragmas used by Baton (`core/db.ts`), plus `foreign_keys=ON`.
pub fn configure(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA busy_timeout=4000;
         PRAGMA temp_store=MEMORY;
         PRAGMA foreign_keys=ON;",
    )?;
    conn.busy_timeout(Duration::from_millis(4000))?;
    Ok(())
}

/// Open a Baton database, apply pragmas and migrate the schema.
///
/// `path` may be `":memory:"` for an in-memory database. A file database is chmodded to 0600.
pub fn open_db(path: impl AsRef<Path>) -> rusqlite::Result<Connection> {
    let path = path.as_ref();
    let conn = Connection::open(path)?;
    if path != Path::new(":memory:") {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
    }
    configure(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

/// Alias for [`open_db`].
pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Connection> {
    open_db(path)
}

/// Open the default database (`data_dir()/baton.db`), creating the data directory if needed.
pub fn open_default() -> rusqlite::Result<Connection> {
    let dir = data_dir();
    ensure_data_dir(&dir).map_err(|e| {
        rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some(e.to_string()),
        )
    })?;
    open_db(dir.join("baton.db"))
}

/// Open an existing database read-only, matching `open_ro()` in `main.rs`.
pub fn open_read_only(path: impl AsRef<Path>) -> rusqlite::Result<Connection> {
    let path = path.as_ref();
    if !path.is_file() {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some(format!("database not found: {}", path.display())),
        ));
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_millis(2000))?;
    Ok(conn)
}

/// Apply pragmas and migrate a connection in one step.
pub fn init(conn: &Connection) -> rusqlite::Result<()> {
    configure(conn)?;
    migrate(conn)
}

/// Read the current `PRAGMA user_version`.
pub fn schema_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
}

/// Create or migrate the Baton schema.
///
/// On a schema-version mismatch the derived index tables are dropped and rebuilt empty;
/// Baton's own tables are kept. The schema version is always set to [`SCHEMA_VERSION`].
pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let version = schema_version(conn)?;
    conn.execute_batch("SAVEPOINT baton_migrate")?;
    let result = (|| -> rusqlite::Result<()> {
        if version != 0 && version != SCHEMA_VERSION {
            // The index is derived data: rebuild it from the provider files. Baton's own tables stay.
            for table in DERIVED_TABLES {
                conn.execute_batch(&format!("DROP TABLE IF EXISTS {table}"))?;
            }
        }
        conn.execute_batch(SCHEMA_SQL)?;
        conn.execute_batch(&format!("PRAGMA user_version={SCHEMA_VERSION}"))?;
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute_batch("RELEASE baton_migrate")?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK TO baton_migrate; RELEASE baton_migrate");
            Err(e)
        }
    }
}

/// Run a read-only closure against an open connection.
pub fn read<T, F>(conn: &Connection, f: F) -> rusqlite::Result<T>
where
    F: FnOnce(&Connection) -> rusqlite::Result<T>,
{
    f(conn)
}

/// Run a closure inside a savepoint-backed write transaction. Rolls back on error.
pub fn write<T, F>(conn: &Connection, f: F) -> rusqlite::Result<T>
where
    F: FnOnce(&Connection) -> rusqlite::Result<T>,
{
    conn.execute_batch("SAVEPOINT baton_write")?;
    match f(conn) {
        Ok(value) => {
            conn.execute_batch("RELEASE baton_write")?;
            Ok(value)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK TO baton_write; RELEASE baton_write");
            Err(e)
        }
    }
}

/// Key/value helpers mirroring `kv` in `core/db.ts`.
pub mod kv {
    use super::*;

    /// Read a JSON value from `kv`; `None` when the key is absent or its value is not JSON.
    pub fn get(conn: &Connection, key: &str) -> rusqlite::Result<Option<Value>> {
        let raw: Option<String> = conn
            .query_row("SELECT v FROM kv WHERE k=?1", params![key], |r| r.get(0))
            .optional()?;
        Ok(raw.and_then(|s| serde_json::from_str(&s).ok()))
    }

    /// Read and deserialize a typed value from `kv`.
    pub fn get_typed<T: DeserializeOwned>(conn: &Connection, key: &str) -> rusqlite::Result<Option<T>> {
        Ok(get(conn, key)?.and_then(|v| serde_json::from_value(v).ok()))
    }

    /// Read the raw stored JSON string from `kv`.
    pub fn get_raw(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
        conn.query_row("SELECT v FROM kv WHERE k=?1", params![key], |r| r.get(0))
            .optional()
    }

    /// Store a JSON-serializable value under `key`, replacing any previous value.
    pub fn set<T: Serialize>(conn: &Connection, key: &str, value: T) -> rusqlite::Result<()> {
        let json = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_string());
        conn.execute(
            "INSERT INTO kv VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            params![key, json],
        )?;
        Ok(())
    }

    /// Remove a key. Returns the number of deleted rows.
    pub fn delete(conn: &Connection, key: &str) -> rusqlite::Result<usize> {
        conn.execute("DELETE FROM kv WHERE k=?1", params![key])
    }
}

/// Full-text search helpers mirroring `fts` in `core/db.ts`.
pub mod fts {
    use super::*;

    fn truncate_chars(s: &str, max: usize) -> String {
        if s.chars().count() <= max {
            s.to_string()
        } else {
            s.chars().take(max).collect()
        }
    }

    /// Append the searchable text of one session item. Empty/whitespace text is ignored;
    /// text is capped at 24,000 characters as in `core/db.ts`.
    pub fn add(
        conn: &Connection,
        uid: &str,
        item: &str,
        role: &str,
        ts: i64,
        text: &str,
    ) -> rusqlite::Result<()> {
        if text.trim().is_empty() {
            return Ok(());
        }
        let clipped = truncate_chars(text, FTS_TEXT_LIMIT);
        conn.execute("INSERT INTO fts(text) VALUES(?1)", params![clipped])?;
        let rowid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO ftsmap(rowid, uid, item, role, ts) VALUES(?1,?2,?3,?4,?5)",
            params![rowid, uid, item, role, ts],
        )?;
        Ok(())
    }

    /// Remove all indexed text and map rows belonging to one session.
    pub fn clear(conn: &Connection, uid: &str) -> rusqlite::Result<()> {
        conn.execute(
            "DELETE FROM fts WHERE rowid IN (SELECT rowid FROM ftsmap WHERE uid=?1)",
            params![uid],
        )?;
        conn.execute("DELETE FROM ftsmap WHERE uid=?1", params![uid])?;
        Ok(())
    }

    /// Number of indexed rows for a session.
    pub fn count(conn: &Connection, uid: &str) -> rusqlite::Result<i64> {
        conn.query_row(
            "SELECT COUNT(*) FROM ftsmap WHERE uid=?1",
            params![uid],
            |r| r.get(0),
        )
    }
}

/// Read a JSON value from `kv` (free-function alias for [`kv::get`]).
pub fn kv_get(conn: &Connection, key: &str) -> rusqlite::Result<Option<Value>> {
    kv::get(conn, key)
}

/// Store a JSON value in `kv` (free-function alias for [`kv::set`]).
pub fn kv_set<T: Serialize>(conn: &Connection, key: &str, value: T) -> rusqlite::Result<()> {
    kv::set(conn, key, value)
}

/// Delete a key from `kv` (free-function alias for [`kv::delete`]).
pub fn kv_delete(conn: &Connection, key: &str) -> rusqlite::Result<usize> {
    kv::delete(conn, key)
}

/// Add a searchable item (free-function alias for [`fts::add`]).
pub fn fts_add(
    conn: &Connection,
    uid: &str,
    item: &str,
    role: &str,
    ts: i64,
    text: &str,
) -> rusqlite::Result<()> {
    fts::add(conn, uid, item, role, ts, text)
}

/// Clear a session's searchable items (free-function alias for [`fts::clear`]).
pub fn fts_clear(conn: &Connection, uid: &str) -> rusqlite::Result<()> {
    fts::clear(conn, uid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn table_columns(conn: &Connection, table: &str) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare(&format!("PRAGMA table_info({table})"))
            .unwrap();
        stmt.query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap();
        stmt.query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    #[test]
    fn open_memory_creates_full_schema_and_pragmas() {
        let conn = open_db(":memory:").unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        assert_eq!(schema_version(&conn).unwrap(), 5);

        let tables = table_names(&conn);
        for expected in [
            "sessions",
            "files",
            "usage",
            "seen",
            "fts",
            "ftsmap",
            "meta",
            "links",
            "ensembles",
            "triggers",
            "kv",
            "connections",
            "connlog",
            "devices",
            "audit",
            "quota_samples",
            "items",
        ] {
            assert!(tables.iter().any(|t| t == expected), "missing table {expected}");
        }

        // Session columns match core/db.ts and the live baton.db exactly.
        let cols: Vec<String> = table_columns(&conn, "sessions")
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert_eq!(
            cols,
            vec![
                "uid", "account", "id", "cwd", "title", "titleRank", "preview", "firstPrompt",
                "model", "effort", "access", "created", "updated", "turns", "tools", "tokIn",
                "tokOut", "tokCacheR", "tokCacheW", "cost", "ctxUsed", "ctxMax", "origin",
                "parent", "path", "branch", "sig", "timers",
            ]
        );

        // Other table columns checked by main.rs / devices.rs / relay.rs.
        assert_eq!(
            table_columns(&conn, "ftsmap")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["rowid", "uid", "item", "role", "ts"]
        );
        assert_eq!(
            table_columns(&conn, "meta")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["uid", "pinned", "archived", "readAt", "title", "note", "conf"]
        );
        assert_eq!(
            table_columns(&conn, "devices")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec![
                "id", "name", "hash", "scope", "createdAt", "lastSeen", "push", "details"
            ]
        );
        assert_eq!(
            table_columns(&conn, "audit")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["at", "device", "action", "target"]
        );
        assert_eq!(
            table_columns(&conn, "links")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["id", "kind", "a", "b", "at", "data"]
        );
        assert_eq!(
            table_columns(&conn, "ensembles")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["id", "at", "data"]
        );
        assert_eq!(
            table_columns(&conn, "triggers")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["id", "at", "state", "data"]
        );
        assert_eq!(
            table_columns(&conn, "connlog")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec![
                "id", "at", "conn", "part", "tool", "look", "uid", "account", "state", "ms",
                "what"
            ]
        );
        assert_eq!(
            table_columns(&conn, "quota_samples")
                .into_iter()
                .map(|(n, _)| n)
                .collect::<Vec<_>>(),
            vec!["account", "window", "at", "used", "resetsAt"]
        );

        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(foreign_keys, 1);
        let busy: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        assert_eq!(busy, 4000);
        let temp_store: i64 = conn
            .query_row("PRAGMA temp_store", [], |r| r.get(0))
            .unwrap();
        assert_eq!(temp_store, 2); // MEMORY
    }

    #[test]
    fn file_database_uses_wal_and_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("baton-db-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("baton.db");

        let conn = open_db(&path).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let sync: i64 = conn
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sync, 1); // NORMAL
        drop(conn);

        let perms = fs::metadata(&path).unwrap().permissions();
        assert_eq!(perms.mode() & 0o777, 0o600);

        // Read-only helper opens the same file without modifying it.
        let ro = open_read_only(&path).unwrap();
        let n: i64 = ro
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
        drop(ro);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn migration_rebuilds_derived_tables_and_keeps_baton_data() {
        let conn = Connection::open_in_memory().unwrap();
        // Simulate an old schema with derived + own data.
        conn.execute_batch(
            "CREATE TABLE sessions(uid TEXT PRIMARY KEY, account TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT, title TEXT, preview TEXT, model TEXT, effort TEXT, created INTEGER, updated INTEGER, turns INTEGER, tools INTEGER, tokIn INTEGER, tokOut INTEGER, cost REAL);
             CREATE TABLE meta(uid TEXT PRIMARY KEY, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, readAt INTEGER DEFAULT 0, title TEXT, note TEXT, conf TEXT);
             CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);
             CREATE TABLE links(id TEXT PRIMARY KEY, kind TEXT, a TEXT, b TEXT, at INTEGER, data TEXT);
             INSERT INTO sessions VALUES('pi:1','pi','1','/tmp/p','t','pv','m','high',1,100,2,1,50,25,NULL);
             INSERT INTO meta(uid,title) VALUES('pi:1','keep me');
             INSERT INTO kv VALUES('k','\"v\"');
             INSERT INTO links VALUES('l1','check','a','b',1,NULL);
             PRAGMA user_version=4;",
        )
        .unwrap();

        migrate(&conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        let sessions: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sessions, 0, "derived sessions table should be rebuilt empty");
        let title: String = conn
            .query_row("SELECT title FROM meta WHERE uid='pi:1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "keep me");
        let kv: String = conn
            .query_row("SELECT v FROM kv WHERE k='k'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kv, "\"v\"");
        let links: i64 = conn
            .query_row("SELECT COUNT(*) FROM links", [], |r| r.get(0))
            .unwrap();
        assert_eq!(links, 1);

        // Calling migrate again at the same version is a no-op and preserves data.
        conn.execute(
            "INSERT INTO sessions(uid,account,id,updated) VALUES('a','acc','1',5)",
            [],
        )
        .unwrap();
        migrate(&conn).unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn kv_roundtrip_json_and_typed() {
        let conn = open_db(":memory:").unwrap();
        assert_eq!(kv_get(&conn, "missing").unwrap(), None);
        kv_set(&conn, "ui", serde_json::json!({"theme":"dark","n":2})).unwrap();
        let got = kv_get(&conn, "ui").unwrap().unwrap();
        assert_eq!(got["theme"], "dark");
        assert_eq!(got["n"], 2);
        // Overwrite.
        kv::set(&conn, "ui", "plain").unwrap();
        assert_eq!(kv_get(&conn, "ui").unwrap(), Some(Value::String("plain".into())));
        assert_eq!(kv::get_typed::<String>(&conn, "ui").unwrap().as_deref(), Some("plain"));
        assert_eq!(kv_delete(&conn, "ui").unwrap(), 1);
        assert_eq!(kv_get(&conn, "ui").unwrap(), None);
    }

    #[test]
    fn fts_add_search_and_clear_match_live_schema() {
        let conn = open_db(":memory:").unwrap();
        fts_add(&conn, "u1", "m1", "user", 100, "refactoring baton core server to rust with fts5").unwrap();
        fts_add(&conn, "u1", "m2", "assistant", 101, "   \n\t ").unwrap(); // ignored
        fts_add(&conn, "u2", "m1", "user", 102, "another session about rust").unwrap();

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM ftsmap WHERE uid='u1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(fts::count(&conn, "u2").unwrap(), 1);

        // Query matches the same way main.rs's search_fts does.
        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM fts JOIN ftsmap fm ON fm.rowid=fts.rowid WHERE fts MATCH ?1 AND fm.uid='u1'",
                params!["rust"],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);

        fts_clear(&conn, "u1").unwrap();
        assert_eq!(fts::count(&conn, "u1").unwrap(), 0);
        let total_fts: i64 = conn
            .query_row("SELECT COUNT(*) FROM fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total_fts, 1, "only u2 remains indexed");

        // Long text is capped at 24,000 characters.
        let long = "x".repeat(30_000);
        fts_add(&conn, "u3", "long", "user", 103, &long).unwrap();
        let stored: String = conn
            .query_row(
                "SELECT fts.text FROM fts JOIN ftsmap fm ON fm.rowid=fts.rowid WHERE fm.uid='u3'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored.chars().count(), 24_000);
    }

    #[test]
    fn write_helper_commits_and_rolls_back() {
        let conn = open_db(":memory:").unwrap();
        write(&conn, |c| {
            kv::set(c, "a", 1)
        })
        .unwrap();
        assert_eq!(kv_get(&conn, "a").unwrap(), Some(Value::from(1)));

        let err = write(&conn, |c| -> rusqlite::Result<()> {
            kv::set(c, "a", 2)?;
            kv::set(c, "b", 3)?;
            Err(rusqlite::Error::InvalidQuery)
        });
        assert!(err.is_err());
        assert_eq!(kv_get(&conn, "a").unwrap(), Some(Value::from(1)));
        assert_eq!(kv_get(&conn, "b").unwrap(), None);

        let markers: i64 = read(&conn, |c| {
            c.query_row("SELECT COUNT(*) FROM kv WHERE k='marker'", [], |r| r.get(0))
        })
        .unwrap();
        assert_eq!(markers, 0);
    }
}
