#!/usr/bin/env bash
# VOOL Goblin (1.1.0) — macOS Non-Notarized Installer & Architecture Guard
# Copies VOOL.app (if located next to this helper or on a mounted DMG) into /Applications/VOOL.app,
# verifies CPU architecture match on Apple Silicon so Intel x64 builds are never installed on M-series Macs,
# clears the macOS Gatekeeper quarantine extended attribute (`xattr -cr`), and opens VOOL.app.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TARGET_APP="/Applications/VOOL.app"
CANDIDATE_APP="$TARGET_APP"

echo "=== VOOL Desktop (1.1.0) macOS Setup Helper ==="

if [ -d "$SCRIPT_DIR/VOOL.app" ] && [ "$SCRIPT_DIR/VOOL.app" != "$TARGET_APP" ]; then
  CANDIDATE_APP="$SCRIPT_DIR/VOOL.app"
elif [ ! -d "$TARGET_APP" ]; then
  echo "Error: /Applications/VOOL.app was not found."
  echo "Open VOOL_1.1.0_AppleSilicon_arm64.dmg (M1-M4 Macs) or VOOL_1.1.0_Intel_x64.dmg (Intel Macs), drag VOOL.app into /Applications, then re-run this helper."
  exit 1
fi

HOST_ARCH="$(/usr/bin/uname -m)"
APP_BIN="$CANDIDATE_APP/Contents/MacOS/vool-goblin-desktop"
if [ -f "$APP_BIN" ] && [ -x /usr/bin/lipo ]; then
  APP_ARCHS="$(/usr/bin/lipo -archs "$APP_BIN" 2>/dev/null || true)"
  if [ "$HOST_ARCH" = "arm64" ] && [[ " $APP_ARCHS " == *" x86_64 "* ]] && [[ " $APP_ARCHS " != *" arm64 "* ]]; then
    echo "Architecture mismatch: This Mac uses Apple Silicon (arm64), but this VOOL.app is the Intel (x86_64) build."
    echo "Please install VOOL_1.1.0_AppleSilicon_arm64.dmg instead for full native M-series speed and future macOS compatibility."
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

VOOL_RUNTIME_CLI="$TARGET_APP/Contents/Resources/resources/runtime/bin/vool.mjs"
VOOL_POSIX_LAUNCHER="$TARGET_APP/Contents/Resources/resources/runtime/bin/vool"
VOOL_BUNDLED_NODE="$TARGET_APP/Contents/MacOS/vool-goblin-node"
if [ -f "$VOOL_RUNTIME_CLI" ]; then
  if [ -f "$VOOL_POSIX_LAUNCHER" ]; then
    mkdir -p "$HOME/.local/bin" 2>/dev/null || true
    ln -sfn "$VOOL_POSIX_LAUNCHER" "$HOME/.local/bin/vool" 2>/dev/null || true
    if [ -d "/opt/homebrew/bin" ] && [ -w "/opt/homebrew/bin" ]; then
      ln -sfn "$VOOL_POSIX_LAUNCHER" "/opt/homebrew/bin/vool" 2>/dev/null || true
      echo "Installed 'vool' CLI command -> /opt/homebrew/bin/vool (and ~/.local/bin/vool)"
    else
      echo "Installed 'vool' CLI command -> ~/.local/bin/vool"
    fi
  elif command -v node >/dev/null 2>&1 && node -e "const p=process.versions.node.split('.').map(Number);process.exit(p[0]>22||(p[0]===22&&p[1]>=13)?0:1)" >/dev/null 2>&1; then
    echo "Optional CLI tip: mkdir -p ~/.local/bin && ln -sfn \"$VOOL_RUNTIME_CLI\" ~/.local/bin/vool"
  elif [ -x "$VOOL_BUNDLED_NODE" ]; then
    echo "Optional CLI tip (using bundled Node >= 22.13): \"$VOOL_BUNDLED_NODE\" \"$VOOL_RUNTIME_CLI\" --help"
  fi
fi

echo "Done! Launching VOOL.app..."
/usr/bin/open "$TARGET_APP"
