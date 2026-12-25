//! Embedded terminals backed by a POSIX PTY (`libc::openpty`).
//!
//! Mirrors `core/pty.ts`: spawns a login shell (or an explicit command, such as
//! an SSH session to another machine) in the session's folder with the clean
//! `agent_env()` environment and optional account overrides.

use crate::baton_env::agent_env;
use crate::config::{account_env, load_accounts, Account};
use std::collections::HashMap;
use std::env;
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::io::{FromRawFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

#[derive(Clone, Default)]
pub struct PtyManager {
    terms: Arc<Mutex<HashMap<String, Arc<Mutex<TermHandle>>>>>,
}

struct TermHandle {
    child: Child,
    master: Option<File>,
    master_fd: RawFd,
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn count(&self) -> usize {
        self.terms.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    /// Spawns a PTY running `cmd` (or the user's interactive shell if `None`).
    /// `on_data` receives `Some(chunk)` for output and `None` once the process exits.
    pub fn open(
        &self,
        cwd: &str,
        account_id: Option<&str>,
        cols: u16,
        rows: u16,
        cmd: Option<&[String]>,
        on_data: Arc<dyn Fn(&str, Option<String>) + Send + Sync + 'static>,
    ) -> Result<String, String> {
        let id = gen_id();
        let (cols, rows) = (cols.max(1), rows.max(1));

        let mut master_fd: RawFd = -1;
        let mut slave_fd: RawFd = -1;
        let mut ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };

        let rc = unsafe {
            libc::openpty(
                &mut master_fd,
                &mut slave_fd,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut ws,
            )
        };
        if rc != 0 {
            return Err(format!("openpty failed: {}", std::io::Error::last_os_error()));
        }

        // Prevent fd leaks across unrelated execs.
        unsafe {
            libc::fcntl(master_fd, libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(slave_fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }

        let default_cmd = interactive_shell();
        let argv = cmd.filter(|c| !c.is_empty()).unwrap_or(&default_cmd);
        let program = &argv[0];
        let args = &argv[1..];

        let mut extra: Vec<(String, Option<String>)> = Vec::new();
        if let Some(acc_id) = account_id {
            if let Some(acc) = find_account(acc_id) {
                for (k, v) in account_env(&acc) {
                    extra.push((k.to_string(), v));
                }
            }
        }
        extra.push(("TERM".into(), Some("xterm-256color".into())));
        extra.push(("COLORTERM".into(), Some("truecolor".into())));
        extra.push(("TERM_PROGRAM".into(), Some("Baton".into())));
        let extra_refs: Vec<(&str, Option<String>)> =
            extra.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        let env_map = agent_env(&extra_refs, None);

        let home = env::var("HOME").unwrap_or_else(|_| "/".into());
        let workdir = if Path::new(cwd).is_dir() { cwd } else { home.as_str() };

        let slave_in = unsafe { Stdio::from_raw_fd(libc::dup(slave_fd)) };
        let slave_out = unsafe { Stdio::from_raw_fd(libc::dup(slave_fd)) };
        let slave_err = unsafe { Stdio::from_raw_fd(slave_fd) };

        let mut command = Command::new(program);
        command
            .args(args)
            .current_dir(workdir)
            .env_clear()
            .envs(env_map)
            .stdin(slave_in)
            .stdout(slave_out)
            .stderr(slave_err);

        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                    // Best-effort controlling tty; non-fatal in restricted sandboxes.
                }
                Ok(())
            });
        }

        let child = match command.spawn() {
            Ok(c) => c,
            Err(e) => {
                unsafe {
                    libc::close(master_fd);
                }
                return Err(format!("spawn {program}: {e}"));
            }
        };

        let master = unsafe { File::from_raw_fd(master_fd) };
        let reader_fd = unsafe { libc::dup(master_fd) };
        if reader_fd < 0 {
            let err = std::io::Error::last_os_error();
            let mut c = child;
            let _ = c.kill();
            let _ = c.wait();
            return Err(format!("dup master fd failed: {err}"));
        }
        unsafe {
            libc::fcntl(reader_fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        let mut reader = unsafe { File::from_raw_fd(reader_fd) };

        let handle = Arc::new(Mutex::new(TermHandle {
            child,
            master: Some(master),
            master_fd,
        }));
        self.terms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), Arc::clone(&handle));

        let terms = Arc::clone(&self.terms);
        let id_clone = id.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut pending: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        pending.extend_from_slice(&buf[..n]);
                        let text = drain_utf8(&mut pending);
                        if !text.is_empty() {
                            on_data(&id_clone, Some(text));
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    // Linux returns EIO when the slave side of a PTY closes.
                    Err(_) => break,
                }
            }
            if !pending.is_empty() {
                on_data(&id_clone, Some(String::from_utf8_lossy(&pending).into_owned()));
            }
            if let Some(h) = terms.lock().unwrap_or_else(|e| e.into_inner()).remove(&id_clone) {
                let mut guard = h.lock().unwrap_or_else(|e| e.into_inner());
                let _ = guard.child.wait();
            }
            on_data(&id_clone, None);
        });

        Ok(id)
    }

    pub fn write(&self, id: &str, data: &str) -> bool {
        let Some(h) = self
            .terms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
        else {
            return false;
        };
        let mut guard = h.lock().unwrap_or_else(|e| e.into_inner());
        match guard.master.as_mut() {
            Some(m) => m.write_all(data.as_bytes()).is_ok(),
            None => false,
        }
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> bool {
        let Some(h) = self
            .terms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
        else {
            return false;
        };
        let guard = h.lock().unwrap_or_else(|e| e.into_inner());
        if guard.master.is_none() {
            return false;
        }
        let ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        unsafe { libc::ioctl(guard.master_fd, libc::TIOCSWINSZ, &ws) == 0 }
    }

    pub fn close(&self, id: &str) -> bool {
        let Some(h) = self
            .terms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
        else {
            return false;
        };
        let mut guard = h.lock().unwrap_or_else(|e| e.into_inner());
        // Drop master fd first so the child sees EOF/HUP on its tty.
        drop(guard.master.take());
        let pid = guard.child.id() as libc::pid_t;
        if pid > 0 {
            unsafe {
                libc::kill(pid, libc::SIGHUP);
            }
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        while std::time::Instant::now() < deadline {
            match guard.child.try_wait() {
                Ok(Some(_)) | Err(_) => return true,
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(10)),
            }
        }
        let _ = guard.child.kill();
        let _ = guard.child.wait();
        true
    }
}

