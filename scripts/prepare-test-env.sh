#!/usr/bin/env bash
# Prepare a machine for the integration tests (SUPERVISOR_IT=1), which run Maven OFFLINE inside the worker jail and
# start a pinned Agent Server with uvx. This warms the two caches once (network: Maven Central and PyPI). No model call.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
MVN="${MVN:-$(command -v mvn)}"; JAVA17="${JAVA17_HOME:-$(/usr/libexec/java_home -v 17)}"
export JAVA_HOME="$JAVA17"
for d in "$REPO/fixtures/spring-boot-version" "$REPO/examples/challenge-clamp/repo"; do
  echo "maven: resolving dependencies and test plugins for $d"
  (cd "$d" && "$MVN" -q -B dependency:go-offline)
  (cd "$d" && "$MVN" -q -B test >/dev/null 2>&1 || true)   # also caches the surefire/junit providers
done
V="$(node -e 'console.log(require(process.argv[1]).agentServer.version)' "$REPO/pins.json")"
PY="$(node -e 'console.log(require(process.argv[1]).agentServer.uvxPython)' "$REPO/pins.json")"
echo "uv: resolving openhands-agent-server==$V"
uvx --python "$PY" --from "openhands-agent-server==$V" --with "openhands-sdk==$V" --with "openhands-tools==$V" --with "openhands-workspace==$V" --with "posthog>=6,<7" agent-server --help >/dev/null
echo "ready: SUPERVISOR_IT=1 npm test"
