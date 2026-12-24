#!/bin/bash
# Runs the core from source with its own data folder and prints a browser link.
set -euo pipefail; cd "$(dirname "$0")/.."; . scripts/env.sh; scripts/build-ui.sh >/dev/null; export BATON_DATA="${BATON_DATA:-$PWD/dist/dev-data}" BATON_KEEP=1 BATON_VERBOSE=1 BATON_PORT="${BATON_PORT:-47800}" BATON_TOKEN="${BATON_TOKEN:-$(LC_ALL=C tr -dc a-z </dev/urandom | head -c 32)}"; echo "http://127.0.0.1:$BATON_PORT/?t=$BATON_TOKEN"; exec "$BUN" run core/main.ts
