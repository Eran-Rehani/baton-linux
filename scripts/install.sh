#!/bin/bash
# Installs dist/Baton.app to ~/Applications and opens it. Changes no agent's configuration. Refuses while agents work in the running app.
# install.sh [--when-free] [--no-open] [other/Baton.app]: with a path it installs that one, for example an earlier version unpacked from
# releases/. --when-free waits until no agent works, no agent waits for a timer and no terminal is open, and installs then.
set -euo pipefail
OPEN=1 SRC= WAIT=
for a in "$@"; do
  case "$a" in
    --no-open) OPEN= ;;
    --when-free) WAIT=1 ;;
    *.app) SRC=$(cd "$a" && pwd) ;;
    *) echo "Usage: scripts/install.sh [--when-free] [--no-open] [other/Baton.app]"; exit 2 ;;
  esac
done
cd "$(dirname "$0")/.."
. scripts/env.sh
[ -n "$SRC" ] || SRC=dist/Baton.app
[ -d "$SRC" ] || scripts/build.sh
DST="$HOME/Applications/Baton.app"
running() { pgrep -f "^$DST/Contents/MacOS/" || true; }
# The signature is the last step of a build. Without this check, an app that is being built right now would replace the one that works.
whole() {
  codesign --verify --deep "$SRC" 2>/dev/null || { echo "$SRC is not complete. Is it being built? Run scripts/build.sh, then this again."; exit 1; }
}
whole
if [ -n "$(running)" ]; then
  if [ -n "$WAIT" ]; then
    "$BUN" run scripts/busy.ts --wait
    whole
  elif ! WHAT=$("$BUN" run scripts/busy.ts); then
    echo "Baton is busy: $WHAT. Try again when that is done, or let it wait for that: scripts/install.sh --when-free"
    exit 1
  fi
  # Nothing would be lost: scheduled messages and paired phones are in the database, and the new version opens right away.
  P=$(running)
  kill $P 2>/dev/null || true
  for _ in $(seq 60); do
    [ -n "$(running)" ] || break
    sleep 0.25
  done
  [ -z "$(running)" ] || { echo "Baton did not end. Quit it, then run this again."; exit 1; }
fi
mkdir -p "$HOME/Applications"
TMP="$HOME/Applications/.Baton.new.app"
rm -rf "$TMP"
ditto "$SRC" "$TMP"
if [ -d "$DST" ]; then
  rm -rf dist/previous.app
  mv "$DST" dist/previous.app
fi
mv "$TMP" "$DST"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DST" || true
echo "Installed $DST"
[ -z "$OPEN" ] || open "$DST"
