#!/usr/bin/env bash
# Agent V installer (macOS). Safe to run again: it repeats only what is missing or changed.
#
#   ./install.sh                 interactive: asks for the essentials, with defaults
#   ./install.sh --yes           accept every default (configure the worker credential later)
#   ./install.sh --home DIR      keep Agent V's data somewhere other than ~/.agent-v
#   other flags are passed to `agent-v setup` (see `agent-v help`)
#
# It never uses sudo and never installs system-wide software. It installs:
#   - Agent V's npm dependencies, from the committed lockfile (npm ci)
#   - T3 Code (pinned) and its runtime into the Agent V data directory
#   - the pinned worker adapter (integrity-checked, sealed) into the Agent V data directory
#   - the pinned OpenHands Agent Server into uv's cache
#   - a link to the `agent-v` command in ~/.local/bin (unless --no-link)
#   - launchd user agents for the background services (started by `agent-v start`, not by this script)
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
if [ "${1:-}" = "--native" ]; then
  shift
  exec "$REPO/bin/agent-v" native "$@"
fi
PIN() { sed -n "s/^  \"$1\": \"\(.*\)\",\{0,1\}$/\1/p" "$REPO/pins.json" | head -n 1; }
NODE_PIN="$(PIN node)"
say() { printf '%s\n' "$*"; }
fail() { printf '\nagent-v install: %s\n' "$*" >&2; exit 1; }

HOME_ARG=""; LINK=1; PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --home) HOME_ARG="${2:?--home needs a directory}"; shift 2 ;;
    --home=*) HOME_ARG="${1#--home=}"; shift ;;
    --no-link) LINK=0; shift ;;
    *) PASS+=("$1"); shift ;;
  esac
done

say "Agent V installer"
OS="${AGENT_V_INSTALL_UNAME:-$(uname -s)}"; ARCH="$(uname -m)"
[ "$OS" = "Darwin" ] || fail "Agent V's managed runtime supports macOS only (found $OS). Its worker isolation uses the macOS
  sandbox (Seatbelt); on other systems it refuses to run workers rather than run them unconfined.
  Use ./install.sh --native --help for the native Linux/macOS companion."
say "  ok    macOS $(sw_vers -productVersion 2>/dev/null || echo ?) on $ARCH$([ "$ARCH" = arm64 ] || echo ' (validated on Apple Silicon only)')"
# macOS privacy protection (TCC) stops launchd background services from reading Desktop, Documents, Downloads and
# iCloud Drive, so the background services could not load Agent V from there.
case "$(cd "$REPO" && pwd -P)/" in
  "$HOME/Desktop/"*|"$HOME/Documents/"*|"$HOME/Downloads/"*|"$HOME/Library/Mobile Documents/"*)
    fail "Agent V is in a folder macOS protects from background services ($REPO).
  Move the checkout first, e.g.:  mv \"$REPO\" ~/agent-v && cd ~/agent-v && ./install.sh" ;;
esac

missing=()
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ "$("$NODE_BIN" --version)" != "v$NODE_PIN" ]; then
  missing+=("Node.js $NODE_PIN exactly (found: ${NODE_BIN:+$("$NODE_BIN" --version)}${NODE_BIN:-none}). With nvm: nvm install $NODE_PIN && nvm use $NODE_PIN")
else say "  ok    node v$NODE_PIN"; fi
NPM_V="$(npm --version 2>/dev/null || echo 0)"
if [ "$(printf '%s\n11.10.0\n' "$NPM_V" | sort -V | head -n 1)" != "11.10.0" ]; then missing+=("npm 11.10 or newer (found $NPM_V): npm install -g npm@11"); else say "  ok    npm $NPM_V"; fi
if command -v uvx >/dev/null; then say "  ok    uv $(uv --version 2>/dev/null | cut -d' ' -f2) (runs the pinned Agent Server)"; else missing+=("uv (https://docs.astral.sh/uv/): it runs the pinned OpenHands Agent Server"); fi
if command -v git >/dev/null; then say "  ok    git"; else missing+=("git (xcode-select --install)"); fi
command -v openssl >/dev/null || missing+=("openssl")
if [ ${#missing[@]} -gt 0 ]; then
  say ""; say "Install these first (Agent V does not install system software for you):"
  for m in "${missing[@]}"; do say "  - $m"; done
  exit 1
fi
command -v claude >/dev/null && say "  ok    Claude Code CLI (live work uses your own installation and account)" \
  || say "  note  Claude Code CLI not found: needed for live work, not for installation, tests or the zero-quota demo"
/usr/libexec/java_home -v 17 >/dev/null 2>&1 && say "  ok    JDK 17" || say "  note  JDK 17 not found: needed for Java projects"
command -v mvn >/dev/null && say "  ok    Maven" || say "  note  Maven not found: needed for Java projects"

say ""; say "Installing Agent V's dependencies (npm ci, from the committed lockfile, no install scripts)"
(cd "$REPO" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error)

if [ "$LINK" = 1 ]; then
  BIN_DIR="${AGENT_V_BIN_DIR:-$HOME/.local/bin}"
  mkdir -p "$BIN_DIR"
  ln -sfn "$REPO/bin/agent-v" "$BIN_DIR/agent-v"
  case ":$PATH:" in *":$BIN_DIR:"*) say "  linked agent-v into $BIN_DIR" ;;
    *) say "  linked agent-v into $BIN_DIR — add it to your PATH:  echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.zshrc" ;; esac
fi

if [ -n "$HOME_ARG" ]; then AGENT_V_HOME="$("$NODE_BIN" -e 'console.log(require("node:path").resolve(process.argv[1].replace(/^~(?=\/|$)/, require("node:os").homedir())))' "$HOME_ARG")"; export AGENT_V_HOME; fi
exec "$NODE_BIN" --no-warnings "$REPO/src/runtime/main.ts" setup ${HOME_ARG:+--home "$AGENT_V_HOME"} ${PASS[@]+"${PASS[@]}"}
