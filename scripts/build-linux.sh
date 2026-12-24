#!/bin/bash
# Builds dist/linux: compiled core binary (no Bun/Node needed at runtime) + bundled UI.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
[ -d node_modules ] || "$BUN" install --frozen-lockfile
OUT=dist/linux
rm -rf "$OUT"
mkdir -p "$OUT/bin" "$OUT/share/baton"
scripts/build-ui.sh >/dev/null
"$BUN" build --compile --minify --sourcemap=none --target=bun-linux-x64 \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  core/main.ts --outfile "$OUT/bin/baton-core" >/dev/null
cp -R dist/ui "$OUT/share/baton/ui"
echo "Built $OUT ($("$OUT/bin/baton-core" --version)), $(du -sh "$OUT" | cut -f1)"
