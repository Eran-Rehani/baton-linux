#!/bin/bash
# Renders docs/images from the synthetic world of scripts/demo.sh. No real session or machine is ever shown.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
OUT=$(mktemp "${TMPDIR:-/tmp}/baton-shots-XXXXXX")
"$BUN" run tests/demo.ts 90 >"$OUT" 2>/dev/null &
DEMO=$!
trap 'kill $DEMO 2>/dev/null || true' EXIT
for _ in $(seq 1 100); do grep -q '^phone' "$OUT" && break; sleep 0.2; done
MAC=$(sed -n 's/^mac //p' "$OUT")
PHONE=$(sed -n 's/^phone //p' "$OUT")
LIB='const W=(ms)=>new Promise((r)=>setTimeout(r,ms)); const $$=(q)=>[...document.querySelectorAll(q)]; const open=async(t)=>{$$(".row-s .hit-a").find((b)=>b.title.startsWith(t)).click(); await W(900);};'
shot() { # name address size theme script
  dist/Baton.app/Contents/MacOS/Baton --snapshot "$2" "docs/images/$1.png" "$3" "$4" "$LIB $5" 0.8 >/dev/null
}
mkdir -p docs/images
P=()
shot now "$MAC" 1280x820 light "await W(3200);" & P+=($!)
shot mail "$MAC" 1280x820 light "await open('Ask the group');" & P+=($!)
shot session "$MAC" 1280x820 dark "await open('Stability');" & P+=($!)
shot machines "$MAC" 1280x820 light "baton.command('systems'); await W(2500);" & P+=($!)
shot capacity "$MAC" 1280x820 light "baton.command('capacity'); await W(500);" & P+=($!)
shot phone "$PHONE" 390x844 dark "for (let i=0;i<60&&!\$\$('.tabs').length;i++) await W(100); await W(400);" & P+=($!)
wait "${P[@]}"
for f in now session mail machines capacity; do sips -Z 1600 "docs/images/$f.png" >/dev/null; done
sips -Z 1100 docs/images/phone.png >/dev/null
ls -la docs/images | awk 'NR>3{print $5,$9}'