fn interactive_shell() -> Vec<String> {
    let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let shell = if Path::new(&shell).exists() {
        shell
    } else {
        "/bin/sh".into()
    };
    vec![shell, "-l".into()]
}

fn find_account(id: &str) -> Option<Account> {
    let accounts_path = crate::baton_env::home_dir().join("accounts.json");
    load_accounts(&accounts_path, None)
        .into_iter()
        .find(|a| a.id == id)
}

fn gen_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::getrandom(&mut b);
    hex::encode(b)
}

/// Drains valid UTF-8 prefix bytes, preserving any trailing incomplete multi-byte
/// sequence for the next read.
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    match std::str::from_utf8(pending) {
        Ok(s) => {
            let out = s.to_string();
            pending.clear();
            out
        }
        Err(e) => {
            let valid_up_to = e.valid_up_to();
            let mut out = String::from_utf8_lossy(&pending[..valid_up_to]).into_owned();
            if let Some(error_len) = e.error_len() {
                out.push('\u{FFFD}');
                pending.drain(..valid_up_to + error_len);
            } else {
                pending.drain(..valid_up_to);
            }
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn drain_utf8_preserves_split_multibyte_char() {
        let mut buf = "hé".as_bytes()[..2].to_vec(); // 'h' + first byte of 'é'
        assert_eq!(drain_utf8(&mut buf), "h");
        assert_eq!(buf.len(), 1);
        buf.push("hé".as_bytes()[2]);
        assert_eq!(drain_utf8(&mut buf), "é");
        assert!(buf.is_empty());
    }

    #[test]
    fn pty_roundtrip_write_resize_and_exit() {
        let mgr = PtyManager::new();
        let (tx, rx) = mpsc::channel();
        let cmd = vec!["/bin/sh".into(), "-c".into(), "cat".into()];
        let id = mgr
            .open(
                "/tmp",
                None,
                80,
                24,
                Some(&cmd),
                Arc::new(move |_id, chunk| {
                    let _ = tx.send(chunk);
                }),
            )
            .expect("open pty");

        assert_eq!(mgr.count(), 1);
        assert!(mgr.resize(&id, 100, 30));
        assert!(mgr.write(&id, "baton-pty-ok\n"));

        let mut seen = String::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while std::time::Instant::now() < deadline && !seen.contains("baton-pty-ok") {
            if let Ok(Some(chunk)) = rx.recv_timeout(Duration::from_millis(200)) {
                seen.push_str(&chunk);
            }
        }
        assert!(seen.contains("baton-pty-ok"), "unexpected PTY output: {seen:?}");

        assert!(mgr.close(&id));
        assert_eq!(mgr.count(), 0);
    }
}
