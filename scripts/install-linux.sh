#!/bin/bash
# Installs the Rust Baton backend + desktop shell + helpers to ~/.local and writes a systemd --user unit.
set -euo pipefail
cd "$(dirname "$0")/.."
UI_SRC=""
if [ -d "dist/linux/share/baton/ui" ]; then
  UI_SRC="dist/linux/share/baton/ui"
elif [ -d "dist/ui" ]; then
  UI_SRC="dist/ui"
fi
[ -n "$UI_SRC" ] || { echo "UI assets not found (run scripts/build-linux.sh or bun run build:ui first)."; exit 1; }
[ -x "crates/target/release/baton-core-rs" ] || [ -x "$HOME/.local/bin/baton-core-rs" ] || {
  echo "baton-core-rs not found (run: cargo build --release --manifest-path crates/Cargo.toml)."
  exit 1
}
mkdir -p "$HOME/.local/bin" "$HOME/.local/share/baton" "$HOME/.local/share/applications" "$HOME/.config/systemd/user"
rm -rf "$HOME/.local/share/baton/ui"
cp -R "$UI_SRC" "$HOME/.local/share/baton/ui"

for helper in baton-sys baton-secrets baton-index baton-core-rs; do
  if [ -x "crates/target/release/$helper" ]; then
    install -m 755 "crates/target/release/$helper" "$HOME/.local/bin/$helper"
    echo "Installed Rust helper to ~/.local/bin/$helper"
  fi
done

if [ -x "shell-linux/target/release/baton-shell" ]; then
  install -m 755 "shell-linux/target/release/baton-shell" "$HOME/.local/bin/baton"
  cat > "$HOME/.local/share/applications/baton.desktop" <<DESKTOP
[Desktop Entry]
Name=Baton
Comment=Watch, drive and coordinate AI coding agents
Exec=$HOME/.local/bin/baton
Icon=$HOME/.local/share/baton/ui/icon-180.png
Terminal=false
Type=Application
Categories=Development;Utility;
StartupWMClass=baton-shell
DESKTOP
  echo "Installed Rust desktop shell to ~/.local/bin/baton"
  echo "Wrote desktop entry: ~/.local/share/applications/baton.desktop"
fi

CORE_BIN=baton-core-rs

cat > "$HOME/.config/systemd/user/baton.service" <<UNIT
[Unit]
Description=Baton AI coding agent coordinator
After=network-online.target

[Service]
Type=simple
ExecStart=%h/.local/bin/$CORE_BIN
Environment=BATON_KEEP=1
Environment=BATON_PORT=47800
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT

echo "Configured systemd backend: $CORE_BIN (Rust)"
echo "Installed UI assets to ~/.local/share/baton/ui"
echo "Wrote systemd user unit: ~/.config/systemd/user/baton.service"
echo "To enable & start: systemctl --user daemon-reload && systemctl --user enable --now baton.service"
