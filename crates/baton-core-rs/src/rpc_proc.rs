use serde_json::{Map, Value};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fmt;
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, watch, Mutex as AsyncMutex};

/// Default timeout for a request. `Duration::ZERO` waits as long as the agent works.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long each shutdown step waits before escalating.
pub const CLOSE_GRACE: Duration = Duration::from_millis(2500);
/// Maximum number of stderr bytes retained for diagnostics.
pub const STDERR_CAP: usize = 16 * 1024;

/// A JSON-RPC error returned by an agent, or a transport/process error.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub message: String,
    pub code: Option<Value>,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
            data: None,
        }
    }

    pub fn with_code(message: impl Into<String>, code: Value) -> Self {
        Self {
            message: message.into(),
            code: Some(code),
            data: None,
        }
    }
}

impl fmt::Display for RpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RpcError {}

impl From<io::Error> for RpcError {
    fn from(e: io::Error) -> Self {
        Self::new(e.to_string())
    }
}

/// Callbacks for protocol traffic and process exit, matching `core/rpc-proc.ts`.
pub trait RpcHandler: Send + Sync {
    fn note(&self, method: &str, params: Value);
    fn request(&self, id: Value, method: &str, params: Value);
    fn exit(&self, reason: Option<String>);
}

/// A handler for agents whose traffic the caller does not need to observe.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopHandler;

impl RpcHandler for NoopHandler {
    fn note(&self, _method: &str, _params: Value) {}
    fn request(&self, _id: Value, _method: &str, _params: Value) {}
    fn exit(&self, _reason: Option<String>) {}
}

/// Split a byte stream into JSON lines, linear also for very large single-line replies.
/// Incomplete trailing data without a newline is ignored, as in `jsonLines()`.
pub async fn json_lines<R, F>(stream: R, mut on: F) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    F: FnMut(Value),
{
    let mut reader = BufReader::with_capacity(64 * 1024, stream);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).await?;
        if n == 0 {
            break;
        }
        if buf.last() != Some(&b'\n') {
            break;
        }
        let line = &buf[..n - 1];
        if line.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_slice::<Value>(line) {
            on(v);
        }
    }
    Ok(())
}

struct Inner {
    stdin: AsyncMutex<Option<ChildStdin>>,
    waits: StdMutex<HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>>,
    next_id: AtomicU64,
    err: StdMutex<Vec<u8>>,
    closed: AtomicBool,
    exited: AtomicBool,
    exit_tx: watch::Sender<bool>,
    last_use: AtomicU64,
    handler: Arc<dyn RpcHandler>,
}

impl Inner {
    fn touch(&self) {
        self.last_use.store(now_ms(), Ordering::Relaxed);
    }

    fn err_string(&self) -> String {
        let bytes = self.err.lock().unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn exit_reason(&self, code: Option<i32>) -> String {
        let err = self.err_string();
        let trimmed = err.trim();
        let lines: Vec<&str> = trimmed.lines().collect();
        let tail = if lines.len() > 6 {
            lines[lines.len() - 6..].join("\n")
        } else {
            lines.join("\n")
        };
        if tail.is_empty() {
            format!(
                "Agent process exited ({})",
                code.map(|c| c.to_string()).unwrap_or_else(|| "null".to_string())
            )
        } else {
            tail
        }
    }

    fn handle_message(&self, msg: Value) {
        let Some(obj) = msg.as_object() else {
            return;
        };
        let id = obj.get("id");
        if let Some(method) = obj
            .get("method")
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
        {
            let params = params_or_empty(obj.get("params"));
            if let Some(id) = id {
                self.handler.request(id.clone(), method, params);
            } else {
                self.handler.note(method, params);
            }
            return;
        }
        let Some(id) = id.and_then(Value::as_u64) else {
            return;
        };
        let Some(tx) = self.waits.lock().unwrap().remove(&id) else {
            return;
        };
        let result = match obj.get("error").filter(|e| !e.is_null()) {
            Some(err) => {
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|m| !m.is_empty())
                    .unwrap_or("Agent error")
                    .to_string();
                Err(RpcError {
                    message,
                    code: err.get("code").cloned(),
                    data: err.get("data").cloned(),
                })
            }
            None => Ok(obj.get("result").cloned().unwrap_or(Value::Null)),
        };
        let _ = tx.send(result);
    }
}

