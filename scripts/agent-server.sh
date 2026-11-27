#!/usr/bin/env bash
# Run the OpenHands Agent Server (the pinned release in pins.json, via uvx) in the foreground, on loopback, with its own
# state directory and session key. The Supervisor's workers run as conversations on it. Starting it makes no model call.
# Usage: scripts/agent-server.sh <state-dir> [port]     (default port 18630)
# Normally run by launchd as the Agent V background service (agent-v start); runs in the foreground when called directly.
set -euo pipefail
STATE="${1:?usage: agent-server.sh <state-dir> [port]}"
PORT="${2:-18630}"
PINS="$(cd "$(dirname "$0")/.." && pwd)/pins.json"
VERSION="$(node -e 'console.log(require(process.argv[1]).agentServer.version)' "$PINS")"
PY_REQ="$(node -e 'console.log(require(process.argv[1]).agentServer.uvxPython)' "$PINS")"
mkdir -p "$STATE/conversations" "$STATE/bash_events"
KEY_FILE="$STATE/session_api_key"; SECRET_FILE="$STATE/secret_key"
[ -f "$KEY_FILE" ] || (umask 077 && openssl rand -hex 24 > "$KEY_FILE")
[ -f "$SECRET_FILE" ] || (umask 077 && openssl rand -hex 32 > "$SECRET_FILE")
export PYTHONUTF8=1 OH_PERSISTENCE_DIR="$STATE" OH_CONVERSATIONS_PATH="$STATE/conversations" OH_BASH_EVENTS_DIR="$STATE/bash_events"
export OH_SECRET_KEY="$(cat "$SECRET_FILE")" OH_SESSION_API_KEYS_0="$(cat "$KEY_FILE")" OH_ENABLE_BROWSER=false AGENT_SERVER_URL="http://127.0.0.1:$PORT"
echo "agent-server $VERSION on 127.0.0.1:$PORT (state $STATE; key $KEY_FILE)"
exec uvx --python "$PY_REQ" --from "openhands-agent-server==$VERSION" --with "openhands-sdk==$VERSION" --with "openhands-tools==$VERSION" --with "openhands-workspace==$VERSION" --with "posthog>=6,<7" agent-server --host 127.0.0.1 --port "$PORT"
