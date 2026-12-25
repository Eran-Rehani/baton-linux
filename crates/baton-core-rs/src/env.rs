use std::collections::{HashMap, HashSet};
use std::env;
use std::path::{Path, PathBuf};

const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

pub fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

pub fn data_dir() -> PathBuf {
    if let Ok(d) = env::var("BATON_DATA") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    if cfg!(target_os = "macos") {
        return home_dir().join("Library/Application Support/Baton");
    }
    if let Ok(xdg) = env::var("XDG_DATA_HOME") {
        if xdg.starts_with('/') {
            return PathBuf::from(xdg).join("baton");
        }
    }
    home_dir().join(".local/share/baton")
}

pub fn expand(p: &str) -> PathBuf {
    if p == "~" {
        home_dir()
    } else if let Some(rest) = p.strip_prefix("~/") {
        home_dir().join(rest)
    } else {
        PathBuf::from(p)
    }
}

pub fn tilde(p: &str) -> String {
    let h = home_dir().to_string_lossy().to_string();
    if p == h {
        "~".to_string()
    } else if let Some(rest) = p.strip_prefix(&(h.clone() + "/")) {
        format!("~/{rest}")
    } else {
        p.to_string()
    }
}

/// True when `path` equals `root` or lies strictly beneath it (slash boundary enforced).
pub fn within(path: &str, root: &str) -> bool {
    let r = expand(root).to_string_lossy().trim_end_matches('/').to_string();
    path == r || path.starts_with(&(r + "/"))
}

/// Random base32 identifier using CSPRNG (`getrandom`).
pub fn rid(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    let _ = getrandom::getrandom(&mut bytes);
    bytes.iter().map(|b| BASE32[(b & 31) as usize] as char).collect()
}

pub fn is_dropped_env_key(k: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "ANTHROPIC_",
        "CLAUDE",
        "OPENAI_",
        "CODEX_",
        "GEMINI_",
        "GOOGLE_API",
        "GOOGLE_GENAI",
        "DEEPSEEK_",
        "OPENROUTER_",
        "MISTRAL_",
        "XAI_",
        "AZURE_OPENAI_",
        "GROQ_",
        "COHERE_",
        "TOGETHER_",
        "FIREWORKS_",
        "HF_TOKEN",
        "HUGGINGFACE_",
        "PERPLEXITY_",
        "DASHSCOPE_",
        "AI_GATEWAY",
        "BATON_",
        "npm_",
        "BUN_",
        "DYLD_",
        "LD_",
        "BASH_FUNC_",
    ];
    PREFIXES.iter().any(|p| k.starts_with(p))
}

/// Clean environment for every child agent/command process.
/// Strips API keys, gateway overrides, LD_*, DYLD_*, BATON_*, and exported Bash functions.
pub fn agent_env(extra: &[(&str, Option<String>)], login_path: Option<&str>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for (k, v) in env::vars() {
        if !is_dropped_env_key(&k) {
            out.insert(k, v);
        }
    }
    if let Some(lp) = login_path {
        out.insert("PATH".to_string(), lp.to_string());
    }
    out.insert("HOME".to_string(), home_dir().to_string_lossy().to_string());
    if out.get("USER").map(String::is_empty).unwrap_or(true) {
        out.insert("USER".to_string(), "user".to_string());
    }
    if out.get("LOGNAME").map(String::is_empty).unwrap_or(true) {
        let u = out.get("USER").cloned().unwrap_or_else(|| "user".to_string());
        out.insert("LOGNAME".to_string(), u);
    }
    out.entry("TERM".to_string()).or_insert_with(|| "xterm-256color".to_string());
    out.entry("LANG".to_string()).or_insert_with(|| "en_US.UTF-8".to_string());
    for (k, v) in extra {
        match v {
            Some(val) => {
                out.insert((*k).to_string(), val.clone());
            }
            None => {
                out.remove(*k);
            }
        }
    }
    out
}

pub fn interactive_shell() -> Vec<String> {
    if cfg!(target_os = "macos") {
        return vec!["/bin/zsh".into(), "-il".into()];
    }
    let sh = env::var("SHELL")
        .ok()
        .filter(|s| s.starts_with('/') && Path::new(s).exists())
        .unwrap_or_else(|| {
            ["/bin/zsh", "/bin/bash", "/usr/bin/bash", "/bin/sh"]
                .iter()
                .find(|p| Path::new(p).exists())
                .copied()
                .unwrap_or("/bin/sh")
                .to_string()
        });
    let base = Path::new(&sh).file_name().and_then(|s| s.to_str()).unwrap_or("");
    if base == "sh" || base == "dash" {
        vec![sh, "-i".into()]
    } else {
        vec![sh, "-i".into(), "-l".into()]
    }
}

pub fn which(bin: &str, search_path: Option<&str>) -> Option<PathBuf> {
    let expanded = expand(bin);
    if expanded.is_absolute() {
        return expanded.exists().then_some(expanded);
    }
    let path_str = search_path
        .map(String::from)
        .or_else(|| env::var("PATH").ok())
        .unwrap_or_default();
    for dir in path_str.split(':').filter(|d| !d.is_empty()) {
        let cand = Path::new(dir).join(bin);
        if cand.exists() {
            return Some(cand);
        }
    }
    None
}

pub fn dedup_strings(list: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for s in list {
        if seen.insert(s.clone()) {
            out.push(s);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_env_strips_secrets_and_applies_none_removals() {
        env::set_var("ANTHROPIC_API_KEY", "sk-test");
        env::set_var("AZURE_OPENAI_API_KEY", "az-test");
        env::set_var("LD_PRELOAD", "/tmp/x.so");
        env::set_var("BASH_FUNC_evil%%", "() { :; }");
        let e = agent_env(&[("CLAUDE_CONFIG_DIR", None)], Some("/usr/bin:/bin"));
        env::remove_var("ANTHROPIC_API_KEY");
        env::remove_var("AZURE_OPENAI_API_KEY");
        env::remove_var("LD_PRELOAD");
        env::remove_var("BASH_FUNC_evil%%");
        assert!(!e.contains_key("ANTHROPIC_API_KEY"));
        assert!(!e.contains_key("AZURE_OPENAI_API_KEY"));
        assert!(!e.contains_key("LD_PRELOAD"));
        assert!(!e.contains_key("BASH_FUNC_evil%%"));
        assert!(!e.contains_key("CLAUDE_CONFIG_DIR"));
        assert_eq!(e.get("PATH").map(String::as_str), Some("/usr/bin:/bin"));
    }

    #[test]
    fn within_enforces_slash_boundary() {
        assert!(within("/foo/bar", "/foo/bar"));
        assert!(within("/foo/bar/baz", "/foo/bar/"));
        assert!(!within("/foo/bar2", "/foo/bar"));
    }
}
