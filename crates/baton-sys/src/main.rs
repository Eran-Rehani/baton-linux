use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::CString;
use std::fs;
use std::mem::MaybeUninit;
use std::path::Path;

const SHELL_MARK: &[u8] = b"shell-snapshots/snapshot-";

#[derive(Serialize)]
struct Monitor {
    id: &'static str,
    group: &'static str,
    label: &'static str,
    state: &'static str,
    value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
}

/// Extract PPID safely from /proc/<pid>/stat.
/// Handles arbitrary process comm names containing spaces or ')' by locating the LAST ')'.
fn read_ppid(stat_str: &str) -> Option<u32> {
    let close = stat_str.rfind(')')?;
    let rest = stat_str.get(close + 1..)?;
    let mut parts = rest.split_whitespace();
    let _state = parts.next()?;
    parts.next()?.parse::<u32>().ok()
}

fn count_shells(pids: &[u32]) -> std::io::Result<HashMap<String, u32>> {
    let want: HashSet<u32> = pids.iter().copied().collect();
    let mut counts: HashMap<String, u32> = pids.iter().map(|p| (p.to_string(), 0)).collect();
    if want.is_empty() {
        return Ok(counts);
    }
    let entries = fs::read_dir("/proc")?;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let dir = entry.path();
        let Ok(stat) = fs::read_to_string(dir.join("stat")) else {
            continue;
        };
        let Some(ppid) = read_ppid(&stat) else {
            continue;
        };
        if !want.contains(&ppid) {
            continue;
        }
        let mut cmdline = Vec::new();
        if let Ok(f) = fs::File::open(dir.join("cmdline")) {
            use std::io::Read;
            if f.take(65_536).read_to_end(&mut cmdline).is_err() {
                continue;
            }
        } else {
            continue;
        }
        if cmdline.windows(SHELL_MARK.len()).any(|w| w == SHELL_MARK) {
            *counts.entry(ppid.to_string()).or_insert(0) += 1;
        }
    }
    Ok(counts)
}

fn free_disk_gib(path: &str) -> Option<u64> {
    let c_path = CString::new(path).ok()?;
    let mut st = MaybeUninit::<libc::statvfs>::uninit();
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), st.as_mut_ptr()) };
    if rc != 0 {
        return None;
    }
    let st = unsafe { st.assume_init() };
    let avail_bytes = (st.f_bavail as u128).saturating_mul(st.f_frsize as u128);
    Some((avail_bytes / (1024 * 1024 * 1024)) as u64)
}

fn read_meminfo_kb(content: &str, key: &str) -> Option<u64> {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix(key) {
            let val = rest.trim_start_matches(':').trim().split_whitespace().next()?;
            return val.parse::<u64>().ok();
        }
    }
    None
}

fn parse_psi_avg10(content: &str, kind: &str) -> Option<f64> {
    for line in content.lines() {
        if line.split_whitespace().next() == Some(kind) {
            for tok in line.split_whitespace() {
                if let Some(v) = tok.strip_prefix("avg10=") {
                    return v.parse::<f64>().ok().filter(|v| (0.0..=100.0).contains(v));
                }
            }
        }
    }
    None
}

fn read_power_monitor() -> Option<Monitor> {
    let dir = Path::new("/sys/class/power_supply");
    let entries = fs::read_dir(dir).ok()?;
    let mut on_ac: Option<bool> = None;
    let mut bat_pct: Option<String> = None;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if on_ac.is_none()
            && (name.starts_with("AC") || name.starts_with("ACAD") || name.starts_with("ADP"))
        {
            if let Ok(s) = fs::read_to_string(entry.path().join("online")) {
                on_ac = match s.trim() { "1" => Some(true), "0" => Some(false), _ => None };
            }
        }
        if bat_pct.is_none() && name.starts_with("BAT") {
            if let Ok(s) = fs::read_to_string(entry.path().join("capacity")) {
                let t = s.trim();
                if t.parse::<u8>().is_ok_and(|p| p <= 100) {
                    bat_pct = Some(t.to_string());
                }
            }
        }
    }
    if on_ac.is_none() && bat_pct.is_none() {
        return None;
    }
    let (state, value) = match (on_ac, bat_pct) {
        (Some(true), _) => ("ok", "AC Power".to_string()),
        (_, Some(pct)) => ("info", format!("Battery {pct}%")),
        _ => ("info", "Battery".to_string()),
    };
    Some(Monitor {
        id: "power",
        group: "This Machine",
        label: "Power",
        state,
        value,
        detail: None,
    })
}

