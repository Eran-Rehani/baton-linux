#!/bin/bash
# Archives the build that is installed as a release: releases/Baton-<version>.zip, its checksum in releases/SHA256SUMS, and the tag v<version>.
# release.sh --check              says whether everything is ready, and changes nothing
# release.sh "<what is in it>"    does it; the text becomes the tag's message. Nothing is pushed or published.
# Ready means: everything is committed, dist/Baton.app is that version and built after the last change to what goes into it, and the
# installed Baton is this very build, so that what is archived is what was seen working.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
[ $# -eq 1 ] && [ -n "$1" ] || { echo 'Usage: scripts/release.sh --check | scripts/release.sh "<what is in it>"'; exit 2; }
V=$("$BUN" -e 'console.log(require("./package.json").version)')
APP=dist/Baton.app INST="$HOME/Applications/Baton.app" ZIP="releases/Baton-$V.zip"
no() { echo "Not ready: $1"; exit 1; }
[ -z "$(git status --porcelain)" ] || no "there are changes that are not committed."
[ -x "$APP/Contents/MacOS/baton-core" ] || no "$APP is not built. Run scripts/build.sh."
[ "$("$APP/Contents/MacOS/baton-core" --version)" = "$V" ] || no "$APP is not version $V. Run scripts/build.sh."
codesign --verify --deep "$APP" 2>/dev/null || no "$APP is not complete. Run scripts/build.sh."
NEWER=$(git ls-files core ui shell package.json bun.lock scripts/build.sh scripts/build-ui.sh scripts/sign.sh | while read -r f; do
  if [ "$f" -nt "$APP/Contents/Info.plist" ]; then echo "$f"; fi
done | head -3 | tr '\n' ' ')
[ -z "$NEWER" ] || no "changed after the build: $NEWER. Run scripts/build.sh and scripts/test.sh."
diff -rq "$APP" "$INST" >/dev/null 2>&1 || no "the installed Baton is not this build. Run scripts/install.sh --when-free, and look at it first."
if git rev-parse -q --verify "refs/tags/v$V" >/dev/null; then no "the tag v$V exists already. A new release needs a new version in package.json."; fi
[ ! -e "$ZIP" ] || no "$ZIP exists already."
if [ "$1" = "--check" ]; then echo "Ready: Baton $V is built from what is committed, and it is the one that is installed."; exit 0; fi
mkdir -p releases
ditto -c -k --keepParent "$APP" "$ZIP"
shasum -a 256 "$ZIP" >>releases/SHA256SUMS
git tag -a "v$V" -m "Baton $V: $1. Archived as $ZIP"
echo "Released Baton $V: $ZIP, its checksum, and the tag v$V. Nothing was pushed."
