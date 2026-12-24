# Baton Linux

Linux (`x86_64`) port and Rust/Android expansion of [MuzzyBear54/baton](https://github.com/MuzzyBear54/baton) — watches, drives, and coordinates **Claude Code, Codex, Antigravity (`agy`), OpenCode, and Pi** across your Linux desktop/laptop and phone.

> Forked/ported from upstream **Baton** by Ben Cohen (MIT License, see [LICENSE](LICENSE)).

## What's New in `baton-linux`

- **Full Linux (`x86_64`) Core Port** (`core/platform.ts`, `core/systems.ts`, `core/tailnet.ts`, `core/away.ts`, `core/pty.ts`, `core/machines/`):
  - XDG data paths (`~/.local/share/baton`), `systemd-inhibit` sleep lock, `xdg-open` / `FileManager1` D-Bus reveal, terminal auto-detection (`$TERMINAL`, `kitty`, `alacritty`, `wezterm`, `foot`, `ghostty`, `gnome-terminal`, `konsole`, `xterm`).
  - Idle/lock detection via `loginctl` + `xprintidle` (X11/i3) and Wayland/Sway-safe handling (`swayidle`).
  - Linux `df -Pk`, `/proc/meminfo`, `/proc/pressure/memory` (PSI), and `/sys/class/power_supply` monitors.
  - Hardened RDP tunnel (`ExitOnForwardFailure=yes`, `xfreerdp3`/`xfreerdp`), Moonlight, and VNC support.
- **Pi (`--mode rpc`) Driver & Indexer** (`core/pi.ts`):
  - Live RPC driver with request-ID correlation, bounded stderr drain, image forwarding, `streamingBehavior: "steer"`, and read-only/plan safety refusal until sandboxed.
  - Read-only JSONL history indexer (`~/.pi/agent/sessions/**/*.jsonl`) with `origin: "import"` trust isolation and deleted-session reconciliation.
- **Lightweight Rust Desktop Shell** (`shell-linux/`, **`385 KB`** binary):
  - Native **Rust + GTK3 + WebKitGTK 4.1** wrapper (X11/i3 & Wayland/Sway).
  - Automatic NVIDIA blank-window fix (`WEBKIT_DISABLE_DMABUF_RENDERER=1` / `WEBKIT_DISABLE_COMPOSITING_MODE=1` when `/proc/driver/nvidia/version` exists).
- **Native Rust Workspace** (`crates/`):
  - **`baton-sys` (`358 KB`)** — direct `/proc`, `statvfs`, PSI, and power-supply helper (zero `ps`/`df` spawns, bounded 64 KB `cmdline` reads).
  - **`baton-secrets` (`1.7 MB`)** — native `zbus` Secret Service client with `zeroize`, multipart ID support, all-collection search, unlock-before-delete, and exact read-back verification.
  - **`baton-index` (`394 KB`)** — streaming JSONL indexer for **Pi** (`scan-pi` with `parentId` active-branch tree reconstruction) and **Claude Code** (`scan-claude`), with `follow_root_links(false)`, `fstat` regular-file checks, and 8 MB line caps.
  - **`baton-core-rs` (`2.0 MB`, Phase 3 in progress)** — `axum` + `tokio` + bundled `rusqlite` (FTS5) loopback HTTP/WebSocket server serving `hello`, `status`, `boot`, `search`, and `systems` RPC alongside the live `baton-core`.
- **Android Remote Control App** (`android/`):
  - Native **Kotlin + Jetpack Compose + Material 3 (Dynamic Color)** client speaking Baton's Tailscale Serve gateway (`core/gateway.ts`).
  - Hardware-backed Android Keystore (`EncryptedSharedPreferences`), `BiometricPrompt` approval gate, inline notification `Allow`/`Deny` actions (`goAsync()` + correlated WebSocket ack), session reply composer, and exponential reconnect backoff.
  - Plus Android phone discovery in `core/tailnet.ts` and updated PWA UI.
- **GitHub Actions CI** (`.github/workflows/ci.yml`): Rust tests/release builds, `shell-linux`, `tsc`, `build-linux.sh`, and Linux tests under both `UTC` and `Europe/Moscow`.

## Build & Install (Linux)

```sh
# 1. Install JS dependencies & build standalone Linux core + UI
bun install --frozen-lockfile
bash scripts/build-linux.sh

# 2. Build Rust helpers + Phase 3 core server
cargo build --workspace --release --manifest-path crates/Cargo.toml

# 3. Build Rust + WebKitGTK desktop shell
cargo build --release --manifest-path shell-linux/Cargo.toml

# 4. Install to ~/.local/bin, desktop entry, and systemd --user unit
bash scripts/install-linux.sh
systemctl --user daemon-reload && systemctl --user enable --now baton.service
```

Launch the desktop window with `baton` (or from your launcher via `~/.local/share/applications/baton.desktop`).

See [docs/LINUX.md](docs/LINUX.md) for **i3/NVIDIA**, **Sway/Wayland**, **multi-machine SSH**, **Android**, and **Overleaf** setup guides.

## Security & Guardrails

Preserves upstream [AGENTS.md](AGENTS.md) and [docs/SECURITY.md](docs/SECURITY.md) hard rules:
- Official agent interfaces only (`stream-json`, `app-server`, ACP, `pi --mode rpc`).
- Provider files stay read-only; agent credentials are never read or logged.
- `agentEnv()` strips API keys (including `AZURE_OPENAI_*`, `GROQ_*`, `HF_TOKEN`, etc.), `LD_*`, and `BASH_FUNC_*`.
- `trustedHelper()` executes Baton's Rust helpers only from verified non-writable, non-symlink paths owned by the current UID.
- Production `baton-core` compiles with `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`.
- Tailscale Serve only (never Funnel), deny-by-default phone allowlist, and explicit approval cards before mutations.

## Testing

```sh
cargo test --workspace --manifest-path crates/Cargo.toml
bun x tsc -p .
TZ=Europe/Moscow bash scripts/test.sh linux machines review2 unit connections-unit remote-unit
```

## License

MIT — see [LICENSE](LICENSE). Original project © 2026 Ben Cohen.
