#!/usr/bin/env bash
set -euo pipefail

export PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin"
export GOBLIN_LAB_CONTINUITY="${GOBLIN_LAB_CONTINUITY:-1}"
export GOBLIN_LAB_SELF_AWARENESS="${GOBLIN_LAB_SELF_AWARENESS:-1}"
export GOBLIN_LAB_EVIDENCE_LEDGER="${GOBLIN_LAB_EVIDENCE_LEDGER:-1}"
export GOBLIN_LAB_APPEARANCE_TOOL="${GOBLIN_LAB_APPEARANCE_TOOL:-1}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$DIR"
exec "$DIR/goblin.sh" start --open-browser "$@"
