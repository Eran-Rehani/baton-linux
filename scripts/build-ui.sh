#!/bin/bash
# Bundles the interface into dist/ui (no network, no CDN).
set -euo pipefail; cd "$(dirname "$0")/.."; . scripts/env.sh; rm -rf dist/ui; mkdir -p dist/ui/fonts
"$BUN" build ui/main.tsx --outdir dist/ui --entry-naming app.js --minify --target browser --define 'process.env.NODE_ENV="production"' >/dev/null
cp node_modules/katex/dist/fonts/*.woff2 dist/ui/fonts/
# KaTeX lists woff2, woff and ttf; only woff2 is shipped.
{ sed -E 's/,url\(fonts\/[^)]*\.(woff|ttf)\) format\("(woff|truetype)"\)//g; s#url\(fonts/#url(/fonts/#g' node_modules/katex/dist/katex.min.css; cat node_modules/@xterm/xterm/css/xterm.css ui/styles.css; } > dist/ui/app.css
cp ui/index.html dist/ui/index.html
# The phone: script and style carry their version, so that its stored copy is always the right one.
V=$("$BUN" -e 'const fs=require("fs"),c=require("crypto");console.log(c.createHash("sha1").update(fs.readFileSync("dist/ui/app.js")).update(fs.readFileSync("dist/ui/app.css")).digest("hex").slice(0,12))')
sed "s/BUILD/$V/g" ui/phone.html > dist/ui/phone.html
cp ui/sw.js ui/manifest.webmanifest dist/ui/
if [ "$(uname -s)" = "Darwin" ]; then
  [ -f dist/icon ] && [ dist/icon -nt shell/icon.swift ] || swiftc -O shell/icon.swift -o dist/icon
  dist/icon --phone dist/ui
else
  # Minimal valid 1x1 PNG placeholders when Swift icon generator is unavailable on Linux.
  "$BUN" -e 'const fs=require("fs"),p=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==","base64");for(const n of ["icon-180.png","icon-512.png"])if(!fs.existsSync("dist/ui/"+n))fs.writeFileSync("dist/ui/"+n,p)'
fi
du -sh dist/ui | cut -f1
