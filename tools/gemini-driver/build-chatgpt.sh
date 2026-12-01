#!/bin/sh
# Builds ArgonChatGPTDriver.app into $1 (default ~/AgentBridge/bin): the same driver as
# ArgonGeminiDriver, fixed at build time to the ChatGPT desktop app. It is a separate app
# with its own bundle id, so it needs its own Accessibility grant (System Settings >
# Privacy & Security > Accessibility) and building it never touches the Gemini grant.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dest=${1:-$HOME/AgentBridge/bin}
app="$dest/ArgonChatGPTDriver.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>io.ahpxna.argon-chatgpt-driver</string>
  <key>CFBundleName</key><string>ArgonChatGPTDriver</string>
  <key>CFBundleExecutable</key><string>ArgonChatGPTDriver</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
PLIST
clang -O2 -fno-modules -Wall -o "$app/Contents/MacOS/ArgonChatGPTDriver" "$here/driver.c" \
  -DTARGET_APP='"/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"' -DTARGET_NAME='"chatgpt"' \
  -DDRIVER_NAME='"ArgonChatGPTDriver"' \
  -framework ApplicationServices -framework CoreFoundation -framework CoreGraphics
codesign --force --sign - --identifier io.ahpxna.argon-chatgpt-driver \
  --requirements '=designated => identifier "io.ahpxna.argon-chatgpt-driver"' "$app"
echo "$app"
