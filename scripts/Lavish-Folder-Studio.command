#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load nvm / homebrew node if double-clicked from Finder
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

TARGET_DIR="${1:-}"
if [ -z "$TARGET_DIR" ]; then
  TARGET_DIR="$(osascript -e 'POSIX path of (choose folder with prompt "Choose a folder to open in Lavish Folder Studio")' 2>/dev/null || true)"
fi

if [ -z "$TARGET_DIR" ]; then
  exit 0
fi

cd "$REPO_DIR"
if [ -f "$REPO_DIR/dist/cli.mjs" ]; then
  exec node "$REPO_DIR/dist/cli.mjs" folder "$TARGET_DIR"
else
  exec node "$REPO_DIR/bin/lavish-axi.js" folder "$TARGET_DIR"
fi
