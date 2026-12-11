#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${LAVISH_REPO_URL:-https://github.com/omarjmh/lavish-axi.git}"
INSTALL_DIR="${LAVISH_INSTALL_DIR:-$HOME/lavish-axi}"
BIN_DIR="${LAVISH_BIN_DIR:-$HOME/.local/bin}"

# Pick up common macOS/Linux Node paths
export PATH="$BIN_DIR:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required. On macOS, run: xcode-select --install" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Error: Node.js (>=20) and npm are required. On macOS, run: brew install node" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Error: Found Node $(node -v), but Lavish requires Node 20+ (22+ recommended)." >&2
  echo "Upgrade with: brew install node   (or: nvm install 22 && nvm use 22)" >&2
  exit 1
fi

echo "==> Installing lavish-axi into $INSTALL_DIR (Node $(node -v), npm $(npm -v))"
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" pull --ff-only origin main
else
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "==> Installing runtime dependencies (fast, zero-build)"
(
  cd "$INSTALL_DIR"
  npm install --omit=dev --ignore-scripts --no-audit --no-fund --legacy-peer-deps
)

chmod +x "$INSTALL_DIR/bin/lavish-axi.js" "$INSTALL_DIR/scripts/Lavish-Folder-Studio.command"

mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/bin/lavish-axi.js" "$BIN_DIR/lavish-axi"

# Ensure ~/.local/bin is in shell PATH for future terminals
PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
for rc in "$HOME/.zshrc" "$HOME/.bashrc"; do
  if [ -f "$rc" ] || [ "$rc" = "$HOME/.zshrc" ]; then
    if ! grep -Fq '.local/bin' "$rc" 2>/dev/null; then
      printf '\n# Added by lavish-axi installer\n%s\n' "$PATH_LINE" >> "$rc"
    fi
  fi
done

# Install Lavish skill for Claude Code, Antigravity (AGY), and shared ~/.agents
for skill_dir in \
  "$HOME/.agents/skills/lavish" \
  "$HOME/.claude/skills/lavish" \
  "$HOME/.gemini/config/skills/lavish"; do
  mkdir -p "$skill_dir"
  if [ ! -L "$skill_dir" ]; then
    cp "$INSTALL_DIR/skills/lavish/SKILL.md" "$skill_dir/SKILL.md"
  fi
done

VERSION="$("$BIN_DIR/lavish-axi" --version)"
echo ""
echo "Installed lavish-axi $VERSION cleanly!"
echo "  Binary: $BIN_DIR/lavish-axi"
echo "  Skills: ~/.claude/skills/lavish, ~/.gemini/config/skills/lavish"
echo ""
echo "Open a new terminal (or run: export PATH=\"\$HOME/.local/bin:\$PATH\") and run:"
echo "  lavish-axi folder ."
