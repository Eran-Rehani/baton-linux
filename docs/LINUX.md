# Baton on Linux

This fork adds full Linux (`x86_64`) support, a **Pi (`--mode rpc`)** driver + JSONL indexer, **Android** phone discovery, a **385 KB Rust + WebKitGTK** desktop shell, native Rust helpers (`baton-sys`, `baton-secrets`, `baton-index`), and a Phase 3 Rust core server (`baton-core-rs`).

## Build & Install

```sh
# 1. Build standalone Bun core + UI
bash scripts/build-linux.sh

# 2. Build Rust helpers + Phase 3 core server
cargo build --workspace --release --manifest-path crates/Cargo.toml

# 3. Build Rust + WebKitGTK desktop shell
cargo build --release --manifest-path shell-linux/Cargo.toml

# 4. Install binaries, .desktop launcher, and systemd --user unit
bash scripts/install-linux.sh
systemctl --user daemon-reload && systemctl --user enable --now baton.service
```

## Desktop Environments

### Arch / EndeavourOS — i3 (X11)
- Launch with `baton` or bind in `~/.config/i3/config`:
  ```
  bindsym $mod+b exec ~/.local/bin/baton
  ```
- **NVIDIA GPUs (e.g., Kepler/GTX 770):** `baton` automatically sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` and `WEBKIT_DISABLE_COMPOSITING_MODE=1` when `/proc/driver/nvidia/version` exists. Override them via environment variables if your driver/NVK setup supports hardware compositing.
- **Idle detection:** uses `loginctl` + `xprintidle` (falls back to "away" if unknown so phone alerts are never suppressed).

### Arch — Sway (Wayland)
- Recommended packages: `wl-clipboard`, `swayidle`, `foot` (or `kitty`).
- Bind in `~/.config/sway/config`:
  ```
  bindsym $mod+b exec ~/.local/bin/baton
  ```
- On pure Wayland, `xprintidle` is intentionally skipped so Xwayland cannot report stale idle times; lock/idle come from `loginctl` (`LockedHint` / `IdleHint` driven by `swayidle`).

## Multi-Machine SSH
Add your hosts to `~/.ssh/config`:
```sshconfig
Host desktop
  HostName desktop.tailnet.ts.net
  User youruser

Host laptop
  HostName laptop.tailnet.ts.net
  User youruser
```
Baton's **Machines** view will monitor CPU, RAM, disk, battery, GPU (`nvidia-smi`), and `tmux` sessions over SSH without installing any agent on remote hosts.

## Android Phone Access
- **PWA (zero build):** Enable **Settings › Phone** in Baton while Tailscale is connected (uses `tailscale serve` HTTPS, never Funnel). Open the QR link in Android Chrome and choose **Add to Home Screen**.
- **Native Kotlin app:** Open `android/` in Android Studio (`ANDROID_HOME=~/Android/Sdk`), build, and pair with the 8-digit code. Uses hardware-backed Android Keystore, BiometricPrompt approval gate, inline notification `Allow`/`Deny` actions (`ApprovalReceiver` with `goAsync()` + WS ack), and exponential reconnect backoff.

## Overleaf Path
Baton's Overleaf Git bridge defaults to `~/Overleaf`. If your project lives elsewhere (e.g., `~/Overleaf_XRD`), symlink it:
```sh
ln -s ~/Overleaf_XRD ~/Overleaf
```
