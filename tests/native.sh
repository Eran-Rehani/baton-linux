#!/bin/bash
# Starts the packaged app itself with a synthetic home and asks its own window what it shows.
cd "$(dirname "$0")/.." || exit 1
. scripts/env.sh
D=$(mktemp -d "${TMPDIR:-/tmp}/baton-native-XXXXXX")
"$BUN" run tests/home.ts "$D" >/dev/null
OUT=$(HOME="$D" BATON_DATA="$D/Library/Application Support/Baton" BATON_SELFTEST="${1:-1}" dist/Baton.app/Contents/MacOS/Baton 2>&1)
CORE=$(/usr/bin/python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get("pid",""))' "$D/Library/Application Support/Baton/core.json" 2>/dev/null)
[ -n "$CORE" ] && kill "$CORE" 2>/dev/null
echo "$OUT"
echo "$OUT" | grep -q 'folders: macOS asks' && echo "$OUT" | grep -q '"rows":[1-9]' && echo "$OUT" | grep -q '"w":[1-9][0-9][0-9]' && { echo "native: pass"; exit 0; }
echo "native: FAIL"
exit 1
