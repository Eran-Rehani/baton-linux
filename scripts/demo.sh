#!/bin/bash
# Starts Baton with a synthetic world (agents, machines, a paired phone) and prints two addresses for a browser. Ctrl-C ends it.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
[ -f dist/ui/app.js ] || scripts/build-ui.sh >/dev/null
exec "$BUN" run tests/demo.ts "$@"
