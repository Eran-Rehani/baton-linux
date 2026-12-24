#!/bin/bash
# All tests, each file in its own process, several at a time. No model, no network, no real account. Usage: test.sh [name …]
cd "$(dirname "$0")/.." || exit 1
. scripts/env.sh
export BUN T
T=$(mktemp -d)
rc=0
"$BUN" x tsc -p . >"$T/types" 2>&1 || { rc=1; cat "$T/types"; }
if [ $# -gt 0 ]; then FILES=("${@/%/.test.ts}"); else FILES=(tests/*.test.ts); fi
FILES=("${FILES[@]##*/}")
one() {
  "$BUN" test --timeout 20000 "tests/$1" >"$T/$1" 2>&1
  echo $? >"$T/$1.rc"
}
export -f one
printf '%s\n' "${FILES[@]}" | xargs -P "${JOBS:-6}" -I{} bash -c 'one {}'
for b in "${FILES[@]}"; do
  if [ "$(cat "$T/$b.rc")" != 0 ]; then
    rc=1
    grep -vE '^\s+at |^$|^\s*[0-9]+ \|' "$T/$b" | cut -c1-260 | tail -30
  fi
  echo "$b: $(grep -E '^ *[0-9]+ (pass|fail)' "$T/$b" | tr -s ' ' | tr '\n' ' ')"
done
rm -rf "$T"
exit $rc