fn system_status(path: &str) -> Vec<Monitor> {
    let mem_text = fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let total_kb = read_meminfo_kb(&mem_text, "MemTotal:");
    let avail_kb = read_meminfo_kb(&mem_text, "MemAvailable:");
    let avail_pct = match (total_kb, avail_kb) {
        (Some(t), Some(a)) if t > 0 && a <= t => Some(((a as f64 / t as f64) * 100.0).round() as u64),
        _ => None,
    };

    let psi_text = fs::read_to_string("/proc/pressure/memory").unwrap_or_default();
    let some10 = parse_psi_avg10(&psi_text, "some");
    let full10 = parse_psi_avg10(&psi_text, "full");

    let mem_state = match avail_pct {
        None => "info",
        Some(p) if p < 5 || full10.unwrap_or(0.0) >= 5.0 => "bad",
        Some(p) if p < 10 || some10.unwrap_or(0.0) >= 10.0 => "warn",
        Some(_) => "ok",
    };
    let mem_detail = match some10 {
        Some(s) => Some(match full10 {
            Some(f) => format!("PSI some {s}% · full {f}% (10s)"),
            None => format!("PSI some {s}% (10s)"),
        }),
        None => Some("Hibernated agents use no memory.".to_string()),
    };

    let free_gb = free_disk_gib(path);
    let disk_state = match free_gb {
        None => "info",
        Some(g) if g < 30 => "bad",
        Some(g) if g < 50 => "warn",
        Some(_) => "ok",
    };

    let mut out = vec![
        Monitor {
            id: "mem",
            group: "This Machine",
            label: "Memory available",
            state: mem_state,
            value: avail_pct.map(|p| format!("{p}%")).unwrap_or_else(|| "Unknown".into()),
            detail: mem_detail,
        },
        Monitor {
            id: "disk",
            group: "This Machine",
            label: "Free disk",
            state: disk_state,
            value: free_gb.map(|g| format!("{g} GB")).unwrap_or_else(|| "Unknown".into()),
            detail: Some("Your floors: 50 GB soft, 30 GB hard.".into()),
        },
    ];
    if let Some(p) = read_power_monitor() {
        out.push(p);
    }
    out
}

fn main() -> std::io::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("count-shells") => {
            let pids = args[1..].iter().map(|s| {
                s.parse::<u32>().ok().filter(|p| *p > 0).ok_or(std::io::ErrorKind::InvalidInput)
            }).collect::<Result<Vec<_>, _>>()?;
            let res = count_shells(&pids)?;
            println!("{}", serde_json::to_string(&res)?);
        }
        Some("system-status") => {
            let path = args.get(1).map(String::as_str).unwrap_or("/");
            let res = system_status(path);
            println!("{}", serde_json::to_string(&res)?);
        }
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
        }
        _ => {
            eprintln!("usage: baton-sys <count-shells [pid...] | system-status [path] | --version>");
            std::process::exit(2);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ppid_handles_spaces_and_parens_in_comm() {
        assert_eq!(read_ppid("42 (weird ) proc) S 17 17 17"), Some(17));
        assert_eq!(read_ppid("99 (bash) R 1 1 1"), Some(1));
        assert_eq!(read_ppid("invalid"), None);
    }

    #[test]
    fn meminfo_and_psi_parsers() {
        let mem = "MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n";
        assert_eq!(read_meminfo_kb(mem, "MemTotal:"), Some(16384000));
        assert_eq!(read_meminfo_kb(mem, "MemAvailable:"), Some(8192000));
        let psi = "some avg10=1.25 avg60=0.50 avg300=0.10 total=100\nfull avg10=0.05 avg60=0.00 avg300=0.00 total=5\n";
        assert_eq!(parse_psi_avg10(psi, "some"), Some(1.25));
        assert_eq!(parse_psi_avg10(psi, "full"), Some(0.05));
    }

    #[test]
    fn malformed_pressure_is_unknown() {
        for psi in ["somewhere avg10=1", "some avg10=NaN", "some avg10=-1", "some avg10=101"] {
            assert_eq!(parse_psi_avg10(psi, "some"), None);
        }
    }
}
