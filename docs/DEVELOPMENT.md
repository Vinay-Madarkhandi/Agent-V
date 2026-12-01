# Development

## Setup

```bash
npm ci --ignore-scripts
npm run typecheck
npm test                       # unit tests (no Agent Server, no model)
```

**Integration tests** (`SUPERVISOR_IT=1`) use real infrastructure:
- an isolated Agent Server on a random port (pinned in `pins.json`);
- the real Seatbelt jail;
- real Maven verification;
- a scripted fake ACP worker and a scripted Reasoner.

They consume **no model quota**. Prepare the caches once, then run:

```bash
scripts/prepare-test-env.sh    # warms the Maven offline cache and the uv cache for the pinned Agent Server
SUPERVISOR_IT=1 npm test       # ~12–14 minutes; keep the machine awake (caffeinate -ims), lid open or on power
```

**Toolchain overrides:**
- `JAVA17_HOME`: by default from `/usr/libexec/java_home -v 17`.
- `MVN`: by default `mvn` on `PATH`.
- `SUPERVISOR_MVN`: the Maven used by experiment commands.

## Layout

| Path | Contents |
|---|---|
| `src/` | The implementation (see [ARCHITECTURE.md](ARCHITECTURE.md) §3); `src/native/` contains the cross-platform native folder memory companion ([NATIVE.md](NATIVE.md)) |
| `test/` | Unit tests including `test/native-memory.test.ts` and `test/native.test.ts`. `test/it/`: integration tests, plus their harness, fixtures and drivers. `test/fake-acp-agent.ts`: the scripted worker and learner. |
| `fixtures/` | A small Spring Boot project used by the integration tests |
| `examples/` | Sanitized config, held-out config, a project spec, a challenge, the zero-quota demo |
| `integrations/` | Optional T3 Code settings and the Agent Canvas dashboard patch |
| `bin/agent-v`, `install.sh` | The command (a shim: runtime commands go to `src/runtime/`, all others to `src/cli.ts`) and the installer |
| `src/runtime/` | Background-service management on macOS: launchd definitions, T3 settings, ports, health, autostart, setup |
| `scripts/` | `agent-server.sh` (run by the Agent Server service), `prepare-test-env.sh`, `source-digest.ts` |
| `website/` | The static website (Vite + TypeScript) |
| `adapters/` | The worker adapter lockfile (the adapter itself is installed at runtime) |

## Conventions

- **State changes are journal events.** Reducers (`state.ts`, `project/state.ts`, …) are pure. External effects follow write-ahead records and have an inspected recovery path. Add a crash-point test for any new effect.
- **Models propose; code decides.** Never let model output decide an approval, an acceptance, evidence, a budget or a rule.
- **Fail closed.** When the system cannot establish what happened, it stops with an explanation. It never guesses, and never repeats work blindly.
- **Engineer decisions are bound to exact content,** and are re-checked under the task lock.
- **Tests:**
  - deterministic;
  - no network except the integration harness's loopback Agent Server;
  - no model;
  - temporary homes only. Never touch a real `~/.openhands` home.
- **Held-out material.** Never name evaluation material in `src/` (a test enforces it). Configure held-out roots per machine ([SECURITY.md](SECURITY.md)).

## Dependencies

- **Pinning:** exact versions; `package-lock.json` is committed; install with `npm ci`.
- **Release age:** a third-party version must have been published **at least 7 days** before it is added or updated, including transitive changes. Use `npm install --min-release-age=7` (npm ≥ 11.10) and verify publish times from registry metadata.
- **Runtime pins:** in `pins.json` (Node, Agent Server and its Python request).
- **The worker adapter:** pinned by `adapters/claude-agent-acp/package-lock.json`, and installed per home with `adapter install` (integrity-checked, sealed).

## Useful commands

```bash
npm run digest                             # source digest of src/ (used to identify validated versions)
agent-v selftest                   # sandbox boundary self-test
agent-v ledger                     # results across tasks
node examples/zero-quota-demo/demo.ts …    # end-to-end demo without a model
```

## Testing the runtime (launchd) without touching your own installation

`test/runtime.test.ts` replaces `launchctl` with a stub. Real launchd behaviour is validated with an isolated installation:
- its own data directory, config directory, link directory and LaunchAgents directory;
- its own instance name and ports;
- the zero-quota demo engine.

```bash
I=/tmp/agent-v-isolated
export XDG_CONFIG_HOME=$I/xdg AGENT_V_BIN_DIR=$I/bin AGENT_V_LAUNCH_AGENTS_DIR=$I/LaunchAgents
./install.sh --home $I/home --yes --instance isolated --t3 --engine demo --t3-port 3794 --agent-server-port 18690
AGENT_V_HOME=$I/home bin/agent-v start      # real launchd user agents: local.agent-v.isolated.*
AGENT_V_HOME=$I/home bin/agent-v uninstall  # removes services and autostart; keeps the data
```

**Test hooks** (environment variables, for tests only):
- `AGENT_V_LAUNCHCTL`: the launchctl binary;
- `AGENT_V_LAUNCH_AGENTS_DIR`: where autostart writes;
- `AGENT_V_BIN_DIR`: the command link;
- `AGENT_V_INSTALL_UNAME`: the OS name the installer sees;
- `AGENT_V_OPEN`: the URL opener;
- `AGENT_V_READY_TIMEOUT_MS`: the readiness timeout.

## Regression baseline

The original private V1 passed **412/412** tests with `SUPERVISOR_IT=1` (39 files). This repository runs the same suite. A few tests were adapted because they depended on the original machine; none was removed or weakened:

| Test | Adaptation | Why |
|---|---|---|
| `test/held-out.test.ts` | Uses a synthetic held-out base and configuration file instead of fixed private paths. Adds fail-closed cases: missing base, malformed configuration, relative root, and a new entry held out by default. The judge-content check uses a synthetic manifest plus any configured roots. | Held-out locations are now machine configuration |
| `test/learning.test.ts`, `test/experiment.test.ts` | The "no learning over held-out material" case configures a temporary held-out root instead of relying on a private directory. Source guards match generic evaluation-material names instead of private directory names. | Held-out locations are machine configuration; private names are not published |
| `test/lifecycle.test.ts` | The legacy-task migration test uses a crafted legacy journal instead of a journal copied from a private home | Private task records are not published |
| `test/it/setup.ts`, `test/it/experiment.it.test.ts`, `test/it/project.it.test.ts` | JDK 17 and Maven are discovered from the environment (`JAVA17_HOME`, `MVN`) instead of fixed paths | Portability |

This release adds tests and removes none:
- **`test/runtime.test.ts`:** launchd definitions, T3 settings and log redaction, ports, credential references, home resolution, autostart, non-destructive uninstall.
- **Home resolution:** precedence and refusal of an ambiguous home (`test/core.test.ts`).
- **Held-out configuration:** the current and legacy files are combined (`test/held-out.test.ts`).
- **Jail denials** for the runtime state, including paths created after the worker started (`test/sandbox.test.ts`).
- **Clear refusal** of a repository without commits, in the CLI and in the conversation (`test/commands.test.ts`, `test/acp.test.ts`).

**Results for this release candidate:**
- `SUPERVISOR_IT=1`: **440/440** (41 files), consisting of the original 412 plus 28 new tests (including `test/mcp.test.ts` for the Claude Code integration);
- unit mode: 414 passed and 26 skipped (the skipped tests need `SUPERVISOR_IT=1`).

See [VALIDATION.md](VALIDATION.md).
