# Baton Linux

Watch, drive, and coordinate **Claude Code, Codex, Antigravity (`agy`), OpenCode, and Pi** from one fast, local-first Rust desktop app — with optional remote control from your Android phone over Tailscale.

> Linux (`x86_64`) port and full Rust rewrite of [MuzzyBear54/baton](https://github.com/MuzzyBear54/baton) (MIT License, original © 2026 Ben Cohen).

## Highlights

- **Pure Rust Backend & Desktop Shell** — `baton-core-rs` (**3.9 MB**, **~6.4 MB idle RAM**) + GTK3/WebKitGTK `baton` (**390 KB**). No Electron, no background Bun runtime on Linux.
- **Full RPC Parity (`82 / 82`)** — All upstream session, relay, ensemble, quota, search, terminal, connection, and remote SSH/Slurm RPCs implemented in Rust.
- **Multi-Agent Support** — Drives official agent protocols only: Claude Code (`stream-json`), Codex (`app-server`), ACP (`agy acp`, OpenCode), and Pi (`pi --mode rpc`), plus read-only OpenCode SQLite history sync.
- **Zero-Trust Security Defaults** — Official interfaces only, stripped subprocess environments, `0600` loopback token discovery, Tailscale Serve only (never Funnel), deny-by-default phone allowlist, and explicit approval prompts before mutations.

## Features

### Drive & Stream Live Sessions
- Start, send, queue, interrupt, resume, and configure sessions across all 5 agents.
- Live stdout parsing (`drivers.rs`) streams text deltas, thinking blocks, tool calls, tool results, approval requests, and turn completions straight into the UI without auto-approving anything.
- Embedded PTY terminals (`pty.rs`) for interactive shell work alongside agent sessions.

### Coordinate Multiple Agents
- **Branch** (`branch`) — fork a conversation to try an alternate approach without touching the original.
- **Handoff** (`handoff`) — move a Claude session across accounts (`move`) or generate a structured summary brief (`brief`), automatically stripping `## Full record` when crossing trust groups.
- **Cross-check & Send Back** (`crosscheck` / `sendBack`) — spawn a read-only second-opinion reviewer and feed its critique back to the original agent.
- **Ensemble & Synthesize** (`ensemble` / `synthesize`) — run multiple agents on the same prompt (optionally isolated in separate **`git worktree`** checkouts), then synthesize the best answer.
- **Triggers & Scheduling** (`trigger` / `fireTrigger`) — schedule time-based or session-idle follow-ups, automatically swept and fired by the background scheduler every 30s.

### Monitor, Search & Stay in Control
- **Instant Full-Text Search** — SQLite **FTS5** index across your conversation history (`baton-core-rs search "<query>"`).
- **Live Background Indexing** — periodically runs `baton-index` (`scan-pi`, `scan-claude`) and reads OpenCode's SQLite DB read-only so new sessions appear automatically.
- **Quotas, Insights & System Monitors** — tracks usage limits, reserve thresholds, and Linux health (`/proc/meminfo`, PSI memory pressure, `statvfs` disk space, `/sys/class/power_supply`).
- **Waybar / i3bar Widget** — `baton-core-rs bar --json` prints live JSON status for tiling window manager bars.

### Remote Machines & Phone Control
- **SSH & Slurm Clusters** — inspect jobs (`machineJob`), stream stripped logs (`machineLog`), cancel jobs (`machineCancel`), watch jobs (`machineWatch`, pruned after 14d), browse/preview/fetch remote files (`machineFiles`, `machinePreview`, `machineFetch`), launch remote screens (`machineScreen`: Moonlight / VNC / tunneled RDP), and open login terminals (`machineLogin`).
- **Android App (`android/`)** — native **Kotlin + Jetpack Compose + Material 3** client with Keystore-encrypted pairing credentials, `BiometricPrompt` approval gate, inline notification `Allow`/`Deny` actions, and Tailscale discovery.

## Architecture Design

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        SHELL["baton (390 KB)<br/>Rust + GTK3 / WebKitGTK<br/>Preact UI"]
        BAR["Waybar / i3bar<br/>baton-core-rs bar --json"]
        PHONE["Android App (Kotlin)<br/>or Phone PWA"]
    end

    subgraph Core["baton-core-rs (3.9 MB · ~6.4 MB RSS)"]
        API["axum HTTP / WS Server<br/>82 / 82 RPCs + core.json (0600)"]
        HUB["Hub & Drivers<br/>Live event router + approvals"]
        RELAY["Relay & Scheduler<br/>Branch · Handoff · Ensemble · Triggers"]
        IDX["Background Indexer<br/>60s sync loop"]
        DB[("SQLite + FTS5<br/>baton.db (WAL)")]
        GATE["Phone Gateway<br/>Tailscale Serve + Pairing + Allowlist"]
        MCP["Loopback MCP Door<br/>Bearer pass + SSE streaming"]
    end

    subgraph Helpers["Native Rust Helpers"]
        H_SYS["baton-sys (363 KB)<br/>/proc · PSI · statvfs · power"]
        H_SEC["baton-secrets (1.7 MB)<br/>zbus Secret Service"]
        H_IDX["baton-index (401 KB)<br/>Pi & Claude JSONL scanner"]
    end

    subgraph Agents["Official Agent CLIs"]
        CL["Claude Code (stream-json)"]
        CX["Codex (app-server)"]
        AC["ACP (agy / OpenCode)"]
        PI["Pi (--mode rpc)"]
    end

    SHELL <-->|"loopback WS + token"| API
    BAR -->|"CLI"| DB
    PHONE <-->|"HTTPS / WSS (Tailscale Serve)"| GATE
    GATE --> API
    API --> HUB & RELAY & DB & MCP
    IDX --> H_IDX & DB
    API --> H_SYS & H_SEC
    HUB <-->|"stdio JSON-lines"| CL & CX & AC & PI
```

### Component Breakdown

| Component | Path | Size | Role |
| --- | --- | --- | --- |
| **Core Backend** | `crates/baton-core-rs/` | `3.9 MB` | `axum` + `tokio` + `rusqlite` (FTS5) server, 82 RPCs, driver supervisor, background indexer, trigger/watch schedulers, optional MCP door & phone gateway |
| **Desktop Shell** | `shell-linux/` | `390 KB` | Native GTK3 + WebKitGTK 4.1 window (X11/i3 & Wayland/Sway) with automatic NVIDIA renderer fix |
| **History Indexer** | `crates/baton-index/` | `401 KB` | Streaming JSONL scanner for Pi (`parentId` active branch) and Claude Code with symlink/size guards |
| **Secret Store** | `crates/baton-secrets/` | `1.7 MB` | `zbus` freedesktop Secret Service client with `zeroize` and read-back verification |
| **System Helper** | `crates/baton-sys/` | `363 KB` | Zero-fork `/proc`, PSI, `statvfs`, and power-supply reader |
| **Web UI** | `ui/` | — | Shared Preact frontend served to WebKitGTK and mobile browsers |
| **Android Client** | `android/` | — | Kotlin + Jetpack Compose + Material 3 remote control app |

### Key Design Choices
- **Local-first & single binary:** All state lives in `~/.local/share/baton/baton.db` (SQLite WAL mode, `0600`). Discovery writes an atomic `0600` `core.json` containing the port, PID, and random token, removed cleanly on exit.
- **Process isolation:** Every agent subprocess runs with `env_clear()` plus a sanitized `agent_env()` allowlist — never inheriting API keys, `LD_*`, or `BASH_FUNC_*`.
- **Safe remote execution:** SSH/Slurm commands run over `/bin/sh -s` stdin with strict host-key checking, shared `ControlMaster` sockets, job-ID/host validation, closed-path guards, and atomic `0600` downloads to `~/Downloads`.
- **No silent fallbacks:** Unknown/disallowed phone RPCs fail closed via the deny-by-default allowlist in `remote.rs`; pending agent permission requests are always surfaced for explicit human approval.

## Quick Start (Linux)

### Prerequisites
- Rust toolchain (`cargo` / `rustc`)
- `bun` (to build the Preact UI assets)
- GTK3 + WebKitGTK 4.1 development headers (for `shell-linux/`)

### Build & Install

```sh
# 1. Build UI assets
bun install --frozen-lockfile
bun run build:ui

# 2. Build Rust backend + helpers
cargo build --workspace --release --manifest-path crates/Cargo.toml

# 3. Build Rust + WebKitGTK desktop shell
cargo build --release --manifest-path shell-linux/Cargo.toml

# 4. Install binaries, UI assets, desktop entry & systemd --user unit
bash scripts/install-linux.sh

# 5. Start the background service
systemctl --user daemon-reload && systemctl --user enable --now baton.service
```

Launch the desktop app with `baton` (or from your launcher). For **i3/NVIDIA**, **Sway/Wayland**, **SSH/Slurm**, and **Android** setup, see [docs/LINUX.md](docs/LINUX.md).

### CLI Utilities

```sh
baton-core-rs bar --json          # Waybar / i3bar status JSON
baton-core-rs summary             # Indexed session counts by account
baton-core-rs search "query"      # FTS5 search across history
```

## Security Guardrails

Follows [AGENTS.md](AGENTS.md) and [docs/SECURITY.md](docs/SECURITY.md):
- Official agent interfaces only; provider config files stay read-only and credentials are never read or logged.
- `trusted_helper` executes native helpers only from non-writable, non-symlink paths owned by the current UID.
- Tailscale Serve only (never Funnel), `HttpOnly` pairing cookies, and audited phone RPCs (`devices::record`).
- `machineFetch` refuses to overwrite existing files and stages downloads via `.part` before atomic rename.

## Testing

```sh
# Rust backend + helpers (270 tests)
cargo test --workspace --manifest-path crates/Cargo.toml

# Desktop shell (2 tests)
cargo test --manifest-path shell-linux/Cargo.toml

# Legacy TS typecheck & checks
bun x tsc -p .
TZ=Europe/Moscow bash scripts/test.sh linux machines review2 unit connections-unit remote-unit
```

## License

MIT — see [LICENSE](LICENSE). Original project © 2026 Ben Cohen.