fn params_or_empty(params: Option<&Value>) -> Value {
    match params {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(v) => v.clone(),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// JSON-RPC over the stdio of a child process (Codex app-server, ACP agents).
pub struct RpcProcess {
    inner: Arc<Inner>,
    pid: Option<u32>,
}

impl RpcProcess {
    pub fn spawn<S: AsRef<OsStr>>(
        cmd: &[S],
        cwd: impl AsRef<Path>,
        extra_env: &[(&str, Option<String>)],
        handler: Arc<dyn RpcHandler>,
    ) -> io::Result<Self> {
        let Some((program, args)) = cmd.split_first() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "empty command",
            ));
        };
        let mut command = Command::new(program);
        command
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let login_path = std::env::var("PATH").ok();
        let env = crate::baton_env::agent_env(extra_env, login_path.as_deref());
        command.env_clear().envs(env);

        let mut child = command.spawn()?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "missing child stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "missing child stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "missing child stderr"))?;

        let (exit_tx, _exit_rx) = watch::channel(false);
        let inner = Arc::new(Inner {
            stdin: AsyncMutex::new(Some(stdin)),
            waits: StdMutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            err: StdMutex::new(Vec::with_capacity(STDERR_CAP)),
            closed: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            exit_tx,
            last_use: AtomicU64::new(now_ms()),
            handler,
        });

        let stdout_inner = Arc::clone(&inner);
        let stdout_task = tokio::spawn(async move {
            let _ = json_lines(stdout, |msg| stdout_inner.handle_message(msg)).await;
        });

        let stderr_inner = Arc::clone(&inner);
        let stderr_task = tokio::spawn(async move {
            let mut stderr = stderr;
            let mut tail: Vec<u8> = Vec::with_capacity(STDERR_CAP);
            let mut chunk = [0u8; 4096];
            loop {
                let n = match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                if n >= STDERR_CAP {
                    tail.clear();
                    tail.extend_from_slice(&chunk[n - STDERR_CAP..n]);
                } else {
                    tail.extend_from_slice(&chunk[..n]);
                    if tail.len() > STDERR_CAP {
                        let cut = tail.len() - STDERR_CAP;
                        tail.drain(..cut);
                    }
                }
                let mut shared = stderr_inner.err.lock().unwrap();
                shared.clear();
                shared.extend_from_slice(&tail);
            }
        });

        let exit_inner = Arc::clone(&inner);
        tokio::spawn(async move {
            let status = child.wait().await;
            let code = status.ok().and_then(|s| s.code());

            let mut stderr_task = stderr_task;
            if tokio::time::timeout(Duration::from_millis(200), &mut stderr_task)
                .await
                .is_err()
            {
                stderr_task.abort();
            }
            let mut stdout_task = stdout_task;
            if tokio::time::timeout(Duration::from_millis(200), &mut stdout_task)
                .await
                .is_err()
            {
                stdout_task.abort();
            }

            let why = if exit_inner.closed.load(Ordering::SeqCst) {
                None
            } else {
                Some(exit_inner.exit_reason(code))
            };
            exit_inner.closed.store(true, Ordering::SeqCst);
            let msg = why
                .clone()
                .unwrap_or_else(|| "Agent process closed".to_string());
            let waiters = std::mem::take(&mut *exit_inner.waits.lock().unwrap());
            for (_, tx) in waiters {
                let _ = tx.send(Err(RpcError::new(msg.clone())));
            }
            exit_inner.handler.exit(why);
            exit_inner.exited.store(true, Ordering::SeqCst);
            exit_inner.exit_tx.send_replace(true);
        });

        Ok(Self { inner, pid })
    }

    pub fn new<S: AsRef<OsStr>>(
        cmd: &[S],
        cwd: impl AsRef<Path>,
        extra_env: &[(&str, Option<String>)],
        handler: Arc<dyn RpcHandler>,
    ) -> io::Result<Self> {
        Self::spawn(cmd, cwd, extra_env, handler)
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn alive(&self) -> bool {
        !self.inner.closed.load(Ordering::SeqCst) && !self.inner.exited.load(Ordering::SeqCst)
    }

    pub fn closed(&self) -> bool {
        self.inner.closed.load(Ordering::SeqCst) || self.inner.exited.load(Ordering::SeqCst)
    }

    pub fn is_closed(&self) -> bool {
        self.closed()
    }

    pub fn err(&self) -> String {
        self.inner.err_string()
    }

    pub fn last_use_ms(&self) -> u64 {
        self.inner.last_use.load(Ordering::Relaxed)
    }

    async fn write_envelope(&self, fields: Map<String, Value>) -> Result<(), RpcError> {
        if !self.alive() {
            return Err(RpcError::new("Agent process is not running"));
        }
        self.inner.touch();
        let mut obj = Map::with_capacity(fields.len() + 1);
        obj.insert("jsonrpc".to_string(), Value::String("2.0".to_string()));
        obj.extend(fields);
        let mut bytes =
            serde_json::to_vec(&Value::Object(obj)).map_err(|e| RpcError::new(e.to_string()))?;
        bytes.push(b'\n');

        let mut guard = self.inner.stdin.lock().await;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| RpcError::new("Agent process is not running"))?;
        stdin.write_all(&bytes).await?;
        stdin.flush().await?;
        Ok(())
    }

    /// Send a request and wait for its response. `Duration::ZERO` waits indefinitely.
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RpcError> {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, mut rx) = oneshot::channel();
        self.inner.waits.lock().unwrap().insert(id, tx);

        let mut fields = Map::new();
        fields.insert("id".to_string(), Value::from(id));
        fields.insert("method".to_string(), Value::from(method));
        fields.insert("params".to_string(), params);
        if let Err(e) = self.write_envelope(fields).await {
            self.inner.waits.lock().unwrap().remove(&id);
            return Err(e);
        }

        if timeout.is_zero() {
            return match rx.await {
                Ok(result) => result,
                Err(_) => Err(RpcError::new("Agent process closed")),
            };
        }

        {
            tokio::select! {
                biased;
                res = &mut rx => {
                    return match res {
                        Ok(result) => result,
                        Err(_) => Err(RpcError::new("Agent process closed")),
                    };
                }
                _ = tokio::time::sleep(timeout) => {}
            }
        }
        let removed = self.inner.waits.lock().unwrap().remove(&id);
        if removed.is_some() {
            return Err(RpcError::new(format!(
                "No answer from the agent ({method})"
            )));
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err(RpcError::new("Agent process closed")),
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), RpcError> {
        let mut fields = Map::new();
        fields.insert("method".to_string(), Value::from(method));
        if let Some(p) = params.filter(|p| !p.is_null()) {
            fields.insert("params".to_string(), p);
        }
        self.write_envelope(fields).await
    }

    pub async fn reply(&self, id: Value, result: Value) -> Result<(), RpcError> {
        let mut fields = Map::new();
        fields.insert("id".to_string(), id);
        fields.insert("result".to_string(), result);
        self.write_envelope(fields).await
    }

    pub async fn refuse(&self, id: Value, message: &str) -> Result<(), RpcError> {
        let mut fields = Map::new();
        fields.insert("id".to_string(), id);
        fields.insert(
            "error".to_string(),
            serde_json::json!({ "code": -32601, "message": message }),
        );
        self.write_envelope(fields).await
    }

    async fn wait_exit(&self, grace: Duration) -> bool {
        if self.inner.exited.load(Ordering::SeqCst) {
            return true;
        }
        let mut rx = self.inner.exit_tx.subscribe();
        let done = matches!(
            tokio::time::timeout(grace, rx.wait_for(|v| *v)).await,
            Ok(Ok(_))
        );
        done
    }

    fn signal(&self, sig: i32) {
        if let Some(pid) = self.pid {
            unsafe {
                libc::kill(pid as libc::pid_t, sig);
            }
        }
    }

    pub async fn close_with_grace(&self, grace: Duration) {
        if self.inner.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let mut stdin = self.inner.stdin.lock().await;
            *stdin = None;
        }
        if self.wait_exit(grace).await {
            return;
        }
        self.signal(libc::SIGTERM);
        if self.wait_exit(grace).await {
            return;
        }
        self.signal(libc::SIGKILL);
    }

    pub async fn close(&self) {
        self.close_with_grace(CLOSE_GRACE).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::time::Instant;
    use tokio::sync::mpsc;

    #[derive(Debug)]
    enum Ev {
        Note(String, Value),
        Request(Value, String, Value),
        Exit(Option<String>),
    }

    struct ChanHandler(mpsc::UnboundedSender<Ev>);

    impl RpcHandler for ChanHandler {
        fn note(&self, method: &str, params: Value) {
            let _ = self.0.send(Ev::Note(method.to_string(), params));
        }

        fn request(&self, id: Value, method: &str, params: Value) {
            let _ = self
                .0
                .send(Ev::Request(id, method.to_string(), params));
        }

        fn exit(&self, reason: Option<String>) {
            let _ = self.0.send(Ev::Exit(reason));
        }
    }

    fn handler() -> (Arc<dyn RpcHandler>, mpsc::UnboundedReceiver<Ev>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let h: Arc<dyn RpcHandler> = Arc::new(ChanHandler(tx));
        (h, rx)
    }

    async fn next(rx: &mut mpsc::UnboundedReceiver<Ev>) -> Ev {
        tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("event timeout")
            .expect("handler channel closed")
    }

    #[tokio::test]
    async fn json_lines_reads_linear_large_lines_and_ignores_partial() {
        let big = "x".repeat(8 * 1024 * 1024);
        let data = format!(
            "{{\"big\":\"{big}\"}}\n\n{{\"n\":2}}\nnot-json\n{{\"partial\":1}}"
        );
        let mut seen = Vec::new();
        json_lines(data.as_bytes(), |v| seen.push(v)).await.unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["big"].as_str().unwrap().len(), big.len());
        assert_eq!(seen[1], json!({"n": 2}));
    }

    #[tokio::test]
    async fn call_correlates_and_reports_errors() {
        let (h, mut ev) = handler();
        let script = r#"IFS= read -r a; printf '{"jsonrpc":"2.0","id":1,"result":{"ok":1}}\n'; IFS= read -r b; printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"boom","data":7}}\n'; exec sleep 5"#;
        let p = RpcProcess::spawn(&["/bin/sh", "-c", script], ".", &[], h).unwrap();
        assert!(p.pid().is_some());
        assert!(p.alive());
        let v = p
            .call("first", json!({"a": 1}), Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(v, json!({"ok": 1}));
        let e = p
            .call("second", json!({}), Duration::from_secs(2))
            .await
            .unwrap_err();
        assert_eq!(e.message, "boom");
        assert_eq!(e.code, Some(json!(-32000)));
        assert_eq!(e.data, Some(json!(7)));
        p.close_with_grace(Duration::from_millis(100)).await;
        assert!(!p.alive());
        match next(&mut ev).await {
            Ev::Exit(reason) => assert_eq!(reason, None),
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn dispatches_notes_and_requests() {
        let (h, mut ev) = handler();
        let script = r#"printf '{"jsonrpc":"2.0","method":"ready","params":{"v":1}}\n{"jsonrpc":"2.0","id":"srv-1","method":"ask","params":{"q":"hi"}}\n{"jsonrpc":"2.0","method":"empty"}\n'; exec sleep 5"#;
        let p = RpcProcess::spawn(&["/bin/sh", "-c", script], ".", &[], h).unwrap();
        match next(&mut ev).await {
            Ev::Note(m, params) => {
                assert_eq!(m, "ready");
                assert_eq!(params, json!({"v": 1}));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        match next(&mut ev).await {
            Ev::Request(id, m, params) => {
                assert_eq!(id, json!("srv-1"));
                assert_eq!(m, "ask");
                assert_eq!(params, json!({"q": "hi"}));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        match next(&mut ev).await {
            Ev::Note(m, params) => {
                assert_eq!(m, "empty");
                assert_eq!(params, json!({}));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        p.close_with_grace(Duration::from_millis(50)).await;
        match next(&mut ev).await {
            Ev::Exit(reason) => assert_eq!(reason, None),
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn call_times_out() {
        let (h, _ev) = handler();
        let p = RpcProcess::spawn(
            &["/bin/sh", "-c", "exec sleep 5"],
            ".",
            &[],
            h,
        )
        .unwrap();
        let started = Instant::now();
        let e = p
            .call("slow", json!({}), Duration::from_millis(60))
            .await
            .unwrap_err();
        assert!(e.message.contains("No answer from the agent (slow)"));
        assert!(started.elapsed() < Duration::from_secs(1));
        p.close_with_grace(Duration::from_millis(50)).await;
    }

    #[tokio::test]
    async fn stderr_tail_is_bounded_and_exit_reason_has_last_lines() {
        let (h, mut ev) = handler();
        let script = r#"i=0; while [ $i -lt 4000 ]; do printf 'err line %05d padding padding padding\n' "$i" >&2; i=$((i+1)); done; exit 3"#;
        let p = RpcProcess::spawn(&["/bin/sh", "-c", script], ".", &[], h).unwrap();
        let reason = match next(&mut ev).await {
            Ev::Exit(reason) => reason.expect("exit reason"),
            other => panic!("unexpected event: {other:?}"),
        };
        assert_eq!(reason.lines().count(), 6, "{reason}");
        assert!(reason.starts_with("err line 03994"), "{reason}");
        assert!(reason.ends_with("err line 03999 padding padding padding"), "{reason}");
        let tail = p.err();
        assert!(tail.len() <= STDERR_CAP);
        assert!(tail.contains("err line 03999 padding padding padding"));
        assert!(!tail.contains("err line 00000"));
        assert!(p.closed());
    }

    #[tokio::test]
    async fn close_drops_stdin_and_escalates_signals() {
        let (h, mut ev) = handler();
        let p = RpcProcess::spawn(&["/bin/sh", "-c", "exec cat"], ".", &[], h).unwrap();
        p.close().await;
        match next(&mut ev).await {
            Ev::Exit(reason) => assert_eq!(reason, None),
            other => panic!("unexpected event: {other:?}"),
        }
        assert!(p.closed());

        let (h, mut ev) = handler();
        let p = RpcProcess::spawn(
            &["/bin/sh", "-c", "trap 'exit 0' TERM; while :; do :; done"],
            ".",
            &[],
            h,
        )
        .unwrap();
        let started = Instant::now();
        p.close_with_grace(Duration::from_millis(60)).await;
        assert!(started.elapsed() < Duration::from_secs(2));
        match next(&mut ev).await {
            Ev::Exit(reason) => assert_eq!(reason, None),
            other => panic!("unexpected event: {other:?}"),
        }

        let (h, mut ev) = handler();
        let p = RpcProcess::spawn(
            &["/bin/sh", "-c", "trap '' TERM; while :; do :; done"],
            ".",
            &[],
            h,
        )
        .unwrap();
        let started = Instant::now();
        p.close_with_grace(Duration::from_millis(60)).await;
        assert!(started.elapsed() < Duration::from_secs(2));
        match next(&mut ev).await {
            Ev::Exit(reason) => assert_eq!(reason, None),
            other => panic!("unexpected event: {other:?}"),
        }
        assert!(!p.alive());
    }

    #[tokio::test]
    async fn writes_jsonrpc_envelopes() {
        let path = std::env::temp_dir().join(format!(
            "baton-rpc-proc-test-{}.jsonl",
            std::process::id()
        ));
        let _ = fs::remove_file(&path);
        let path_str = path.to_string_lossy().to_string();
        let (h, mut ev) = handler();
        let script = r#"while IFS= read -r l; do printf '%s\n' "$l" >> "$0"; done"#;
        let p = RpcProcess::spawn(
            &["/bin/sh", "-c", script, path_str.as_str()],
            ".",
            &[],
            h,
        )
        .unwrap();
        p.notify("note", Some(json!({"x": 1}))).await.unwrap();
        p.notify("plain", None).await.unwrap();
        p.reply(json!(9), json!({"r": true})).await.unwrap();
        p.refuse(json!(10), "nope").await.unwrap();
        p.close().await;
        match next(&mut ev).await {
            Ev::Exit(reason) => assert_eq!(reason, None),
            other => panic!("unexpected event: {other:?}"),
        }
        let raw = fs::read_to_string(&path).unwrap();
        let _ = fs::remove_file(&path);
        let lines: Vec<Value> = raw
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(
            lines[0],
            json!({"jsonrpc": "2.0", "method": "note", "params": {"x": 1}})
        );
        assert_eq!(
            lines[1],
            json!({"jsonrpc": "2.0", "method": "plain"})
        );
        assert_eq!(
            lines[2],
            json!({"jsonrpc": "2.0", "id": 9, "result": {"r": true}})
        );
        assert_eq!(
            lines[3],
            json!({"jsonrpc": "2.0", "id": 10, "error": {"code": -32601, "message": "nope"}})
        );
    }

    #[tokio::test]
    async fn rejects_pending_calls_when_process_exits() {
        let (h, mut ev) = handler();
        let script = r#"IFS= read -r a; printf 'fatal line 1\nfatal line 2\n' >&2; exit 7"#;
        let p = RpcProcess::spawn(&["/bin/sh", "-c", script], ".", &[], h).unwrap();
        let e = p
            .call("never", json!({}), Duration::from_secs(2))
            .await
            .unwrap_err();
        assert_eq!(e.message, "fatal line 1\nfatal line 2");
        match next(&mut ev).await {
            Ev::Exit(reason) => {
                assert_eq!(reason.as_deref(), Some("fatal line 1\nfatal line 2"))
            }
            other => panic!("unexpected event: {other:?}"),
        }
        assert!(p.closed());
    }
}
