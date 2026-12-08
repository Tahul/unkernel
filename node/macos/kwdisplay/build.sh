#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# kwdisplay.app (node/README.md, Apps and simulators): builds kwwt's library
# if it is missing, the release binary, and wraps it in an ad hoc signed
# bundle (LSUIElement, id dev.unkernel.kwdisplay), the identity TCC's Screen
# Recording and Accessibility grants belong to. An ad hoc signature changes
# with each build: a rebuilt app needs its grants again.
#
#   node/macos/kwdisplay/build.sh [OUT_DIR]     (default: .build, kwdisplay.app in it)
set -eu
cd "$(dirname "$0")"
OUT=${1:-.build}
APP=$OUT/kwdisplay.app

[ -d ../kwwt/lib/CKWWT.xcframework ] || ../kwwt/build.sh
swift build -c release
mkdir -p "$OUT"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp .build/release/kwdisplay "$APP/Contents/MacOS/kwdisplay"
cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key><string>dev.unkernel.kwdisplay</string>
	<key>CFBundleName</key><string>kwdisplay</string>
	<key>CFBundleExecutable</key><string>kwdisplay</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>1.0</string>
	<key>CFBundleVersion</key><string>1</string>
	<key>LSMinimumSystemVersion</key><string>15.0</string>
	<key>LSUIElement</key><true/>
	<key>NSPrincipalClass</key><string>NSApplication</string>
	<key>NSScreenCaptureUsageDescription</key><string>kwdisplay streams the windows of apps you open from a browser tab.</string>
	<key>NSAccessibilityUsageDescription</key><string>kwdisplay moves those apps' windows and types and clicks into them for the tab.</string>
	<key>NSAppleEventsUsageDescription</key><string>kwdisplay asks apps it opened for a tab to quit.</string>
</dict>
</plist>
EOF
codesign -s - --force --deep "$APP"
echo "$APP"
