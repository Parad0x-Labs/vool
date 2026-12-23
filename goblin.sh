#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js >= 22.13.0 with built-in node:sqlite is required (tested baseline: v22.23.1), but 'node' was not found on PATH." >&2
  exit 1
fi

SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  case "$SOURCE" in
    */*) LINK_DIR="$(cd -P "${SOURCE%/*}" >/dev/null 2>&1 && pwd)" ;;
    *) LINK_DIR="$(pwd -P)" ;;
  esac
  SOURCE="$(readlink "$SOURCE")"
  case "$SOURCE" in
    /*) ;;
    *) SOURCE="$LINK_DIR/$SOURCE" ;;
  esac
done
case "$SOURCE" in
  */*) ROOT_DIR="$(cd -P "${SOURCE%/*}" >/dev/null 2>&1 && pwd)" ;;
  *) ROOT_DIR="$(pwd -P)" ;;
esac

if ! node -e 'var p=process.versions.node.split(".").map(Number);process.exit(p[0]>22||(p[0]===22&&p[1]>=13)?0:1)' >/dev/null 2>&1; then
  DETECTED_VER="$(node -v 2>/dev/null || echo unknown)"
  echo "[ERROR] Node.js >= 22.13.0 with built-in node:sqlite is required (tested baseline: v22.23.1; detected ${DETECTED_VER}). Node 22.0-22.12 lack unflagged node:sqlite." >&2
  exit 1
fi

case "${1:-status}" in
  test)
    node "$ROOT_DIR/src/launcher_ctl.mjs" prereq
    cd "$ROOT_DIR" && npm test
    ;;
  help|-h|--help)
    echo "Usage: $0 {start|stop|restart|status|foreground|verify|smoke|prereq|paths|test|export [output_path]} [--port <N>] [--portable | --use-os-appdata] [--open-browser]"
    exit 0
    ;;
  *)
    exec node "$ROOT_DIR/src/launcher_ctl.mjs" "$@"
    ;;
esac
