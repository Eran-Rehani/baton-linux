#!/bin/bash
# Installs dist/linux to ~/.local and writes a systemd --user unit (does not enable/start it automatically).
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=dist/linux
[ -x "$SRC/bin/baton-core" ] || { echo "Run scripts/build-linux.sh first."; exit 1; }
mkdir -p "$HOME/.local/bin" "$HOME/.local/share/baton" "$HOME/.local/share/applications" "$HOME/.config/systemd/user"
install -m 755 "$SRC/bin/baton-core" "$HOME/.local/bin/baton-core"
rm -rf "$HOME/.local/share/baton/ui"
cp -R "$SRC/share/baton/ui" "$HOME/.local/share/baton/ui"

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
if [ ! -e "$HOME/.local/bin/$CORE_BIN" ]; then
  CORE_BIN=baton-core
fi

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

echo "Installed baton-core to ~/.local/bin/baton-core"
echo "Configured systemd backend: $CORE_BIN"
echo "Installed UI assets to ~/.local/share/baton/ui"
echo "Wrote systemd user unit: ~/.config/systemd/user/baton.service"
echo "To enable & start: systemctl --user daemon-reload && systemctl --user enable --now baton.service"
