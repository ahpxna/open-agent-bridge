#!/bin/sh
# Builds the Gemini app driver (ad-hoc signed, no Dock icon) into $1 (default ~/AgentBridge/bin).
# $2 names the app (default ArgonGeminiDriver, the relay's); oab gem-app uses GeminiAppDriver, so
# rebuilding one never costs the other its Accessibility grant.
# C instead of Swift: the Command Line Tools SDK on this machine lacks CarbonCore headers,
# so Cocoa/Foundation modules cannot be built. Rebuilding changes the signature, so macOS
# may ask for the Accessibility grant again.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dest=${1:-$HOME/AgentBridge/bin}
name=${2:-ArgonGeminiDriver}
case "$name" in
  ArgonGeminiDriver) id=io.ahpxna.argon-gemini-driver ;;
  GeminiAppDriver) id=io.ahpxna.gemini-app-driver ;;
  *) echo "unknown driver name: $name" >&2; exit 64 ;;
esac
app="$dest/$name.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$id</string>
  <key>CFBundleName</key><string>$name</string>
  <key>CFBundleExecutable</key><string>$name</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
PLIST
clang -DDRIVER_NAME="\"$name\"" -O2 -fno-modules -Wall -o "$app/Contents/MacOS/$name" "$here/driver.c" \
  -framework ApplicationServices -framework CoreFoundation -framework CoreGraphics
codesign --force --sign - --identifier $id "$app"
echo "$app"
