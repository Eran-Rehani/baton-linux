use gtk::prelude::*;
use gtk::{Application, ApplicationWindow};
use serde_json::Value;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use webkit2gtk::{
    NavigationPolicyDecision, NavigationPolicyDecisionExt, PolicyDecisionExt, PolicyDecisionType,
    SettingsExt, URIRequestExt, WebView, WebViewExt,
};

fn data_dir() -> PathBuf {
    if let Ok(d) = env::var("BATON_DATA") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    if let Ok(xdg) = env::var("XDG_DATA_HOME") {
        if xdg.starts_with('/') {
            return PathBuf::from(xdg).join("baton");
        }
    }
    env::home_dir().filter(|p| p.is_absolute()).expect("No absolute home directory").join(".local/share/baton")
}

fn read_core_url() -> Option<String> {
    let path = data_dir().join("core.json");
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 16 * 1024 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let port = v.get("port")?.as_u64()?;
    let token = v.get("token")?.as_str()?;
    let pid = v.get("pid").and_then(|x| x.as_i64())?;
    if pid <= 0 || !(1..=65535).contains(&port) || token.is_empty()
        || !token.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b))
    {
        return None;
    }
    // Check process is alive on Linux via /proc/<pid>
    if !PathBuf::from(format!("/proc/{pid}")).exists() {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}/?t={token}"))
}

fn core_bin() -> PathBuf {
    let home_bin = env::home_dir()
        .filter(|p| p.is_absolute())
        .expect("No absolute home directory")
        .join(".local/bin");
    let sibling_bin = env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(PathBuf::from));

    for name in ["baton-core-rs", "baton-core"] {
        let sibling = sibling_bin.as_ref().map(|dir| dir.join(name));
        let installed = home_bin.join(name);
        for candidate in sibling.into_iter().chain(std::iter::once(installed)) {
            if candidate.exists() {
                return candidate;
            }
        }
    }

    home_bin.join("baton-core-rs")
}

fn ensure_core_url() -> Result<String, String> {
    if let Some(url) = read_core_url() {
        return Ok(url);
    }
    let bin = core_bin();
    if !bin.exists() {
        return Err(format!(
            "neither baton-core-rs nor baton-core was found (checked beside the shell and in ~/.local/bin; last checked {})",
            bin.display()
        ));
    }
    Command::new(&bin)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to start {}: {e}", bin.display()))?;

    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline {
        if let Some(url) = read_core_url() {
            return Ok(url);
        }
        thread::sleep(Duration::from_millis(120));
    }
    Err(format!("{} did not become ready within 12s", bin.display()))
}

fn open_external(uri: &str) {
    if uri.starts_with("https://") || uri.starts_with("http://") || uri.starts_with("mailto:") {
        let _ = Command::new("/usr/bin/xdg-open")
            .arg(uri)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn window_title(raw: &str) -> String {
    let clean: String = raw.chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(160)
        .collect();
    match clean.trim() {
        "" => "Baton".into(),
        title => title.into(),
    }
}

fn local_page(uri: &str, origin: &str) -> bool {
    uri.strip_prefix(origin).is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

fn build_ui(app: &Application) {
    if let Some(window) = app.active_window() {
        window.present();
        return;
    }
    let url = match ensure_core_url() {
        Ok(u) => u,
        Err(msg) => {
            eprintln!("Baton: {msg}");
            std::process::exit(1);
        }
    };
    let origin = url
        .split("/?t=")
        .next()
        .unwrap_or("http://127.0.0.1")
        .to_string();

    let window = ApplicationWindow::builder()
        .application(app)
        .title("Baton")
        .default_width(1320)
        .default_height(880)
        .build();

    let webview = WebView::builder().is_ephemeral(true).build();

    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_enable_javascript(true);
        settings.set_enable_developer_extras(env::var("BATON_DEVTOOLS").is_ok());
        settings.set_enable_smooth_scrolling(true);
        settings.set_enable_page_cache(false);
    }

    // Route external links out to the user's browser; never navigate away from loopback core.
    let allowed = origin;
    webview.connect_decide_policy(move |_view, decision, kind| {
        if kind == PolicyDecisionType::NavigationAction || kind == PolicyDecisionType::NewWindowAction {
            if let Some(action) = decision.downcast_ref::<NavigationPolicyDecision>()
                .and_then(|nav| nav.navigation_action())
            {
                if let Some(uri) = action.request().and_then(|req| req.uri()) {
                    if local_page(&uri, &allowed) {
                        if kind == PolicyDecisionType::NavigationAction {
                            return false;
                        }
                    } else if action.is_user_gesture() && !uri.contains("?t=") {
                        open_external(&uri);
                    }
                }
            }
            decision.ignore();
            return true;
        }
        false
    });

    // The core owns desktop notifications, including privacy and seen-state checks.
    webview.connect_show_notification(|_, _| true);
    let win_ref = window.downgrade();
    webview.connect_title_notify(move |view| {
        if let Some(win) = win_ref.upgrade() {
            win.set_title(&window_title(view.title().as_deref().unwrap_or_default()));
        }
    });

    webview.load_uri(&url);
    window.add(&webview);
    window.show_all();
}

fn main() {
    // On Linux with NVIDIA GPUs (especially Kepler/GTX 770), WebKitGTK 4.1 renders a blank window
    // unless DMA-BUF / hardware compositing is disabled before GTK/WebKit initializes.
    if env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
        && PathBuf::from("/proc/driver/nvidia/version").exists()
    {
        env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    if env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none()
        && PathBuf::from("/proc/driver/nvidia/version").exists()
    {
        env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    }
    let app = Application::builder()
        .application_id("io.github.eranrehani.baton")
        .build();
    app.connect_activate(build_ui);
    app.run();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_is_scoped_to_the_core_port() {
        let origin = "http://127.0.0.1:1234";
        assert!(local_page("http://127.0.0.1:1234/index.html", origin));
        for other in ["http://127.0.0.1:12345/", "http://127.0.0.1:1234@example.org/", "data:text/html,", "blob:other"] {
            assert!(!local_page(other, origin));
        }
    }

    #[test]
    fn title_is_bounded_and_single_line() {
        assert_eq!(window_title(" \n\t "), "Baton");
        assert_eq!(window_title("  Work\n\u{202e}space "), "Workspace");
        assert_eq!(window_title(&"א".repeat(200)).chars().count(), 160);
    }
}
