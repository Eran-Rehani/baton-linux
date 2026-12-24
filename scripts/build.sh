#!/bin/bash
# Builds dist/Baton.app: native shell + compiled core + interface. The app needs no Bun, Node or network at run time.
set -euo pipefail; cd "$(dirname "$0")/.."; . scripts/env.sh; V=$("$BUN" -e 'console.log(require("./package.json").version)'); [ -d node_modules ] || "$BUN" install --frozen-lockfile
APP=dist/Baton.app; rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
scripts/build-ui.sh >/dev/null & UI=$!
"$BUN" build --compile --minify --sourcemap=none --target=bun-darwin-arm64 core/main.ts --outfile "$APP/Contents/MacOS/baton-core" >/dev/null & CORE=$!
swiftc -O -swift-version 5 -target arm64-apple-macos14.0 shell/main.swift -o "$APP/Contents/MacOS/Baton" -framework AppKit -framework WebKit -framework UserNotifications -framework Carbon -framework ServiceManagement 2>&1 | { grep -E "error" || true; } & SH=$!
if [ ! -f dist/Baton.icns ] || [ shell/icon.swift -nt dist/Baton.icns ]; then swiftc -O shell/icon.swift -o dist/icon && dist/icon dist/Baton.iconset && iconutil -c icns dist/Baton.iconset -o dist/Baton.icns; fi
wait $UI; wait $CORE; wait $SH; cp -R dist/ui "$APP/Contents/Resources/ui"; cp dist/Baton.icns "$APP/Contents/Resources/"
cat > "$APP/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>io.github.muzzybear54.baton</string><key>CFBundleName</key><string>Baton</string><key>CFBundleDisplayName</key><string>Baton</string><key>CFBundleExecutable</key><string>Baton</string><key>CFBundleIconFile</key><string>Baton</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>$V</string><key>CFBundleVersion</key><string>$V</string>
<key>LSMinimumSystemVersion</key><string>14.0</string><key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string><key>NSHighResolutionCapable</key><true/><key>NSSupportsAutomaticTermination</key><false/><key>NSSupportsSuddenTermination</key><false/>
<key>NSAppleEventsUsageDescription</key><string>Baton brings the Terminal tab of a session to the front when you ask for it. Agents that run in Baton can control other apps too.</string>
<key>NSDesktopFolderUsageDescription</key><string>An agent that runs in Baton wants to use files on your desktop.</string><key>NSDocumentsFolderUsageDescription</key><string>An agent that runs in Baton wants to use files in Documents.</string><key>NSDownloadsFolderUsageDescription</key><string>An agent that runs in Baton wants to use files in Downloads.</string>
<key>NSRemovableVolumesUsageDescription</key><string>An agent that runs in Baton wants to use files on this disk.</string><key>NSNetworkVolumesUsageDescription</key><string>An agent that runs in Baton wants to use files on this network drive.</string><key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>Baton</string><key>CFBundleURLSchemes</key><array><string>baton</string></array></dict></array>
<key>CFBundleDocumentTypes</key><array><dict><key>CFBundleTypeName</key><string>Folder</string><key>CFBundleTypeRole</key><string>Viewer</string><key>LSHandlerRank</key><string>None</string><key>LSItemContentTypes</key><array><string>public.folder</string></array></dict></array>
</dict></plist>
P
scripts/sign.sh "$APP"; echo "Built $APP $("$APP/Contents/MacOS/baton-core" --version), $(du -sh "$APP" | cut -f1)"
