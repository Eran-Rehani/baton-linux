use std::collections::HashMap;

const KB: f64 = 1024.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobState {
    Running,
    Waiting,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CpuInfo {
    pub load: f64,
    pub cores: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MemInfo {
    pub used: f64,
    pub total: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GpuInfo {
    pub name: String,
    pub load: Option<f64>,
    pub used: Option<f64>,
    pub total: Option<f64>,
    pub temp: Option<f64>,
    pub watts: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DiskInfo {
    pub name: String,
    pub free: f64,
    pub total: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatteryInfo {
    pub pct: u32,
    pub plugged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TmuxSession {
    pub name: String,
    pub attached: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct MachineStatus {
    pub os: Option<String>,
    pub uptime: Option<f64>,
    pub cpu: Option<CpuInfo>,
    pub mem: Option<MemInfo>,
    pub gpus: Option<Vec<GpuInfo>>,
    pub disks: Vec<DiskInfo>,
    pub battery: Option<BatteryInfo>,
    pub tmux: Option<Vec<TmuxSession>>,
}

fn num(s: Option<&str>) -> Option<f64> {
    let v: f64 = s?.trim().parse().ok()?;
    v.is_finite().then_some(v)
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// `"@name"` lines split probe output into named sections.
pub fn parts(out: &str) -> HashMap<String, Vec<String>> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let mut current: Option<String> = None;
    for line in out.split('\n') {
        let trimmed = line.trim();
        if let Some(name) = trimmed.strip_prefix('@') {
            if !name.is_empty() && name.bytes().all(is_word_byte) {
                let key = name.to_string();
                map.insert(key.clone(), Vec::new());
                current = Some(key);
                continue;
            }
        }
        if let Some(ref key) = current {
            if !trimmed.is_empty() {
                map.entry(key.clone()).or_default().push(line.trim_end().to_string());
            }
        }
    }
    map
}

/// Does any candidate path or name match a closed entry (case-insensitive)?
/// Note: omits NFKC normalization to remain `std`-only.
pub fn is_closed(closed: &[String], what: &[&str]) -> bool {
    closed.iter().any(|c| {
        if c.is_empty() {
            return false;
        }
        let needle = c.to_lowercase();
        what.iter()
            .any(|w| !w.is_empty() && w.to_lowercase().contains(&needle))
    })
}

/// Parse Slurm durations: `1-02:03:04`, `02:03:04`, `03:04`.
pub fn seconds(t: Option<&str>) -> Option<u64> {
    let s = t?;
    let (days, rest) = if let Some((d, r)) = s.split_once('-') {
        if d.is_empty() || !d.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        (d.parse::<u64>().ok()?, r)
    } else {
        (0, s)
    };

    let mut segs = rest.split(':');
    let first = segs.next()?;
    let second = segs.next()?;
    let third = segs.next();

    if first.is_empty() || !first.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }

    let (hours, mins, secs_raw) = if let Some(last) = third {
        if second.is_empty() || !second.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        (first.parse::<u64>().ok()?, second.parse::<u64>().ok()?, last)
    } else {
        (0, first.parse::<u64>().ok()?, second)
    };

    let secs_digits_len = secs_raw.bytes().take_while(|b| b.is_ascii_digit()).count();
    if secs_digits_len == 0 {
        return None;
    }
    let secs = secs_raw[..secs_digits_len].parse::<u64>().ok()?;

    days.checked_mul(86_400)?
        .checked_add(hours.checked_mul(3_600)?)?
        .checked_add(mins.checked_mul(60)?)?
        .checked_add(secs)
}

/// Map a Slurm queue state string to a `JobState`.
pub fn state(s: &str) -> JobState {
    if ["RUNNING", "COMPLETING", "CONFIGURING", "STAGE_OUT"]
        .iter()
        .any(|p| s.starts_with(p))
    {
        JobState::Running
    } else if ["PENDING", "REQUEUED", "SUSPENDED", "RESV", "PREEMPTED"]
        .iter()
        .any(|p| s.starts_with(p))
    {
        JobState::Waiting
    } else if s.starts_with("COMPLETED") {
        JobState::Done
    } else if s.starts_with("CANCELLED") {
        JobState::Cancelled
    } else {
        JobState::Failed
    }
}

/// In accounting (`sacct`), `PREEMPTED` is terminal (`Failed`); in the queue it restarts (`Waiting`).
pub fn ended(s: &str) -> JobState {
    if s.starts_with("PREEMPTED") {
        JobState::Failed
    } else {
        state(s)
    }
}

/// Parse Slurm GRES GPU strings such as `gpu:4`, `gpu:a100:2`, `gres/gpu:h100:8(S:0)`.
pub fn gres(s: Option<&str>) -> Option<String> {
    let mut rest = s?;
    while let Some(idx) = rest.find("gpu:") {
        let after = &rest[idx + 4..];
        let token_len = after
            .bytes()
            .take_while(|b| is_word_byte(*b) || *b == b'-')
            .count();
        if token_len > 0 {
            let token = &after[..token_len];
            let tail = &after[token_len..];
            if let Some(after_colon) = tail.strip_prefix(':') {
                let digits_len = after_colon
                    .bytes()
                    .take_while(|b| b.is_ascii_digit())
                    .count();
                if digits_len > 0 {
                    let count = &after_colon[..digits_len];
                    return Some(format!("{count}× {}", token.to_uppercase()));
                }
            } else if token.bytes().all(|b| b.is_ascii_digit()) {
                return Some(format!("{token}× GPU"));
            }
        }
        rest = after;
    }
    None
}

/// Parse `nvidia-smi` / DRM CSV GPU lines.
pub fn gpus(lines: &[String]) -> Option<Vec<GpuInfo>> {
    let mut out = Vec::new();
    for line in lines {
        let cols: Vec<&str> = line.split(',').map(str::trim).collect();
        let raw_name = cols.first().copied().unwrap_or("");
        if raw_name.is_empty() {
            continue;
        }
        let name = raw_name
            .strip_prefix("NVIDIA GeForce ")
            .or_else(|| raw_name.strip_prefix("NVIDIA "))
            .unwrap_or(raw_name)
            .to_string();
        out.push(GpuInfo {
            name,
            load: num(cols.get(1).copied()),
            used: num(cols.get(2).copied()).map(|v| v * KB * KB),
            total: num(cols.get(3).copied()).map(|v| v * KB * KB),
            temp: num(cols.get(4).copied()),
            watts: num(cols.get(5).copied()),
        });
    }
    (!out.is_empty()).then_some(out)
}

fn parse_disks(lines: &[String]) -> Vec<DiskInfo> {
    lines
        .iter()
        .filter_map(|line| {
            let mut cols = line.split('|');
            let total = num(cols.next())?;
            let free = num(cols.next())?;
            let mount = cols.next()?;
            let name = if mount == "/System/Volumes/Data" {
                "Disk".to_string()
            } else {
                mount.to_string()
            };
            Some(DiskInfo {
                name,
                free: free * KB,
                total: total * KB,
            })
        })
        .collect()
}

fn parse_battery(lines: &[String]) -> Option<BatteryInfo> {
    let joined = lines.join(" ");
    let bytes = joined.as_bytes();
    let mut pct: Option<u32> = None;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'%' {
                pct = joined[start..i].parse::<u32>().ok();
                break;
            }
        } else {
            i += 1;
        }
    }
    let pct = pct?;
    let lower = joined.to_lowercase();
    let plugged = !lower.contains("discharging") && !lower.contains("battery power");
    Some(BatteryInfo { pct, plugged })
}

/// Parse Linux or macOS status probe output into structured telemetry using safe `f64` math.
pub fn parse_status(out: &str) -> MachineStatus {
    let sections = parts(out);

    let os = sections.get("os").and_then(|v| v.first()).cloned();
    let uptime = sections
        .get("up")
        .and_then(|v| v.first())
        .and_then(|s| num(Some(s)));

    let cpu = sections.get("cpu").and_then(|v| v.first()).and_then(|line| {
        let mut cols = line.split('|');
        let load = num(cols.next()).unwrap_or(0.0);
        let cores = num(cols.next()).filter(|&c| c > 0.0)?;
        let normalized = (load / 100.0 / cores).clamp(0.0, 1.0);
        Some(CpuInfo {
            load: normalized,
            cores,
        })
    });

    let mem = sections.get("mem").and_then(|v| {
        let total = num(v.first().map(String::as_str)).filter(|&t| t > 0.0)?;
        let used = num(v.get(1).map(String::as_str))
            .unwrap_or(0.0)
            .clamp(0.0, total);
        Some(MemInfo { used, total })
    });

    let gpu_list = sections.get("gpu").and_then(|v| gpus(v));
    let disks = sections
        .get("disk")
        .map(|v| parse_disks(v))
        .unwrap_or_default();
    let battery = sections.get("bat").and_then(|v| parse_battery(v));
    let tmux = sections.get("tmux").map(|lines| {
        lines
            .iter()
            .map(|line| {
                let mut cols = line.split('|');
                let name = cols.next().unwrap_or("").to_string();
                let attached = num(cols.next()).unwrap_or(0.0) > 0.0;
                TmuxSession { name, attached }
            })
            .collect()
    });

    MachineStatus {
        os,
        uptime,
        cpu,
        mem,
        gpus: gpu_list,
        disks,
        battery,
        tmux,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parts_splits_at_name_sections() {
        let raw = "ignored\n@os\nArch Linux\n\n@disk\n100|50|/   \n@not-valid\nstill disk\n@tmux\ndev|1\n";
        let p = parts(raw);
        assert_eq!(p.get("os"), Some(&vec!["Arch Linux".to_string()]));
        assert_eq!(
            p.get("disk"),
            Some(&vec![
                "100|50|/".to_string(),
                "@not-valid".to_string(),
                "still disk".to_string(),
            ])
        );
        assert_eq!(p.get("tmux"), Some(&vec!["dev|1".to_string()]));
        assert!(!p.contains_key("not-valid"));
    }

    #[test]
    fn seconds_parses_slurm_durations() {
        assert_eq!(seconds(Some("1-02:03:04")), Some(86_400 + 7_200 + 180 + 4));
        assert_eq!(seconds(Some("02:03:04")), Some(7_200 + 180 + 4));
        assert_eq!(seconds(Some("03:04")), Some(184));
        assert_eq!(seconds(Some("00:00:00")), Some(0));
        assert_eq!(seconds(Some("UNLIMITED")), None);
        assert_eq!(seconds(Some("")), None);
        assert_eq!(seconds(None), None);
    }

    #[test]
    fn gres_parses_gpu_specs() {
        assert_eq!(gres(Some("gpu:4")), Some("4× GPU".to_string()));
        assert_eq!(gres(Some("gpu:a100:2")), Some("2× A100".to_string()));
        assert_eq!(gres(Some("gres/gpu:h100:8(S:0)")), Some("8× H100".to_string()));
        assert_eq!(gres(Some("gpu:rtx-4090:1")), Some("1× RTX-4090".to_string()));
        assert_eq!(gres(Some("(null)")), None);
        assert_eq!(gres(Some("gpu:a100")), None);
        assert_eq!(gres(None), None);
    }

    #[test]
    fn slurm_state_and_ended_mapping() {
        assert_eq!(state("RUNNING"), JobState::Running);
        assert_eq!(state("COMPLETING"), JobState::Running);
        assert_eq!(state("CONFIGURING"), JobState::Running);
        assert_eq!(state("STAGE_OUT"), JobState::Running);
        assert_eq!(state("PENDING"), JobState::Waiting);
        assert_eq!(state("REQUEUED"), JobState::Waiting);
        assert_eq!(state("PREEMPTED"), JobState::Waiting);
        assert_eq!(state("COMPLETED"), JobState::Done);
        assert_eq!(state("CANCELLED by 1000"), JobState::Cancelled);
        assert_eq!(state("TIMEOUT"), JobState::Failed);

        assert_eq!(ended("PREEMPTED"), JobState::Failed);
        assert_eq!(ended("COMPLETED"), JobState::Done);
        assert_eq!(ended("CANCELLED+"), JobState::Cancelled);
    }

    #[test]
    fn gpus_parses_csv_lines() {
        let lines = vec![
            "NVIDIA GeForce RTX 4090, 82, 1024, 24564, 65, 310.5".to_string(),
            "NVIDIA A100-SXM4-80GB, 0, 0, 81920, , ".to_string(),
            " , 10, 10, 10, 10, 10".to_string(),
        ];
        let parsed = gpus(&lines).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "RTX 4090");
        assert_eq!(parsed[0].load, Some(82.0));
        assert_eq!(parsed[0].used, Some(1024.0 * 1024.0 * 1024.0));
        assert_eq!(parsed[0].total, Some(24564.0 * 1024.0 * 1024.0));
        assert_eq!(parsed[0].temp, Some(65.0));
        assert_eq!(parsed[0].watts, Some(310.5));
        assert_eq!(parsed[1].name, "A100-SXM4-80GB");
        assert_eq!(parsed[1].used, Some(0.0));
        assert_eq!(parsed[1].temp, None);
        assert_eq!(gpus(&[]), None);
    }

    #[test]
    fn is_closed_matches_case_insensitively() {
        let closed = vec!["SecretRun".to_string(), "holdout".to_string(), "".to_string()];
        assert!(is_closed(&closed, &["/home/u/secretrun/out.txt"]));
        assert!(is_closed(&closed, &["ok", "HOLDOUT_v2"]));
        assert!(!is_closed(&closed, &["/home/u/public", ""]));
    }

    #[test]
    fn parse_status_handles_linux_and_mac() {
        let linux = "\
@os
Ubuntu 24.04 LTS
@up
3600
@cpu
400|8
@mem
16000
8000
@disk
1000|400|/
@bat
87% Discharging
@gpu
Graphics, 25, , , , 
@tmux
work|1
bg|0
";
        let st = parse_status(linux);
        assert_eq!(st.os.as_deref(), Some("Ubuntu 24.04 LTS"));
        assert_eq!(st.uptime, Some(3600.0));
        assert_eq!(st.cpu, Some(CpuInfo { load: 0.5, cores: 8.0 }));
        assert_eq!(st.mem, Some(MemInfo { used: 8000.0, total: 16000.0 }));
        assert_eq!(
            st.disks,
            vec![DiskInfo {
                name: "/".to_string(),
                free: 400.0 * 1024.0,
                total: 1000.0 * 1024.0,
            }]
        );
        assert_eq!(st.battery, Some(BatteryInfo { pct: 87, plugged: false }));
        assert_eq!(st.gpus.as_ref().unwrap()[0].name, "Graphics");
        assert_eq!(
            st.tmux,
            Some(vec![
                TmuxSession { name: "work".to_string(), attached: true },
                TmuxSession { name: "bg".to_string(), attached: false },
            ])
        );

        let mac = "\
@os
macOS 15.1
@cpu
9999|0
@mem
100
500
@disk
200|100|/System/Volumes/Data
@bat
Now drawing from 'AC Power' -InternalBattery-0 100%; charged;
";
        let mst = parse_status(mac);
        assert_eq!(mst.os.as_deref(), Some("macOS 15.1"));
        assert_eq!(mst.cpu, None); // zero cores safely rejected
        assert_eq!(mst.mem, Some(MemInfo { used: 100.0, total: 100.0 })); // clamped to total
        assert_eq!(mst.disks[0].name, "Disk");
        assert_eq!(mst.battery, Some(BatteryInfo { pct: 100, plugged: true }));
    }
}
