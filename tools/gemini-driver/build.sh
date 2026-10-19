#!/bin/sh
# Builds ArgonGeminiDriver.app (ad-hoc signed, no Dock icon) into $1 (default ~/AgentBridge/bin).
# C instead of Swift: the Command Line Tools SDK on this machine lacks CarbonCore headers,
# so Cocoa/Foundation modules cannot be built. Rebuilding changes the signature, so macOS
# may ask for the Accessibility grant again.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dest=${1:-$HOME/AgentBridge/bin}
app="$dest/ArgonGeminiDriver.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>io.ahpxna.argon-gemini-driver</string>
  <key>CFBundleName</key><string>ArgonGeminiDriver</string>
  <key>CFBundleExecutable</key><string>ArgonGeminiDriver</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
PLIST
clang -O2 -fno-modules -Wall -o "$app/Contents/MacOS/ArgonGeminiDriver" "$here/driver.c" \
  -framework ApplicationServices -framework CoreFoundation -framework CoreGraphics
codesign --force --sign - --identifier io.ahpxna.argon-gemini-driver "$app"
echo "$app"
