#!/usr/bin/env bash
# VOOL 1.0 GOBLIN (1.0.0) — macOS Non-Notarized Preview Installer & Architecture Guard
# Copies VOOL.app (if located next to this helper or on a mounted DMG) into /Applications/VOOL.app,
# verifies CPU architecture match on Apple Silicon so Intel x64 builds are never installed on M-series Macs,
# clears the macOS Gatekeeper quarantine extended attribute (`xattr -cr`), and opens VOOL.app.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TARGET_APP="/Applications/VOOL.app"
CANDIDATE_APP="$TARGET_APP"

echo "=== VOOL Desktop (1.0.0) macOS Setup Helper ==="

if [ -d "$SCRIPT_DIR/VOOL.app" ] && [ "$SCRIPT_DIR/VOOL.app" != "$TARGET_APP" ]; then
  CANDIDATE_APP="$SCRIPT_DIR/VOOL.app"
elif [ ! -d "$TARGET_APP" ]; then
  echo "Error: /Applications/VOOL.app was not found."
  echo "Open VOOL_1.0.0_AppleSilicon_arm64.dmg (M1-M4 Macs) or VOOL_1.0.0_Intel_x64.dmg (Intel Macs), drag VOOL.app into /Applications, then re-run this helper."
  exit 1
fi

HOST_ARCH="$(/usr/bin/uname -m)"
APP_BIN="$CANDIDATE_APP/Contents/MacOS/vool-goblin-desktop"
if [ -f "$APP_BIN" ] && [ -x /usr/bin/lipo ]; then
  APP_ARCHS="$(/usr/bin/lipo -archs "$APP_BIN" 2>/dev/null || true)"
  if [ "$HOST_ARCH" = "arm64" ] && [[ " $APP_ARCHS " == *" x86_64 "* ]] && [[ " $APP_ARCHS " != *" arm64 "* ]]; then
    echo "Architecture mismatch: This Mac uses Apple Silicon (arm64), but this VOOL.app is the Intel (x86_64) build."
    echo "Please install VOOL_1.0.0_AppleSilicon_arm64.dmg instead for full native M-series speed and future macOS compatibility."
    exit 1
  fi
fi

if [ "$CANDIDATE_APP" != "$TARGET_APP" ]; then
  echo "Copying native VOOL.app to /Applications/VOOL.app..."
  rm -rf "$TARGET_APP"
  cp -R "$CANDIDATE_APP" "$TARGET_APP"
fi

echo "Clearing macOS quarantine attribute on $TARGET_APP..."
/usr/bin/xattr -cr "$TARGET_APP"

echo "Done! Launching VOOL.app..."
/usr/bin/open "$TARGET_APP"
