//! Baton session runtime, mirroring the state and lifecycle rules in `core/hub.ts`.
//!
//! The provider protocol modules currently expose protocol builders and reducers, not a common
//! process driver. `SessionDriver` is the seam between this state machine and those adapters.
//! Provider files remain read-only; only Baton's index and metadata tables are written here.

use crate::{config, db, policy, relay, transcript};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::fmt;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, oneshot};

pub type DriverFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// The minimum async contract needed by the hub to drive a provider session.
/// Implementations adapt the existing Claude, Codex, ACP and Pi protocol modules.
pub trait SessionDriver: Send + Sync + 'static {
    fn start(&self) -> DriverFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
    fn send<'a>(&'a self, text: &'a str, images: &'a [Value], id: &'a str) -> DriverFuture<'a, ()>;
    fn interrupt(&self) -> DriverFuture<'_, ()>;
    fn answer<'a>(&'a self, id: &'a str, answer: &'a Value) -> DriverFuture<'a, ()>;
    fn configure<'a>(&'a self, config: &'a Value) -> DriverFuture<'a, bool>;
    fn close(&self) -> DriverFuture<'_, ()>;
    fn alive(&self) -> bool {
        true
    }
    fn pid(&self) -> Option<u32> {
        None
    }
    fn context(&self) -> DriverFuture<'_, Option<Value>> {
        Box::pin(async { Ok(None) })
    }
}

#[derive(Debug)]
pub enum HubError {
    Database(rusqlite::Error),
    Refused(policy::Verdict),
    MissingSession(String),
    MissingDriver(String),
    Driver(String),
    Invalid(String),
}

impl fmt::Display for HubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(e) => write!(f, "database: {e}"),
            Self::Refused(v) => {
                write!(f, "{}", v.refuse.as_deref().unwrap_or("Needs confirmation"))
            }
            Self::MissingSession(uid) => write!(f, "This session no longer exists: {uid}"),
            Self::MissingDriver(uid) => write!(f, "The agent is no longer running: {uid}"),
            Self::Driver(e) | Self::Invalid(e) => f.write_str(e),
        }
    }
}

impl Error for HubError {}

impl From<rusqlite::Error> for HubError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Database(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Idle,
    Starting,
    Working,
    Waiting,
    Error,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Starting => "starting",
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub pinned: i64,
    pub archived: i64,
    pub read_at: i64,
    pub title: Option<String>,
    pub note: Option<String>,
    #[serde(default)]
    pub conf: Value,
}

impl SessionMeta {
    fn blank() -> Self {
        Self {
            conf: json!({}),
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone)]
pub struct SessionRow {
    pub uid: String,
    pub data: Value,
}

#[derive(Debug, Clone)]
pub struct StartSpec {
    pub account: String,
    pub cwd: String,
    pub prompt: String,
    pub id: Option<String>,
    pub title: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub access: Option<config::Access>,
    pub confirm: Vec<String>,
    pub read_only: bool,
}

#[derive(Debug, Clone)]
pub struct SendSpec {
    pub text: String,
    pub images: Vec<Value>,
    pub mode: SendMode,
    pub confirm: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendMode {
    Steer,
    Queue,
}

#[derive(Debug)]
struct QueuedMessage {
    id: String,
    text: String,
    images: Vec<Value>,
}

#[derive(Debug)]
struct LiveSession {
    status: Status,
    text: Option<String>,
    pending: Vec<Value>,
    own: Vec<Value>,
    queue: Vec<QueuedMessage>,
    since: i64,
    used: i64,
    generation: u64,
    watchers: usize,
    info: Value,
    stops: u64,
    stopped: bool,
    overage_stopped: bool,
    turn_at: i64,
}

impl LiveSession {
    fn new() -> Self {
        let now = now_ms();
        Self {
            status: Status::Idle,
            text: None,
            pending: Vec::new(),
            own: Vec::new(),
            queue: Vec::new(),
            since: now,
            used: now,
            generation: 0,
            watchers: 0,
            info: json!({}),
            stops: 0,
            stopped: false,
            overage_stopped: false,
            turn_at: 0,
        }
    }
}

#[derive(Debug)]
struct Viewer {
    uid: Option<String>,
    focused: bool,
    expires: Option<Instant>,
}

#[derive(Debug, Default)]
struct ClientState {
    subscriptions: HashSet<String>,
}

#[derive(Debug)]
struct PendingOwnerQuestion {
    uid: String,
    answer: oneshot::Sender<Value>,
}

struct HubState {
    rows: HashMap<String, SessionRow>,
    meta: HashMap<String, SessionMeta>,
    live: HashMap<String, LiveSession>,
    viewers: HashMap<String, Viewer>,
    clients: HashMap<String, ClientState>,
    owner_questions: HashMap<String, PendingOwnerQuestion>,
    boot_extra: Map<String, Value>,
    indexing: bool,
}

type ReserveHook = dyn Fn(&str, Option<&str>) -> Vec<crate::quota::ReserveQuestion> + Send + Sync;
type ReleaseReserveHook = dyn Fn(&[String]) + Send + Sync;
type LimitHook = dyn Fn(&str, &crate::quota::LiveLimits) + Send + Sync;

struct HubInner {
    conn: Mutex<Connection>,
    state: RwLock<HubState>,
    drivers: RwLock<HashMap<String, Arc<dyn SessionDriver>>>,
    events: broadcast::Sender<Value>,
    accounts: RwLock<Vec<config::Account>>,
    prefs: RwLock<config::Prefs>,
    reserve: RwLock<Arc<ReserveHook>>,
    release_reserves: RwLock<Arc<ReleaseReserveHook>>,
    limit_sink: RwLock<Arc<LimitHook>>,
}

/// The central runtime state machine. Clone shares the database, registry, drivers and event bus.
#[derive(Clone)]
pub struct Hub {
    inner: Arc<HubInner>,
}

impl Hub {
    /// Open/migrate Baton's database and load the session and metadata registries.
    pub fn from_path(
        path: impl AsRef<Path>,
        accounts: Vec<config::Account>,
        prefs: config::Prefs,
    ) -> Result<Self, HubError> {
        Self::from_connection(db::open_db(path)?, accounts, prefs)
    }

    /// Build a hub around an existing connection. This migrates only Baton's own database.
    pub fn from_connection(
        conn: Connection,
        accounts: Vec<config::Account>,
        prefs: config::Prefs,
    ) -> Result<Self, HubError> {
        db::init(&conn)?;
        let (events, _) = broadcast::channel(512);
        let hub = Self {
            inner: Arc::new(HubInner {
                conn: Mutex::new(conn),
                state: RwLock::new(HubState {
                    rows: HashMap::new(),
                    meta: HashMap::new(),
                    live: HashMap::new(),
                    viewers: HashMap::new(),
                    clients: HashMap::new(),
                    owner_questions: HashMap::new(),
                    boot_extra: Map::new(),
                    indexing: false,
                }),
                drivers: RwLock::new(HashMap::new()),
                events,
                accounts: RwLock::new(accounts),
                prefs: RwLock::new(prefs),
                reserve: RwLock::new(Arc::new(|_, _| Vec::new())),
                release_reserves: RwLock::new(Arc::new(|_| {})),
                limit_sink: RwLock::new(Arc::new(|_, _| {})),
            }),
        };
        hub.load_registry()?;
        Ok(hub)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.inner.events.subscribe()
    }

    pub fn set_accounts(&self, accounts: Vec<config::Account>) {
        *write_lock(&self.inner.accounts) = accounts;
        self.emit(json!({"t":"accounts", "list": self.public_accounts()}));
    }

    pub fn set_prefs(&self, prefs: config::Prefs) {
        *write_lock(&self.inner.prefs) = prefs.clone();
        self.emit(json!({"t":"prefs", "prefs": prefs}));
    }

    pub fn set_reserve_hooks(
        &self,
        reserve: impl Fn(&str, Option<&str>) -> Vec<crate::quota::ReserveQuestion>
            + Send
            + Sync
            + 'static,
        release: impl Fn(&[String]) + Send + Sync + 'static,
    ) {
        *write_lock(&self.inner.reserve) = Arc::new(reserve);
        *write_lock(&self.inner.release_reserves) = Arc::new(release);
    }

    pub fn set_limit_sink(
        &self,
        sink: impl Fn(&str, &crate::quota::LiveLimits) + Send + Sync + 'static,
    ) {
        *write_lock(&self.inner.limit_sink) = Arc::new(sink);
    }

