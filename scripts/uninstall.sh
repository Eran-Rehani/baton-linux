#!/bin/bash
# Removes the app. Baton's own index and settings are kept unless --data is given. No conversation is ever touched.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
"$BUN" run scripts/busy.ts --close || { echo "Baton is busy. Quit it, then run this again."; exit 1; }
pkill -f "^$HOME/Applications/Baton.app/Contents/MacOS/" || true
sleep 2
rm -rf "$HOME/Applications/Baton.app"
echo "Removed the app."
if [ "${1:-}" = "--data" ]; then
  rm -rf "$HOME/Library/Application Support/Baton"
  echo "Removed Baton's index, pins, notes, schedules and paired phones."
fi
