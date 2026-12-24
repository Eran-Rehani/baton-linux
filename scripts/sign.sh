#!/bin/bash
# Signs an app with a key that this Mac has made for Baton: sign.sh <Baton.app>
# macOS remembers what the owner allows (folders, controlling other apps) for the signature of an app. Without a key of its own every build
# would be a new app to macOS, and it would ask for everything again after each update.
# The key stays on this Mac, in a keychain of its own next to Baton's data. The login keychain and the list of keychains are not touched:
# the tools get an empty home folder for the moment they need one. If the key is lost, a new one is made, and macOS asks once more.
set -euo pipefail
APP=$1
DIR="${BATON_SIGNING:-$HOME/Library/Application Support/Baton/signing}"
KC="$DIR/baton.keychain-db"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/Library/Preferences"
# Commands with a password go in through the input, where no other program can read them.
sec() { HOME="$T" /usr/bin/security -i >/dev/null 2>"$T/err" && ! grep -q . "$T/err"; }
make_key() {
  mkdir -p "$DIR" && chmod 700 "$DIR"
  rm -f "$KC"
  (umask 077; /usr/bin/openssl rand -hex 24 >"$DIR/password")
  cat >"$T/c.cnf" <<C
[req]
distinguished_name = n
x509_extensions = v
prompt = no
[n]
CN = Baton (made on this Mac)
[v]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
C
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -keyout "$T/k.pem" -out "$DIR/certificate.pem" -config "$T/c.cnf" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$T/k.pem" -in "$DIR/certificate.pem" -out "$T/i.p12" -passout "file:$DIR/password" -name Baton
  local P
  P=$(cat "$DIR/password")
  printf 'create-keychain -p "%s" "%s"\nset-keychain-settings "%s"\nimport "%s" -k "%s" -P "%s" -T /usr/bin/codesign\nset-key-partition-list -S apple-tool:,apple:,codesign: -s -k "%s" "%s"\n' \
    "$P" "$KC" "$KC" "$T/i.p12" "$KC" "$P" "$P" "$KC" | HOME="$T" /usr/bin/security -i >/dev/null 2>&1 || true
}
with_key() {
  [ -f "$KC" ] && [ -f "$DIR/password" ] && [ -f "$DIR/certificate.pem" ] || return 1
  printf 'unlock-keychain -p "%s" "%s"\nlist-keychains -d user -s "%s"\n' "$(cat "$DIR/password")" "$KC" "$KC" | sec || return 1
  local H
  H=$(/usr/bin/openssl x509 -in "$DIR/certificate.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')
  sign() { HOME="$T" /usr/bin/codesign --force --keychain "$KC" --sign "$H" "$@" 2>"$T/err"; }
  sign --identifier io.github.muzzybear54.baton.core "$APP/Contents/MacOS/baton-core" && sign --identifier io.github.muzzybear54.baton "$APP"
}
if with_key || { make_key && with_key; }; then
  echo "Signed with this Mac's key: permissions given to Baton stay."
else
  cat "$T/err" >&2 2>/dev/null || true
  echo "No key could be made. Signed without one: macOS will ask for its permissions again." >&2
  codesign --force --sign - "$APP/Contents/MacOS/baton-core" 2>/dev/null
  codesign --force --sign - "$APP" 2>/dev/null
fi
codesign --verify --deep "$APP"
