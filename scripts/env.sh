# Finds the Bun toolchain (only needed to build; the finished app has no runtime dependency).
BUN="$(command -v bun || true)"; for b in "$HOME/.bun/bin/bun" "$HOME/.local/bin/bun" /opt/homebrew/bin/bun; do [ -n "$BUN" ] || { [ -x "$b" ] && BUN="$b"; }; done
[ -n "$BUN" ] || { echo "Bun is required to build Baton (https://bun.sh)"; exit 1; }