    pub fn set_indexing(&self, indexing: bool) {
        write_lock(&self.inner.state).indexing = indexing;
    }

    /// Additional boot fields are owned by adjacent subsystems (quota, machines, connections).
    pub fn set_boot_component(&self, key: impl Into<String>, value: Value) {
        write_lock(&self.inner.state)
            .boot_extra
            .insert(key.into(), value);
    }

    pub fn load_registry(&self) -> Result<(), HubError> {
        let conn = mutex_lock(&self.inner.conn);
        let mut stmt = conn.prepare("SELECT * FROM sessions")?;
        let names = stmt
            .column_names()
            .iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>();
        let mut rows = HashMap::new();
        for row in stmt.query_map([], |r| row_object(r, &names))? {
            let data = row?;
            if let Some(uid) = data.get("uid").and_then(Value::as_str) {
                rows.insert(
                    uid.to_owned(),
                    SessionRow {
                        uid: uid.to_owned(),
                        data,
                    },
                );
            }
        }
        drop(stmt);
        let mut stmt =
            conn.prepare("SELECT uid,pinned,archived,readAt,title,note,conf FROM meta")?;
        let mut meta = HashMap::new();
        for row in stmt.query_map([], |r| {
            let raw: Option<String> = r.get(6)?;
            let conf = raw
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}));
            Ok((
                r.get::<_, String>(0)?,
                SessionMeta {
                    pinned: r.get(1)?,
                    archived: r.get(2)?,
                    read_at: r.get(3)?,
                    title: r.get(4)?,
                    note: r.get(5)?,
                    conf,
                },
            ))
        })? {
            let (uid, m) = row?;
            meta.insert(uid, m);
        }
        drop(stmt);
        drop(conn);
        let mut state = write_lock(&self.inner.state);
        for (uid, row) in &mut rows {
            if let Some(status) = state
                .rows
                .get(uid)
                .and_then(|old| old.data.get("liveStatus"))
            {
                row.data["liveStatus"] = status.clone();
            }
        }
        state.rows = rows;
        state.meta = meta;
        Ok(())
    }

    pub fn row(&self, uid: &str) -> Option<SessionRow> {
        read_lock(&self.inner.state).rows.get(uid).cloned()
    }

    pub fn meta(&self, uid: &str) -> SessionMeta {
        read_lock(&self.inner.state)
            .meta
            .get(uid)
            .cloned()
            .unwrap_or_else(SessionMeta::blank)
    }

    pub fn conf(&self, uid: &str) -> Value {
        self.meta(uid).conf
    }

    pub fn view(&self, uid: &str) -> Option<Value> {
        let state = read_lock(&self.inner.state);
        let row = state.rows.get(uid)?;
        Some(self.view_locked(&state, row))
    }

    pub fn all(&self) -> Vec<Value> {
        let state = read_lock(&self.inner.state);
        let enabled: HashSet<String> = read_lock(&self.inner.accounts)
            .iter()
            .filter(|a| a.enabled)
            .map(|a| a.id.clone())
            .collect();
        state
            .rows
            .values()
            .filter(|r| {
                r.data
                    .get("account")
                    .and_then(Value::as_str)
                    .is_some_and(|a| enabled.contains(a))
            })
            .map(|r| self.view_locked(&state, r))
            .collect()
    }

    /// Session list used by the UI: newest first, pinned first, bounded to 1500 rows.
    pub fn list(&self) -> Vec<Value> {
        let mut list = self.all();
        list.sort_by(|a, b| {
            let pin = b["pinned"]
                .as_bool()
                .unwrap_or(false)
                .cmp(&a["pinned"].as_bool().unwrap_or(false));
            pin.then_with(|| {
                b["updated"]
                    .as_i64()
                    .unwrap_or(0)
                    .cmp(&a["updated"].as_i64().unwrap_or(0))
            })
        });
        list.truncate(1500);
        for s in &mut list {
            if let Some(preview) = s.get("preview").and_then(Value::as_str) {
                s["preview"] = json!(clip(preview, 180));
            }
            if let Some(first) = s.get("firstPrompt").and_then(Value::as_str) {
                s["firstPrompt"] = json!(clip(first, 180));
            }
        }
        list
    }

    pub fn attention(&self) -> Vec<Value> {
        self.list()
            .into_iter()
            .filter(|s| s["status"] == "waiting")
            .collect()
    }

    pub fn boot_snapshot(&self) -> Value {
        let conn = mutex_lock(&self.inner.conn);
        let summary = usage_summary(&conn).unwrap_or_else(|_| json!({"total":0,"byAccount":{}}));
        let links = relay::list_links(&conn)
            .ok()
            .and_then(|v| serde_json::to_value(v).ok())
            .unwrap_or_else(|| json!([]));
        let ensembles = relay::list_ensembles(&conn)
            .ok()
            .and_then(|v| serde_json::to_value(v).ok())
            .unwrap_or_else(|| json!([]));
        let triggers = relay::list_triggers(&conn)
            .ok()
            .and_then(|v| serde_json::to_value(v).ok())
            .unwrap_or_else(|| json!([]));
        drop(conn);
        let (indexing, boot_extra) = {
            let state = read_lock(&self.inner.state);
            (state.indexing, state.boot_extra.clone())
        };
        let mut out = json!({
            "version": env!("CARGO_PKG_VERSION"),
            "runtime": "rust",
            "home": std::env::var("HOME").unwrap_or_default(),
            "accounts": self.public_accounts(),
            "sessions": self.list(),
            "summary": summary,
            "caps": {},
            "quotas": [],
            "prefs": *read_lock(&self.inner.prefs),
            "links": links,
            "ensembles": ensembles,
            "triggers": triggers,
            "systems": [],
            "machines": [],
            "watches": [],
            "connections": [],
            "quotaBar": false,
            "indexing": indexing,
            "pid": std::process::id(),
        });
        if let Some(obj) = out.as_object_mut() {
            for (key, value) in boot_extra {
                obj.insert(key, value);
            }
        }
        out
    }

    pub fn set_presence(
        &self,
        client: &str,
        uid: Option<&str>,
        focused: bool,
        ttl: Option<Duration>,
    ) {
        if uid.is_none() && !focused && ttl.is_none() {
            self.remove_client(client);
            return;
        }
        {
            let mut state = write_lock(&self.inner.state);
            state.viewers.insert(
                client.to_owned(),
                Viewer {
                    uid: uid.map(str::to_owned),
                    focused,
                    expires: ttl.map(|d| Instant::now() + d),
                },
            );
        }
        if focused {
            if let Some(uid) = uid {
                self.mark_read(uid);
            }
        }
    }

    pub fn viewing(&self, uid: &str) -> bool {
        let now = Instant::now();
        read_lock(&self.inner.state).viewers.values().any(|v| {
            v.focused && v.uid.as_deref() == Some(uid) && v.expires.is_none_or(|t| t > now)
        })
    }

    /// Replaces a client's session subscriptions and updates per-session watcher counts.
    pub fn subscribe_client(&self, client: &str, uids: impl IntoIterator<Item = String>) {
        let next: HashSet<String> = uids.into_iter().collect();
        let mut state = write_lock(&self.inner.state);
        let old = state
            .clients
            .insert(
                client.to_owned(),
                ClientState {
                    subscriptions: next.clone(),
                },
            )
            .map(|c| c.subscriptions)
            .unwrap_or_default();
        for uid in old.difference(&next) {
            if let Some(l) = state.live.get_mut(uid) {
                l.watchers = l.watchers.saturating_sub(1);
            }
        }
        for uid in next.difference(&old) {
            state
                .live
                .entry(uid.clone())
                .or_insert_with(LiveSession::new)
                .watchers += 1;
        }
    }

    pub fn remove_client(&self, client: &str) {
        let mut state = write_lock(&self.inner.state);
        state.viewers.remove(client);
        if let Some(c) = state.clients.remove(client) {
            for uid in c.subscriptions {
                if let Some(l) = state.live.get_mut(&uid) {
                    l.watchers = l.watchers.saturating_sub(1);
                }
            }
        }
    }

    pub fn mark_read(&self, uid: &str) {
        let meta = self.meta(uid);
        if conf_i64(&meta.conf, "doneAt") > meta.read_at {
            let _ = self.update_meta(
                uid,
                MetaPatch {
                    read_at: Some(now_ms()),
                    ..MetaPatch::default()
                },
            );
        }
    }

    pub fn mark_unread(&self, uid: &str) -> Result<(), HubError> {
        self.require_row(uid)?;
        let mut conf = self.conf(uid);
        conf["doneAt"] = json!(now_ms());
        self.update_meta(
            uid,
            MetaPatch {
                read_at: Some(0),
                conf: Some(conf),
                ..MetaPatch::default()
            },
        )
    }

    pub fn pin(&self, uid: &str, value: bool) -> Result<(), HubError> {
        self.require_row(uid)?;
        self.update_meta(
            uid,
            MetaPatch {
                pinned: Some(if value { 1 } else { 0 }),
                ..MetaPatch::default()
            },
        )
    }

    pub fn archive(&self, uid: &str, value: bool) -> Result<(), HubError> {
        self.require_row(uid)?;
        self.update_meta(
            uid,
            MetaPatch {
                archived: Some(if value { 1 } else { 0 }),
                pinned: value.then_some(0),
                ..MetaPatch::default()
            },
        )?;
        self.emit(json!({"t":"sessions", "list":[self.view(uid).unwrap_or(Value::Null)]}));
        Ok(())
    }

    pub fn rename(&self, uid: &str, title: &str) -> Result<(), HubError> {
        self.require_row(uid)?;
        self.update_meta(
            uid,
            MetaPatch {
                title: Some(nonempty(title)),
                ..MetaPatch::default()
            },
        )
    }

    pub fn annotate(&self, uid: &str, note: &str) -> Result<(), HubError> {
        self.require_row(uid)?;
        self.update_meta(
            uid,
            MetaPatch {
                note: Some(nonempty(note)),
                ..MetaPatch::default()
            },
        )
    }

    pub fn grant(&self, uid: &str, key: &str) -> Result<(), HubError> {
        let mut conf = self.conf(uid);
        let mut grants = conf
            .get("grants")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        grants.retain(|v| v.as_str() != Some(key));
        grants.push(json!(key));
        if grants.len() > 200 {
            grants.drain(..grants.len() - 200);
        }
        conf["grants"] = Value::Array(grants);
        self.update_meta(
            uid,
            MetaPatch {
                conf: Some(conf),
                ..MetaPatch::default()
            },
        )
    }

    pub fn ungrant(&self, uid: &str) -> Result<(), HubError> {
        let mut conf = self.conf(uid);
        if let Some(map) = conf.as_object_mut() {
            map.remove("grants");
        }
        self.update_meta(
            uid,
            MetaPatch {
                conf: Some(conf),
                ..MetaPatch::default()
            },
        )
    }

    /// Allocate the process generation used to reject late events from replaced drivers.
    pub fn next_generation(&self, uid: &str) -> u64 {
        let mut state = write_lock(&self.inner.state);
        let l = state
            .live
            .entry(uid.to_owned())
            .or_insert_with(LiveSession::new);
        l.generation = l.generation.wrapping_add(1);
        l.generation
    }

    pub fn generation(&self, uid: &str) -> u64 {
        read_lock(&self.inner.state)
            .live
            .get(uid)
            .map(|l| l.generation)
            .unwrap_or(0)
    }

    /// Attach an already-created provider driver. Replacing a driver invalidates its old generation.
    pub fn attach_driver(
        &self,
        uid: &str,
        driver: Arc<dyn SessionDriver>,
    ) -> Result<u64, HubError> {
        self.require_row(uid)?;
        let generation = self.next_generation(uid);
        write_lock(&self.inner.drivers).insert(uid.to_owned(), driver);
        self.touch(uid);
        Ok(generation)
    }

    pub fn driver_count(&self) -> usize {
        read_lock(&self.inner.drivers).len()
    }

    pub async fn start_session(
        &self,
        spec: StartSpec,
        driver: Arc<dyn SessionDriver>,
    ) -> Result<String, HubError> {
        let cwd = std::fs::canonicalize(crate::baton_env::expand(&spec.cwd))
            .map_err(|e| HubError::Invalid(format!("Folder not found: {} ({e})", spec.cwd)))?;
        let cwd = cwd.to_string_lossy().to_string();
        self.check_policy(&spec.account, &cwd, spec.model.as_deref(), &spec.confirm)?;
        if !spec.prompt.trim().is_empty() {
            self.check_reserve(&spec.account, spec.model.as_deref(), &spec.confirm)?;
        }
        let account = read_lock(&self.inner.accounts)
            .iter()
            .find(|a| a.id == spec.account)
            .cloned()
            .ok_or_else(|| HubError::Invalid("Unknown account".into()))?;
        let native_id = spec.id.unwrap_or_else(|| crate::baton_env::rid(16));
        let uid = format!("{}:{native_id}", account.id);
        let title = spec
            .title
            .clone()
            .unwrap_or_else(|| one_line(&spec.prompt, 90));
        {
            let conn = mutex_lock(&self.inner.conn);
            conn.execute(
                "INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,effort,access,created,updated,turns,tools,tokIn,tokOut,origin) VALUES(?1,?2,?3,?4,?5,1,'',?6,?7,?8,?9,?10,?10,0,0,0,0,'baton')",
                params![uid, account.id, native_id, cwd, title, spec.prompt, spec.model, spec.effort,
                    spec.access.map(access_name), now_ms()],
            )?;
        }
        self.load_registry()?;
        let mut conf = json!({"baton":true,"model":spec.model,"effort":spec.effort,"access":spec.access.map(access_name),"readOnly":spec.read_only,"title":spec.title});
        if let Some(obj) = conf.as_object_mut() {
            obj.retain(|_, v| !v.is_null());
        }
        self.update_meta(
            &uid,
            MetaPatch {
                conf: Some(conf),
                ..MetaPatch::default()
            },
        )?;
        let generation = self.next_generation(&uid);
        {
            let mut live = write_lock(&self.inner.state);
            let l = live
                .live
                .entry(uid.clone())
                .or_insert_with(LiveSession::new);
            l.status = Status::Starting;
            l.text = Some("Starting".into());
            l.since = now_ms();
        }
        self.emit(json!({"t":"sessions", "list":[self.view(&uid).unwrap_or(Value::Null)]}));
        if let Err(e) = driver.start().await {
            self.remove_session(&uid)?;
            return Err(HubError::Driver(e));
        }
        if self.generation(&uid) == generation {
            write_lock(&self.inner.drivers).insert(uid.clone(), driver);
            if let Some(l) = write_lock(&self.inner.state).live.get_mut(&uid) {
                if l.status == Status::Starting {
                    l.status = Status::Idle;
                    l.text = None;
                }
            }
        } else {
            let _ = driver.close().await;
            return Err(HubError::Driver(
                "Session was stopped while starting".into(),
            ));
        }
        self.touch(&uid);
        if !spec.prompt.trim().is_empty() {
            self.send(
                &uid,
                SendSpec {
                    text: spec.prompt,
                    images: Vec::new(),
                    mode: SendMode::Steer,
                    confirm: spec.confirm,
                },
            )
            .await?;
        }
        Ok(uid)
    }

    pub async fn send(&self, uid: &str, spec: SendSpec) -> Result<Value, HubError> {
        self.require_row(uid)?;
        self.check_policy_for_row(uid, &spec.confirm)?;
        self.check_reserve_for_row(uid, &spec.confirm)?;
        let mut conf = self.conf(uid);
        conf["baton"] = json!(true);
        let mut meta_patch = MetaPatch {
            conf: Some(conf),
            ..MetaPatch::default()
        };
        if self.meta(uid).archived != 0 {
            meta_patch.archived = Some(0);
        }
        self.update_meta(uid, meta_patch)?;
        self.mark_read(uid);
        let id = crate::baton_env::rid(16);
        let provider = self.account_for_uid(uid).map(|a| a.provider);
        let should_queue = {
            let mut state = write_lock(&self.inner.state);
            let l = state
                .live
                .entry(uid.to_owned())
                .or_insert_with(LiveSession::new);
            l.used = now_ms();
            let busy = matches!(
                l.status,
                Status::Working | Status::Waiting | Status::Starting
            );
            if busy && (spec.mode == SendMode::Queue || provider == Some(config::Provider::Acp)) {
                l.queue.push(QueuedMessage {
                    id: id.clone(),
                    text: spec.text.clone(),
                    images: spec.images.clone(),
                });
                true
            } else {
                false
            }
        };
        if should_queue {
            self.touch(uid);
            return Ok(json!({"queued":true,"id":id}));
        }
        let driver = read_lock(&self.inner.drivers)
            .get(uid)
            .cloned()
            .ok_or_else(|| HubError::MissingDriver(uid.to_owned()))?;
        let generation = self.generation(uid);
        {
            let mut state = write_lock(&self.inner.state);
            if let Some(l) = state.live.get_mut(uid) {
                l.status = Status::Working;
                l.text = Some("Sending".into());
                l.since = now_ms();
                l.turn_at = now_ms();
                l.stopped = false;
            }
        }
        self.push_transcript_item(
            uid,
            json!({"k":"user","id":id,"ts":now_ms(),"text":spec.text,"images":spec.images}),
        )?;
        self.touch(uid);
        if let Err(e) = driver.send(&spec.text, &spec.images, &id).await {
            if self.generation(uid) == generation {
                self.set_status(uid, generation, Status::Error, Some(clip(&e, 160)));
            }
            return Err(HubError::Driver(e));
        }
        Ok(json!({"queued":false,"id":id}))
    }

    pub fn unqueue(&self, uid: &str, id: &str) -> Option<Value> {
        let mut state = write_lock(&self.inner.state);
        let l = state.live.get_mut(uid)?;
        let at = l.queue.iter().position(|q| q.id == id)?;
        let q = l.queue.remove(at);
        self.emit(json!({"t":"sessions","list":[self.view_locked(&state, state.rows.get(uid)?)]}));
        Some(json!({"id":q.id,"text":q.text,"images":q.images}))
    }

    pub async fn interrupt(&self, uid: &str) -> Result<(), HubError> {
        self.require_row(uid)?;
        let driver = read_lock(&self.inner.drivers).get(uid).cloned();
        {
            let mut state = write_lock(&self.inner.state);
            let l = state
                .live
                .entry(uid.to_owned())
                .or_insert_with(LiveSession::new);
            l.queue.clear();
            l.stops = l.stops.wrapping_add(1);
            l.stopped = matches!(l.status, Status::Working | Status::Waiting);
            if l.status == Status::Starting {
                l.generation = l.generation.wrapping_add(1);
            }
            l.own.clear();
        }
        self.cancel_owner_questions(uid);
        if let Some(driver) = driver {
            driver.interrupt().await.map_err(HubError::Driver)?;
        }
        self.touch(uid);
        Ok(())
    }

    pub async fn answer(&self, uid: &str, id: &str, answer: Value) -> Result<(), HubError> {
        self.answer_confirmed(uid, id, answer, &[]).await
    }

    pub async fn answer_confirmed(
        &self,
        uid: &str,
        id: &str,
        answer: Value,
        confirm: &[String],
    ) -> Result<(), HubError> {
        if answer.get("choice").and_then(Value::as_str) != Some("deny") {
            self.check_reserve_for_row(uid, confirm)?;
        }
        if read_lock(&self.inner.state)
            .owner_questions
            .get(id)
            .is_some_and(|q| q.uid != uid)
        {
            return Err(HubError::Invalid(
                "Approval belongs to another session".into(),
            ));
        }
        let own = write_lock(&self.inner.state).owner_questions.remove(id);
        if let Some(question) = own {
            let _ = question.answer.send(answer);
            let mut state = write_lock(&self.inner.state);
            if let Some(l) = state.live.get_mut(uid) {
                l.own.retain(|p| p["id"].as_str() != Some(id));
            }
            drop(state);
            self.touch(uid);
            return Ok(());
        }
        let driver = read_lock(&self.inner.drivers)
            .get(uid)
            .cloned()
            .ok_or_else(|| HubError::MissingDriver(uid.to_owned()))?;
        driver.answer(id, &answer).await.map_err(HubError::Driver)?;
        if let Some(l) = write_lock(&self.inner.state).live.get_mut(uid) {
            l.pending.retain(|p| p["id"].as_str() != Some(id));
        }
        self.touch(uid);
        Ok(())
    }

    /// Queue a Baton-owned approval/question and wait until the owner answers it.
    pub async fn ask_owner(&self, uid: &str, mut pending: Value) -> Result<Value, HubError> {
        self.require_row(uid)?;
        let id = format!("bt-{}", crate::baton_env::rid(12));
        let (tx, rx) = oneshot::channel();
        pending["id"] = json!(id);
        pending["at"] = json!(now_ms());
        {
            let mut state = write_lock(&self.inner.state);
            state.owner_questions.insert(
                id.clone(),
                PendingOwnerQuestion {
                    uid: uid.to_owned(),
                    answer: tx,
                },
            );
            state
                .live
                .entry(uid.to_owned())
                .or_insert_with(LiveSession::new)
                .own
                .push(pending.clone());
        }
        self.touch(uid);
        let title = pending
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Has a question");
        let tool = pending
            .get("tool")
            .and_then(Value::as_str)
            .unwrap_or("Baton");
        self.notify("needs", uid, &format!("{tool}: {title}"), Some(&id));
        rx.await
            .map_err(|_| HubError::Invalid("Approval was cancelled".into()))
    }

    pub async fn configure(&self, uid: &str, patch: Value) -> Result<(), HubError> {
        self.require_row(uid)?;
        let mut conf = self.conf(uid);
        merge_object(&mut conf, &patch);
        self.update_meta(
            uid,
            MetaPatch {
                conf: Some(conf.clone()),
                ..MetaPatch::default()
            },
        )?;
        if let Some(l) = write_lock(&self.inner.state).live.get_mut(uid) {
            merge_object(&mut l.info, &patch);
        }
        let driver = read_lock(&self.inner.drivers).get(uid).cloned();
        if let Some(driver) = driver {
            let changed = driver.configure(&patch).await.map_err(HubError::Driver)?;
            if !changed {
                let working = read_lock(&self.inner.state)
                    .live
                    .get(uid)
                    .is_some_and(|l| matches!(l.status, Status::Working | Status::Waiting));
                if working {
                    self.note(
                        uid,
                        "info",
                        "The new setting applies after this turn.",
                        None,
                    );
                } else {
                    self.release(uid).await?;
                }
            }
        }
        self.touch(uid);
        Ok(())
    }

    pub async fn release(&self, uid: &str) -> Result<(), HubError> {
        let driver = {
            let mut state = write_lock(&self.inner.state);
            let Some(l) = state.live.get_mut(uid) else {
                return Ok(());
            };
            l.generation = l.generation.wrapping_add(1);
            l.pending.clear();
            l.queue.clear();
            l.status = Status::Idle;
            l.text = None;
            l.own.clear();
            write_lock(&self.inner.drivers).remove(uid)
        };
        self.cancel_owner_questions(uid);
        if let Some(driver) = driver {
            driver.close().await.map_err(HubError::Driver)?;
        }
        self.touch(uid);
        Ok(())
    }

    pub async fn context(&self, uid: &str) -> Result<Value, HubError> {
        let Some(driver) = read_lock(&self.inner.drivers).get(uid).cloned() else {
            return Ok(Value::Null);
        };
        Ok(driver
            .context()
            .await
            .map_err(HubError::Driver)?
            .unwrap_or(Value::Null))
    }

    pub fn set_status(
        &self,
        uid: &str,
        generation: u64,
        status: Status,
        text: Option<String>,
    ) -> bool {
        let mut state = write_lock(&self.inner.state);
        let Some(l) = state.live.get_mut(uid) else {
            return false;
        };
        if l.generation != generation {
            return false;
        }
        if l.status == Status::Waiting && status == Status::Working && !l.pending.is_empty() {
            return false;
        }
        let previous = l.status;
        if previous != status {
            l.since = now_ms();
            if status == Status::Working && previous != Status::Waiting {
                l.turn_at = now_ms();
            }
        }
        if text.is_some() || status != Status::Working {
            l.text = text;
        } else if previous == Status::Waiting {
            l.text = Some("Working".into());
        }
        l.status = status;
        drop(state);
        self.touch(uid);
        true
    }

    pub fn set_pending(&self, uid: &str, generation: u64, pending: Vec<Value>) -> bool {
        let mut state = write_lock(&self.inner.state);
        let Some(l) = state.live.get_mut(uid) else {
            return false;
        };
        if l.generation != generation {
            return false;
        }
        l.pending = pending;
        drop(state);
        self.touch(uid);
        true
    }

    pub async fn report_limits(
        &self,
        uid: &str,
        generation: u64,
        limits: crate::quota::LiveLimits,
    ) -> bool {
        if self.generation(uid) != generation {
            return false;
        }
        let Some(row) = self.row(uid) else {
            return false;
        };
        let account = str_field(&row.data, "account");
        (read_lock(&self.inner.limit_sink))(&account, &limits);
        if limits.overage != Some(true) || !read_lock(&self.inner.prefs).overage_breaker {
            return true;
        }
        let first = {
            let mut state = write_lock(&self.inner.state);
            let Some(l) = state.live.get_mut(uid) else {
                return false;
            };
            if l.generation != generation {
                return false;
            }
            let first = !l.overage_stopped;
            l.overage_stopped = true;
            first
        };
        if let Some(driver) = read_lock(&self.inner.drivers).get(uid).cloned() {
            let _ = driver.interrupt().await;
        }
        if first {
            self.note(uid, "error", "Stopped before paid overage", None);
            self.notify("needs", uid, "Stopped before paid overage", None);
        }
        true
    }

    pub fn report_info(&self, uid: &str, generation: u64, info: Value) -> bool {
        let mut state = write_lock(&self.inner.state);
        let Some(l) = state.live.get_mut(uid) else {
            return false;
        };
        if l.generation != generation {
            return false;
        }
        merge_object(&mut l.info, &info);
        drop(state);
        self.touch(uid);
        true
    }

    pub fn report_items(
        &self,
        uid: &str,
        generation: u64,
        items: &[Value],
    ) -> Result<bool, HubError> {
        if self.generation(uid) != generation {
            return Ok(false);
        }
        self.push_transcript_items(uid, items)?;
        let watchers = read_lock(&self.inner.state)
            .live
            .get(uid)
            .map(|l| l.watchers)
            .unwrap_or(0);
        if watchers > 0 {
            self.emit(json!({"t":"items","uid":uid,"items":items}));
        }
        Ok(true)
    }

    pub async fn turn_end(
        &self,
        uid: &str,
        generation: u64,
        result: Value,
    ) -> Result<bool, HubError> {
        let queue = {
            let mut state = write_lock(&self.inner.state);
            let Some(l) = state.live.get_mut(uid) else {
                return Ok(false);
            };
            if l.generation != generation {
                return Ok(false);
            }
            l.status = Status::Idle;
            l.text = None;
            l.since = now_ms();
            l.used = now_ms();
            l.stopped = false;
            l.overage_stopped = false;
            l.pending.clear();
            l.turn_at = 0;
            let queued = l.queue.first().map(|q| QueuedMessage {
                id: q.id.clone(),
                text: q.text.clone(),
                images: q.images.clone(),
            });
            if queued.is_some() {
                l.queue.remove(0);
            }
            queued
        };
        if result.get("cancelled").and_then(Value::as_bool) != Some(true) {
            let mut conf = self.conf(uid);
            conf["doneAt"] = json!(now_ms());
            self.update_meta(
                uid,
                MetaPatch {
                    conf: Some(conf),
                    ..MetaPatch::default()
                },
            )?;
            if !self.viewing(uid) {
                let body = result
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Finished");
                self.notify("done", uid, body, None);
            }
        }
        self.touch(uid);
        if let Some(q) = queue {
            self.send(
                uid,
                SendSpec {
                    text: q.text,
                    images: q.images,
                    mode: SendMode::Steer,
                    confirm: Vec::new(),
                },
            )
            .await?;
        }
        Ok(true)
    }

    pub async fn driver_exit(&self, uid: &str, generation: u64, reason: Option<&str>) -> bool {
        let matches = self.generation(uid) == generation;
        if !matches {
            return false;
        }
        write_lock(&self.inner.drivers).remove(uid);
        let mut state = write_lock(&self.inner.state);
        let Some(l) = state.live.get_mut(uid) else {
            return false;
        };
        if l.generation != generation {
            return false;
        }
        l.pending.clear();
        l.status = if reason.is_some() {
            Status::Error
        } else {
            Status::Idle
        };
        l.text = reason.map(|s| clip(s.lines().next().unwrap_or(s), 160));
        l.since = now_ms();
        l.own.clear();
        drop(state);
        self.cancel_owner_questions(uid);
        self.touch(uid);
        true
    }

    pub fn note(&self, uid: &str, level: &str, text: &str, body: Option<&str>) {
        let item = json!({"k":"note","id":format!("b{}",crate::baton_env::rid(8)),"ts":now_ms(),"level":level,"text":text,"body":body});
        let _ = self.push_transcript_item(uid, item.clone());
        self.emit(json!({"t":"items","uid":uid,"items":[item]}));
    }

    pub fn notify(&self, kind: &str, uid: &str, body: &str, ask: Option<&str>) {
        let Some(session) = self.view(uid) else {
            return;
        };
        let prefs = read_lock(&self.inner.prefs).clone();
        let enabled = match kind {
            "needs" => prefs.notify.needs,
            "done" => prefs.notify.done,
            _ => false,
        };
        if !enabled {
            return;
        }
        let body = if prefs.privacy {
            String::new()
        } else {
            clip(body, 180)
        };
        self.emit(json!({"t":"notify","kind":kind,"uid":uid,"title":session["title"],"body":body,"seen":self.viewing(uid),"ask":ask}));
    }

    pub async fn open(&self, uid: &str, quiet: bool) -> Result<Value, HubError> {
        let row = self.require_row(uid)?;
        let data = row.data;
        let path = data.get("path").and_then(Value::as_str).unwrap_or("");
        let items = self.read_items(uid, path)?;
        if !quiet {
            self.mark_read(uid);
        }
        let page = transcript::open_page(&items, transcript::PAGE);
        let mut out = page;
        out["session"] = self.view(uid).unwrap_or(Value::Null);
        Ok(out)
    }

    pub fn earlier(&self, uid: &str, before: &str, until: Option<&str>) -> Result<Value, HubError> {
        let row = self.require_row(uid)?;
        let path = row.data.get("path").and_then(Value::as_str).unwrap_or("");
        let items = self.read_items(uid, path)?;
        Ok(transcript::earlier(&items, before, until))
    }

    pub fn watching(&self, uid: &str, delta: isize) {
        let mut state = write_lock(&self.inner.state);
        let l = state
            .live
            .entry(uid.to_owned())
            .or_insert_with(LiveSession::new);
        if delta < 0 {
            l.watchers = l.watchers.saturating_sub(delta.unsigned_abs());
        } else {
            l.watchers = l.watchers.saturating_add(delta as usize);
        }
        l.used = now_ms();
    }

    pub async fn shutdown(&self) -> Result<(), HubError> {
        let drivers = {
            let mut state = write_lock(&self.inner.state);
            for l in state.live.values_mut() {
                l.generation = l.generation.wrapping_add(1);
            }
            let mut drivers = write_lock(&self.inner.drivers);
            std::mem::take(&mut *drivers)
                .into_values()
                .collect::<Vec<_>>()
        };
        let questions = {
            let mut state = write_lock(&self.inner.state);
            std::mem::take(&mut state.owner_questions)
        };
        for (_, q) in questions {
            let _ = q.answer.send(json!({"choice":"cancel"}));
        }
        for driver in drivers {
            driver.close().await.map_err(HubError::Driver)?;
        }
        Ok(())
    }

    fn view_locked(&self, state: &HubState, row: &SessionRow) -> Value {
        let r = &row.data;
        let meta = state
            .meta
            .get(&row.uid)
            .cloned()
            .unwrap_or_else(SessionMeta::blank);
        let live = state.live.get(&row.uid);
        let account = r.get("account").and_then(Value::as_str).unwrap_or("");
        let has_driver = read_lock(&self.inner.drivers)
            .get(&row.uid)
            .is_some_and(|d| d.alive());
        let own = has_driver || live.is_some_and(|l| l.status == Status::Starting);
        let own_question = live.and_then(|l| l.own.first());
        let status = if own_question.is_some() {
            Status::Waiting
        } else if own || live.is_some_and(|l| !l.pending.is_empty()) {
            live.map(|l| l.status).unwrap_or(Status::Idle)
        } else {
            live.filter(|l| l.status == Status::Error)
                .map(|l| l.status)
                .unwrap_or_else(|| parse_status(r.get("liveStatus")))
        };
        let cwd = str_field(r, "cwd");
        let title = meta
            .title
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| live.and_then(|l| l.info.get("title").and_then(Value::as_str)))
            .or_else(|| r.get("title").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .unwrap_or("Untitled");
        let model = live
            .and_then(|l| l.info.get("model").and_then(Value::as_str))
            .or_else(|| r.get("model").and_then(Value::as_str))
            .unwrap_or("");
        let updated = r.get("updated").and_then(Value::as_i64).unwrap_or(0).max(
            live.and_then(|l| l.info.get("updated").and_then(Value::as_i64))
                .unwrap_or(0),
        );
        let done_at = conf_i64(&meta.conf, "doneAt");
        json!({
            "uid":row.uid,"account":account,"id":r.get("id").cloned().unwrap_or(Value::Null),"cwd":cwd,
            "project":cwd.rsplit('/').next().unwrap_or(""),"title":title,"preview":str_field(r,"preview"),
            "firstPrompt":str_field(r,"firstPrompt"),"model":model,
            "effort":live.and_then(|l|l.info.get("effort").and_then(Value::as_str)).or_else(||r.get("effort").and_then(Value::as_str)).unwrap_or(""),
            "access":live.and_then(|l|l.info.get("access")).cloned().or_else(||meta.conf.get("access").cloned()).or_else(||r.get("access").cloned()).unwrap_or(Value::Null),
            "readOnly":meta.conf.get("readOnly").cloned().unwrap_or(Value::Null),
            "created":int_field(r,"created"),"updated":updated,"turns":int_field(r,"turns"),"tools":int_field(r,"tools"),
            "tokIn":int_field(r,"tokIn"),"tokOut":int_field(r,"tokOut"),"tokCacheR":int_field(r,"tokCacheR"),"tokCacheW":int_field(r,"tokCacheW"),
            "cost":r.get("cost").cloned().unwrap_or(Value::Null),"ctxUsed":live.and_then(|l|l.info.get("ctxUsed")).cloned().or_else(||r.get("ctxUsed").cloned()).unwrap_or(json!(0)),
            "ctxMax":live.and_then(|l|l.info.get("ctxMax")).cloned().or_else(||r.get("ctxMax").cloned()).unwrap_or(json!(0)),
            "origin":if meta.conf.get("baton").and_then(Value::as_bool)==Some(true){"baton"}else{r.get("origin").and_then(Value::as_str).unwrap_or("")},
            "parent":r.get("parent").cloned().unwrap_or(Value::Null),"path":r.get("path").cloned().unwrap_or(Value::Null),
            "pinned":meta.pinned != 0,"archived":meta.archived != 0,"unread":done_at > meta.read_at && status != Status::Working,
            "note":meta.note,"status":status.as_str(),
            "statusText":own_question.and_then(|p|p.get("tool").and_then(Value::as_str).map(|s|format!("Wants to use {s}"))).or_else(||live.and_then(|l|l.text.clone())),
            "owner":if own {json!("baton")} else {Value::Null},"pid":read_lock(&self.inner.drivers).get(&row.uid).and_then(|d|d.pid()),
            "since":live.map(|l|l.since),"pending":live.map(|l| {let mut p=l.pending.clone();p.extend(l.own.clone());p}).unwrap_or_default(),
            "queue":live.map(|l|l.queue.iter().map(|q|json!({"id":q.id,"text":q.text,"images":q.images})).collect::<Vec<_>>()).unwrap_or_default(),
            "watchers":live.map(|l|l.watchers).unwrap_or(0),
        })
    }

    fn public_accounts(&self) -> Vec<Value> {
        read_lock(&self.inner.accounts)
            .iter()
            .filter_map(|a| {
                let mut v = serde_json::to_value(a).ok()?;
                if let Some(o) = v.as_object_mut() {
                    o.remove("accountFile");
                    if !o.contains_key("installed") || o["installed"].is_null() {
                        o.insert(
                            "installed".into(),
                            json!(crate::baton_env::which(&a.bin, None).is_some()),
                        );
                    }
                }
                Some(v)
            })
            .collect()
    }

    fn require_row(&self, uid: &str) -> Result<SessionRow, HubError> {
        read_lock(&self.inner.state)
            .rows
            .get(uid)
            .cloned()
            .ok_or_else(|| HubError::MissingSession(uid.to_owned()))
    }

    fn check_reserve_for_row(&self, uid: &str, confirm: &[String]) -> Result<(), HubError> {
        let row = self.require_row(uid)?;
        let account = str_field(&row.data, "account");
        let model = read_lock(&self.inner.state)
            .live
            .get(uid)
            .and_then(|l| {
                l.info
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| {
                self.conf(uid)
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| {
                row.data
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        self.check_reserve(&account, model.as_deref(), confirm)
    }

    fn check_reserve(
        &self,
        account: &str,
        model: Option<&str>,
        confirm: &[String],
    ) -> Result<(), HubError> {
        (read_lock(&self.inner.release_reserves))(confirm);
        let questions = (read_lock(&self.inner.reserve))(account, model)
            .into_iter()
            .filter(|q| !confirm.contains(&q.key))
            .map(|q| policy::ConfirmItem {
                key: q.key,
                title: q.title,
                text: q.text,
            })
            .collect::<Vec<_>>();
        if questions.is_empty() {
            return Ok(());
        }
        Err(HubError::Refused(policy::Verdict {
            ok: false,
            confirm: Some(questions),
            refuse: None,
        }))
    }

    fn check_policy(
        &self,
        account: &str,
        cwd: &str,
        model: Option<&str>,
        confirm: &[String],
    ) -> Result<(), HubError> {
        let verdict = policy::check(
            &read_lock(&self.inner.accounts),
            &read_lock(&self.inner.prefs),
            account,
            cwd,
            model,
            confirm,
        );
        if verdict.ok {
            Ok(())
        } else {
            Err(HubError::Refused(verdict))
        }
    }

    fn check_policy_for_row(&self, uid: &str, confirm: &[String]) -> Result<(), HubError> {
        let row = self.require_row(uid)?;
        let account = str_field(&row.data, "account");
        let cwd = str_field(&row.data, "cwd");
        let model = read_lock(&self.inner.state)
            .live
            .get(uid)
            .and_then(|l| {
                l.info
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| {
                self.conf(uid)
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| {
                row.data
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        self.check_policy(&account, &cwd, model.as_deref(), confirm)
    }

    fn account_for_uid(&self, uid: &str) -> Option<config::Account> {
        let id = read_lock(&self.inner.state)
            .rows
            .get(uid)?
            .data
            .get("account")?
            .as_str()?
            .to_owned();
        read_lock(&self.inner.accounts)
            .iter()
            .find(|a| a.id == id)
            .cloned()
    }

    fn update_meta(&self, uid: &str, patch: MetaPatch) -> Result<(), HubError> {
        let old = self.meta(uid);
        let m = SessionMeta {
            pinned: patch.pinned.unwrap_or(old.pinned),
            archived: patch.archived.unwrap_or(old.archived),
            read_at: patch.read_at.unwrap_or(old.read_at),
            title: patch.title.unwrap_or(old.title),
            note: patch.note.unwrap_or(old.note),
            conf: patch.conf.unwrap_or(old.conf),
        };
        {
            let conn = mutex_lock(&self.inner.conn);
            conn.execute("INSERT INTO meta(uid,pinned,archived,readAt,title,note,conf) VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(uid) DO UPDATE SET pinned=excluded.pinned,archived=excluded.archived,readAt=excluded.readAt,title=excluded.title,note=excluded.note,conf=excluded.conf",
                params![uid,m.pinned,m.archived,m.read_at,m.title,m.note,serde_json::to_string(&m.conf).unwrap_or_else(|_|"{}".into())])?;
        }
        write_lock(&self.inner.state).meta.insert(uid.to_owned(), m);
        self.touch(uid);
        Ok(())
    }

    fn touch(&self, uid: &str) {
        if let Some(session) = self.view(uid) {
            self.emit(json!({"t":"sessions","list":[session]}));
        }
        self.emit(json!({"t":"badge","n":self.attention().len()}));
    }

    pub(crate) fn emit(&self, event: Value) {
        let _ = self.inner.events.send(event);
    }

    fn push_transcript_item(&self, uid: &str, item: Value) -> Result<(), HubError> {
        self.push_transcript_items(uid, &[item])
    }

    fn push_transcript_items(&self, uid: &str, items: &[Value]) -> Result<(), HubError> {
        let row = self.require_row(uid)?;
        let conn = mutex_lock(&self.inner.conn);
        db::write(&conn, |conn| {
            for item in items {
                let Some(id) = item.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let kind = item.get("k").and_then(Value::as_str).unwrap_or("");
                let ts = item.get("ts").and_then(Value::as_i64).unwrap_or(0);
                let data = serde_json::to_string(item).unwrap_or_else(|_| "{}".into());
                let old: Option<String> = conn
                    .query_row(
                        "SELECT data FROM items WHERE uid=?1 AND id=?2",
                        params![uid, id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if old.as_deref() == Some(data.as_str()) {
                    continue;
                }
                if old.is_some() {
                    conn.execute("DELETE FROM fts WHERE rowid IN (SELECT rowid FROM ftsmap WHERE uid=?1 AND item=?2)", params![uid, id])?;
                    conn.execute(
                        "DELETE FROM ftsmap WHERE uid=?1 AND item=?2",
                        params![uid, id],
                    )?;
                }
                conn.execute("INSERT INTO items(uid,id,k,ts,data) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(uid,id) DO UPDATE SET k=excluded.k,ts=excluded.ts,data=excluded.data", params![uid,id,kind,ts,data])?;
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                if !text.trim().is_empty() {
                    db::fts_add(conn, uid, id, kind, ts, text)?;
                }
            }
            if !items.is_empty() {
                let recent = items
                    .iter()
                    .rev()
                    .find(|it| it["k"] == "user" || it["k"] == "text")
                    .and_then(|it| it.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                conn.execute("UPDATE sessions SET preview=CASE WHEN ?1='' THEN preview ELSE ?1 END,updated=?2 WHERE uid=?3", params![clip(recent,180),now_ms(),uid])?;
            }
            Ok(())
        })?;
        drop(conn);
        if let Some(mut row_data) = self.row(uid) {
            row_data.data["updated"] = json!(now_ms());
            let mut state = write_lock(&self.inner.state);
            state.rows.insert(
                uid.to_owned(),
                SessionRow {
                    uid: uid.to_owned(),
                    data: row_data.data,
                },
            );
        }
        let _ = row;
        Ok(())
    }

    fn read_items(&self, uid: &str, _path: &str) -> Result<Vec<Value>, HubError> {
        let conn = mutex_lock(&self.inner.conn);
        let mut stmt = conn.prepare("SELECT data FROM items WHERE uid=?1 ORDER BY ts,id")?;
        let stored = stmt
            .query_map([uid], |r| r.get::<_, String>(0))?
            .filter_map(Result::ok)
            .filter_map(|raw| serde_json::from_str::<Value>(&raw).ok())
            .collect::<Vec<_>>();
        if !stored.is_empty() {
            return Ok(stored);
        }
        // OpenCode history is read from its own database through the read-only adapter.
        let row = self.require_row(uid)?;
        if self.account_for_uid(uid).and_then(|a| a.history).as_deref() == Some("opencode-db") {
            let Some(oc) = crate::opencode_db::open_oc_db(&crate::opencode_db::default_oc_db())
            else {
                return Ok(Vec::new());
            };
            let id = row.data.get("id").and_then(Value::as_str).unwrap_or("");
            return Ok(crate::opencode_db::oc_texts(&oc, id).into_iter().map(|x| {
                json!({"k":if x.role == "user" {"user"} else {"text"},"id":x.id,"ts":x.ts,"text":x.text})
            }).collect());
        }
        // Claude file history remains a read-only fallback for legacy rows not yet imported into items.
        let path = row.data.get("path").and_then(Value::as_str).unwrap_or("");
        if path.is_empty() {
            return Ok(Vec::new());
        }
        let parsed = transcript::read_transcript(path).unwrap_or_default();
        Ok(parsed)
    }

    fn cancel_owner_questions(&self, uid: &str) {
        let mut state = write_lock(&self.inner.state);
        let ids = state
            .owner_questions
            .iter()
            .filter(|(_, q)| q.uid == uid)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ids {
            if let Some(q) = state.owner_questions.remove(&id) {
                let _ = q.answer.send(json!({"choice":"cancel"}));
            }
        }
    }

    fn remove_session(&self, uid: &str) -> Result<(), HubError> {
        {
            let conn = mutex_lock(&self.inner.conn);
            conn.execute("DELETE FROM sessions WHERE uid=?1", [uid])?;
            conn.execute("DELETE FROM meta WHERE uid=?1", [uid])?;
            conn.execute("DELETE FROM items WHERE uid=?1", [uid])?;
            db::fts_clear(&conn, uid)?;
        }
        let mut state = write_lock(&self.inner.state);
        state.rows.remove(uid);
        state.meta.remove(uid);
        state.live.remove(uid);
        drop(state);
        write_lock(&self.inner.drivers).remove(uid);
        self.emit(json!({"t":"gone","uid":uid}));
        Ok(())
    }
}

#[derive(Default)]
struct MetaPatch {
    pinned: Option<i64>,
    archived: Option<i64>,
    read_at: Option<i64>,
    title: Option<Option<String>>,
    note: Option<Option<String>>,
    conf: Option<Value>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn mutex_lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn read_lock<T>(m: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    m.read().unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn write_lock<T>(m: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    m.write().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn row_object(row: &Row<'_>, names: &[String]) -> rusqlite::Result<Value> {
    let mut out = Map::new();
    for (i, name) in names.iter().enumerate() {
        let value = match row.get_ref(i)? {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(n) => json!(n),
            rusqlite::types::ValueRef::Real(n) => json!(n),
            rusqlite::types::ValueRef::Text(s) => json!(String::from_utf8_lossy(s).into_owned()),
            rusqlite::types::ValueRef::Blob(b) => json!(base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                b
            )),
        };
        out.insert(name.clone(), value);
    }
    Ok(Value::Object(out))
}

fn usage_summary(conn: &Connection) -> rusqlite::Result<Value> {
    let mut stmt = conn
        .prepare("SELECT account,COUNT(*) FROM sessions GROUP BY account ORDER BY COUNT(*) DESC")?;
    let mut total = 0i64;
    let mut by_account = Map::new();
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (account, count) = row?;
        total += count;
        by_account.insert(account, json!(count));
    }
    Ok(json!({"total":total,"byAccount":by_account}))
}

fn int_field(v: &Value, key: &str) -> i64 {
    v.get(key).and_then(Value::as_i64).unwrap_or(0)
}
fn str_field(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_owned()
}
fn conf_i64(conf: &Value, key: &str) -> i64 {
    conf.get(key).and_then(Value::as_i64).unwrap_or(0)
}
fn nonempty(s: &str) -> Option<String> {
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_owned())
}
fn clip(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}
fn one_line(s: &str, max: usize) -> String {
    clip(&s.split_whitespace().collect::<Vec<_>>().join(" "), max)
}
fn merge_object(dst: &mut Value, src: &Value) {
    if !dst.is_object() {
        *dst = json!({});
    }
    if let (Some(dst), Some(src)) = (dst.as_object_mut(), src.as_object()) {
        for (key, value) in src {
            if !value.is_null() {
                dst.insert(key.clone(), value.clone());
            }
        }
    }
}
fn access_name(access: config::Access) -> &'static str {
    match access {
        config::Access::Plan => "plan",
        config::Access::Ask => "ask",
        config::Access::Edits => "edits",
        config::Access::Auto => "auto",
        config::Access::Full => "full",
    }
}
fn parse_status(status: Option<&Value>) -> Status {
    match status.and_then(Value::as_str) {
        Some("starting") => Status::Starting,
        Some("working") => Status::Working,
        Some("waiting") => Status::Waiting,
        Some("error") => Status::Error,
        _ => Status::Idle,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{default_accounts, AccountGroup};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeDriver {
        sent: AtomicUsize,
        interrupted: AtomicUsize,
        closed: AtomicUsize,
    }
    impl FakeDriver {
        fn new() -> Self {
            Self {
                sent: AtomicUsize::new(0),
                interrupted: AtomicUsize::new(0),
                closed: AtomicUsize::new(0),
            }
        }
    }
    impl SessionDriver for FakeDriver {
        fn send<'a>(&'a self, _: &'a str, _: &'a [Value], _: &'a str) -> DriverFuture<'a, ()> {
            self.sent.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
        fn interrupt(&self) -> DriverFuture<'_, ()> {
            self.interrupted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
        fn answer<'a>(&'a self, _: &'a str, _: &'a Value) -> DriverFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn configure<'a>(&'a self, _: &'a Value) -> DriverFuture<'a, bool> {
            Box::pin(async { Ok(true) })
        }
        fn close(&self) -> DriverFuture<'_, ()> {
            self.closed.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    }

    fn test_hub() -> Hub {
        let mut accounts = default_accounts();
        for a in &mut accounts {
            a.installed = Some(true);
        }
        // The default work account has folder restrictions. Tests use the personal Codex account.
        assert_eq!(
            accounts
                .iter()
                .find(|a| a.id == "openai-plus")
                .unwrap()
                .group,
            AccountGroup::Personal
        );
        let conn = Connection::open_in_memory().unwrap();
        let hub = Hub::from_connection(conn, accounts, config::Prefs::default()).unwrap();
        {
            let conn = mutex_lock(&hub.inner.conn);
            conn.execute("INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,effort,access,created,updated,turns,tools,tokIn,tokOut,origin) VALUES('openai-plus:s1','openai-plus','s1','/tmp/project','Example',1,'preview','first','gpt','', 'ask',1,10,1,0,2,3,'baton')",[]).unwrap();
        }
        hub.load_registry().unwrap();
        hub
    }

    #[test]
    fn registry_view_meta_persistence_and_boot_snapshot() {
        let hub = test_hub();
        assert_eq!(hub.view("openai-plus:s1").unwrap()["title"], "Example");
        hub.pin("openai-plus:s1", true).unwrap();
        hub.rename("openai-plus:s1", "  Renamed  ").unwrap();
        hub.annotate("openai-plus:s1", " note ").unwrap();
        hub.mark_unread("openai-plus:s1").unwrap();
        let view = hub.view("openai-plus:s1").unwrap();
        assert_eq!(view["pinned"], true);
        assert_eq!(view["title"], "Renamed");
        assert_eq!(view["note"], "note");
        assert_eq!(view["unread"], true);
        let boot = hub.boot_snapshot();
        assert_eq!(boot["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(boot["summary"]["total"], 1);
        assert_eq!(boot["runtime"], "rust");
    }

    #[test]
    fn stale_driver_generation_events_are_ignored_and_subscriptions_count() {
        let hub = test_hub();
        let first = hub.next_generation("openai-plus:s1");
        let second = hub.next_generation("openai-plus:s1");
        assert!(!hub.set_status(
            "openai-plus:s1",
            first,
            Status::Working,
            Some("stale".into())
        ));
        assert!(hub.set_status(
            "openai-plus:s1",
            second,
            Status::Working,
            Some("Working".into())
        ));
        hub.subscribe_client("window", ["openai-plus:s1".to_owned()]);
        assert_eq!(hub.view("openai-plus:s1").unwrap()["watchers"], 1);
        hub.remove_client("window");
        assert_eq!(hub.view("openai-plus:s1").unwrap()["watchers"], 0);
    }

    #[test]
    fn presence_marks_read_and_expires() {
        let hub = test_hub();
        hub.mark_unread("openai-plus:s1").unwrap();
        assert_eq!(hub.view("openai-plus:s1").unwrap()["unread"], true);
        hub.set_presence(
            "phone",
            Some("openai-plus:s1"),
            true,
            Some(Duration::from_secs(60)),
        );
        assert!(hub.viewing("openai-plus:s1"));
        assert_eq!(hub.view("openai-plus:s1").unwrap()["unread"], false);
        hub.remove_client("phone");
        assert!(!hub.viewing("openai-plus:s1"));
    }

    #[tokio::test]
    async fn owner_question_resolves_only_for_the_matching_session() {
        let hub = test_hub();
        let h = hub.clone();
        let task = tokio::spawn(async move {
            h.ask_owner(
                "openai-plus:s1",
                json!({"tool":"use_connection","title":"Approve","type":"permission"}),
            )
            .await
            .unwrap()
        });
        tokio::task::yield_now().await;
        let pending = read_lock(&hub.inner.state)
            .live
            .get("openai-plus:s1")
            .unwrap()
            .own[0]
            .clone();
        let id = pending["id"].as_str().unwrap().to_owned();
        hub.answer("openai-plus:s1", &id, json!({"choice":"deny"}))
            .await
            .unwrap();
        assert_eq!(task.await.unwrap()["choice"], "deny");
    }

    #[tokio::test]
    async fn send_delivers_once_and_queue_mode_waits_for_turn_end() {
        let hub = test_hub();
        let driver = Arc::new(FakeDriver::new());
        let generation = hub.attach_driver("openai-plus:s1", driver.clone()).unwrap();
        let sent = hub
            .send(
                "openai-plus:s1",
                SendSpec {
                    text: "hello".into(),
                    images: Vec::new(),
                    mode: SendMode::Steer,
                    confirm: Vec::new(),
                },
            )
            .await
            .unwrap();
        assert_eq!(sent["queued"], false);
        assert_eq!(driver.sent.load(Ordering::SeqCst), 1);
        hub.set_status(
            "openai-plus:s1",
            generation,
            Status::Working,
            Some("Working".into()),
        );
        let queued = hub
            .send(
                "openai-plus:s1",
                SendSpec {
                    text: "after this turn".into(),
                    images: Vec::new(),
                    mode: SendMode::Queue,
                    confirm: Vec::new(),
                },
            )
            .await
            .unwrap();
        assert_eq!(queued["queued"], true);
        assert_eq!(
            hub.view("openai-plus:s1").unwrap()["queue"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(driver.sent.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn interrupt_keeps_the_current_driver_generation() {
        let hub = test_hub();
        let driver = Arc::new(FakeDriver::new());
        let generation = hub.attach_driver("openai-plus:s1", driver.clone()).unwrap();
        hub.set_status(
            "openai-plus:s1",
            generation,
            Status::Working,
            Some("Working".into()),
        );
        hub.interrupt("openai-plus:s1").await.unwrap();
        assert_eq!(hub.generation("openai-plus:s1"), generation);
        assert!(hub.set_status("openai-plus:s1", generation, Status::Idle, None));
        assert_eq!(driver.interrupted.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn reserve_confirmation_gates_sends_and_paid_overage_interrupts() {
        let hub = test_hub();
        let driver = Arc::new(FakeDriver::new());
        let generation = hub.attach_driver("openai-plus:s1", driver.clone()).unwrap();
        hub.set_reserve_hooks(
            |_, _| {
                vec![crate::quota::ReserveQuestion {
                    key: "reserve:week".into(),
                    title: "Keep reserve".into(),
                    text: "This uses reserved capacity".into(),
                    until: Some(50),
                }]
            },
            |_| {},
        );
        let spec = |confirm: Vec<String>| SendSpec {
            text: "hello".into(),
            images: Vec::new(),
            mode: SendMode::Steer,
            confirm,
        };
        assert!(matches!(
            hub.send("openai-plus:s1", spec(Vec::new())).await,
            Err(HubError::Refused(_))
        ));
        assert_eq!(driver.sent.load(Ordering::SeqCst), 0);
        assert_eq!(
            hub.send("openai-plus:s1", spec(vec!["reserve:week".into()]))
                .await
                .unwrap()["queued"],
            false
        );
        let limits = crate::quota::LiveLimits {
            windows: Vec::new(),
            overage: Some(true),
        };
        assert!(
            hub.report_limits("openai-plus:s1", generation, limits.clone())
                .await
        );
        assert!(
            hub.report_limits("openai-plus:s1", generation, limits)
                .await
        );
        assert_eq!(driver.interrupted.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn release_invalidates_driver_and_clears_live_process() {
        let hub = test_hub();
        let driver = Arc::new(FakeDriver::new());
        hub.attach_driver("openai-plus:s1", driver.clone()).unwrap();
        let generation = hub.generation("openai-plus:s1");
        hub.release("openai-plus:s1").await.unwrap();
        assert!(hub.generation("openai-plus:s1") > generation);
        assert_eq!(hub.driver_count(), 0);
        assert_eq!(driver.closed.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn transcript_paging_and_row_metadata_survive_reload() {
        let hub = test_hub();
        let item = json!({"k":"user","id":"i1","ts":10,"text":"hello"});
        hub.push_transcript_item("openai-plus:s1", item.clone())
            .unwrap();
        hub.push_transcript_item("openai-plus:s1", item).unwrap();
        assert_eq!(hub.open_for_test_items("openai-plus:s1")[0]["id"], "i1");
        let conn = mutex_lock(&hub.inner.conn);
        assert_eq!(db::fts::count(&conn, "openai-plus:s1").unwrap(), 1);
        let meta: i64 = conn
            .query_row(
                "SELECT pinned FROM meta WHERE uid='openai-plus:s1'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        assert_eq!(meta, 0);
    }

    impl Hub {
        fn open_for_test_items(&self, uid: &str) -> Vec<Value> {
            self.read_items(uid, "").unwrap()
        }
    }
}
