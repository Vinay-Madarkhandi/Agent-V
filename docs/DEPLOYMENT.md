# Deployment

**Agent V runs natively on macOS as background services managed by launchd.** You install it once, start it once, and use it from the browser. The terminal is needed for installation, administration, troubleshooting and the protected engineering decisions, but it **does not need to stay open**.

Docker Compose is optional. It is used only for the static website and documentation.

## What runs where

```mermaid
flowchart LR
  B[Browser] --> T3
  subgraph mac["macOS (native, launchd user agents)"]
    T3["T3 Code<br/>127.0.0.1:3774"] -- "per conversation" --> ACP["agent-v acp<br/>(ACP front-end)"]
    ACP --> ENG["Agent V engine<br/>agent-v run, started only for work"]
    CLI["agent-v CLI<br/>(protected decisions)"] --> ENG
    ENG --> AS["OpenHands Agent Server<br/>127.0.0.1:18630"]
    AS --> W["Workers<br/>Seatbelt jail each"]
    ENG <--> DATA[("~/.agent-v<br/>memory · tasks · config")]
    ENG -- "accepted artifact,<br/>working tree only" --> REPO[(Your repositories)]
  end
  subgraph docker["Docker (optional)"]
    WEB["website (nginx)<br/>127.0.0.1:8080"]
  end
```

| Component | Runs | Started by | Port (default) |
|---|---|---|---|
| OpenHands Agent Server 1.63.1 | native (uv), launchd user agent | `agent-v start` or login (autostart) | 127.0.0.1:18630 |
| T3 Code 0.1.10 (optional, recommended) | native, launchd user agent | `agent-v start` or login (autostart) | 127.0.0.1:3774 |
| Agent V ACP front-end (`agent-v acp`) | native, child of T3 | T3, one per Agent V conversation | stdio only |
| Agent V MCP server (`agent-v mcp`) | native, child of your Claude Code session | `agent-v claude`, one per session | stdio only |
| Agent V engine (`agent-v run`) | native, detached process | a T3 conversation or `agent-v run <task>` | none |
| Workers (Claude Code via the ACP adapter) | native, **Seatbelt jail per worker** | the Agent Server, only while a task needs them | none (egress proxy only) |
| Read-only dashboard API (optional) | native, launchd user agent | `agent-v start` when enabled | 127.0.0.1:18002 |
| Agent Canvas dashboard (optional) | native (your patched checkout) | you ([integrations/agent-canvas](../integrations/agent-canvas/README.md)) | Canvas defaults |
| Website and docs (optional) | Docker (nginx) | `docker compose up -d` | 127.0.0.1:8080 |

**Everything listens on 127.0.0.1 only.** Idle services make **no model calls**:
- the Agent Server hosts worker conversations only while a task runs;
- T3 calls a model only through Agent V, and only when you send a message;
- nothing runs engineering work on its own.

## Supported configurations

| | |
|---|---|
| macOS | Validated on Apple Silicon (arm64), macOS 26. Intel Macs are untested. |
| Node.js | **24.16.0** exactly, with npm ≥ 11.10 (for `--min-release-age`) |
| Python | Provided by uv for the Agent Server (`>=3.12,<3.15`) |
| Java projects | JDK 17 and Maven 3.9, from your environment |
| Claude Code | Your own installation and account, for live work (see *Claude Code and Anthropic terms*) |
| Linux, Windows, containers (managed workers) | **Not supported** (see below). The website runs anywhere. |

## Install

```bash
cd ~ && git clone https://github.com/vinaymadarkhandi/Agent-V.git agent-v && cd agent-v && ./install.sh
```

**Location matters.** macOS privacy protection (TCC) stops launchd background services from reading `~/Desktop`, `~/Documents`, `~/Downloads` and iCloud Drive. The services load Agent V's code from the checkout, so the checkout must be elsewhere, for example `~/agent-v`. The installer refuses a protected location and tells you how to move it. Granting Full Disk Access to `bash` or `node` would also work, but it weakens macOS security system-wide and is not recommended.

**The installer checks before it changes anything:**
- the OS and architecture;
- Node.js, npm, uv, git and openssl (it stops with instructions if one is missing);
- Claude Code, JDK 17 and Maven (it notes them if absent).

**It never uses `sudo` and installs nothing system-wide.** It then:
1. installs Agent V's dependencies from the committed lockfile (`npm ci --ignore-scripts`);
2. links the `agent-v` command into `~/.local/bin` (`--no-link` to skip);
3. runs `agent-v setup`, which asks only for the essentials (`--yes` accepts the defaults):
   - the worker credential **file path** (never its contents; you can configure it later);
   - service ports, with conflicts detected and a free port suggested;
   - whether to use T3 Code, and whether to run the dashboard API;
   - whether to start automatically at login;
4. installs the pinned external components into the data directory, never into this repository:
   - **T3 Code:** npm, exact version, 7-day release age, no install scripts. Its runtime is downloaded from T3's GitHub release and verified against the release's `SHA256SUMS`. It is a large download.
   - **The worker adapter:** pinned lockfile, integrity-checked, sealed read-only.
   - **The OpenHands Agent Server:** resolved by uv into its cache.
5. writes the T3 settings and the launchd service definitions, and runs `agent-v doctor`.

**Running `./install.sh` or `agent-v setup` again is safe.** It keeps your answers, reinstalls only what is missing, and never touches memory or tasks.

**Data location:** `~/.agent-v` by default. Keep the path short: macOS limits UNIX socket paths to 104 bytes, and with a very deep data directory the sandbox self-test fails. Agent V then refuses to run workers, which is fail-closed. Choose another with `./install.sh --home /path` (recorded in `~/.config/agent-v/home`) or `AGENT_V_HOME`. Each installation has its own memory, tasks, projects, configuration and T3 conversations.

## Run

```bash
agent-v start            # start the services, wait until ready, print the URL; then close the terminal if you like
agent-v open             # open T3 Code (the first time in a browser: a one-time pairing link, valid 5 minutes)
agent-v status           # services, ports, autostart, URL
agent-v logs [service] [-f]    # agent-server, t3, api
agent-v doctor           # runtime checks + engine checks (32-probe sandbox self-test, adapter, credential reference)
agent-v restart          # stop, then start (e.g. after changing settings)
agent-v stop             # graceful: SIGTERM, then SIGKILL after 15 s
agent-v autostart enable|disable|status
agent-v uninstall [--remove-runtime]    # services, autostart and the command link; your data is kept
agent-v claude [claude args]            # in a registered project: the real Claude Code CLI with Agent V connected
```

**How the services are managed.**
- **Definitions:** launchd user agents (`local.agent-v.<instance>.<service>`), generated into `~/.agent-v/launchd/`, with logs in `~/.agent-v/logs/` (mode 0600).
- **Restart behaviour:** a service that **crashes** is restarted by launchd (at most every 10 s). One you **stop** stays stopped.
- **Startup safety:**
  - `start` refuses a port that another program holds and names it;
  - it reloads a definition that changed;
  - it is safe to repeat;
  - it cannot start a second copy, because launchd labels are unique.
- **`agent-v open`** mints a fresh T3 pairing token with `t3 pair` and opens it. The token is not printed or written to Agent V's logs. Bookmark `http://127.0.0.1:3774` for later visits.

**Autostart.** `agent-v autostart enable` copies the service definitions into `~/Library/LaunchAgents`, so launchd starts them when you log in. **Only infrastructure starts at login:**
- no task runs;
- no plan is approved;
- no artifact is accepted;
- nothing waiting for you is resumed;
- no experiment or learning runs.

`agent-v autostart disable` removes those copies.

**Sleep, shutdown, logout and restart:**

| Event | What happens |
|---|---|
| Closing the terminal | Nothing. The services belong to launchd, not to the terminal. |
| Closing the browser | Nothing. A running task continues (its engine process is detached). Reopen the thread to follow it again. |
| Sleep | Services and tasks are suspended and continue on wake. A long sleep can push a task past its time budgets: it then waits for you. Agent V does not prevent sleep. Use `caffeinate -ims` for long runs on battery. |
| Logout, shutdown, restart | launchd stops the services gracefully. Task state is journaled, and an interrupted instruction is never resent blindly. With autostart enabled, the services return at the next login. Tasks do **not** resume until you run them. |

## Why managed workers require macOS

1. **Worker isolation is macOS Seatbelt** (`src/sandbox/sandbox.ts`). On any other platform the only provider is "unavailable", and Agent V refuses to start workers.
2. **Task and memory locks** use BSD `O_EXLOCK` on macOS and util-linux `flock` on Linux.
3. **The Agent Server spawns the worker command:** our launcher, wrapped in `sandbox-exec`. In a Linux container that command could not be jailed. A container is not equivalent to the per-worker jail: it has no per-path read denials for credentials and evaluation material, and no per-worker egress allowlist.
4. **T3 Code launches `agent-v acp` as a local process,** so it runs where Agent V runs.

Managed Linux workers would require a sandbox provider that passes the worker boundary self-test. The [native companion](NATIVE.md) already runs on Linux without launching managed workers.

## Claude Code and Anthropic terms

**Agent V does not include, resell or proxy any model access, and it ships no Anthropic software.** Live operation uses:
- **the Reasoner:** your installed, unmodified Claude Code CLI (`claude -p`), signed in with your own account;
- **workers:** Claude Code run through the open-source ACP adapter `@agentclientprotocol/claude-agent-acp` (Apache-2.0). It depends on Anthropic's **proprietary Claude Agent SDK**. You install the adapter with `agent-v setup`; it is not part of this repository.

**What Anthropic's documentation states.** Checked on 2026-11-26. Read the current versions:
- **Sources:**
  - [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance);
  - [Authentication](https://code.claude.com/docs/en/authentication);
  - [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview);
  - [Consumer Terms](https://www.anthropic.com/legal/consumer-terms);
  - [Commercial Terms](https://www.anthropic.com/legal/commercial-terms);
  - [Usage Policy](https://www.anthropic.com/legal/aup).
- **Which terms apply:**
  - the Consumer Terms for Free, Pro, Max and Ultra plans;
  - the Commercial Terms for Team, Enterprise and API use, and for the Agent SDK.
- **Subscription login in SDK products:** unless previously approved, third-party developers may not offer claude.ai login or subscription rate limits for products built on the Agent SDK, including agents. Anthropic directs them to API-key or cloud-provider authentication.
- **What is not restricted:**
  - an end user signing in to the **unmodified** Claude Code binary with their own subscription;
  - customers using their own API keys.

**What this means for you:**
- **Your account, your responsibility.** You need your own Anthropic account, and you must comply with the terms that apply to it. Agent V grants no rights to Anthropic services.
- **The Reasoner** uses your own sign-in to the unmodified CLI.
- **Workers** in this release authenticate with a credential file you create (`claude setup-token`) and reference in setup. Anthropic's documentation points SDK-based products to API keys. **Whether your use of a subscription token for workers is permitted is for you to determine under Anthropic's terms.** API-key authentication for workers is not implemented in this release.
- **Naming.** Agent V is not an Anthropic product, and is not affiliated with or endorsed by Anthropic.

## Website (Docker Compose)

```bash
npm --prefix website ci && npm --prefix website run build   # produces website/dist/
docker compose up -d        # http://127.0.0.1:8080 (loopback only)
docker compose ps           # health: (healthy)
docker compose down
```

**How the container is locked down:**
- the `nginx` image is pinned by digest;
- it runs as a non-root user, on a read-only root filesystem;
- all capabilities are dropped, with `no-new-privileges`;
- CPU, memory and pid limits;
- a health check and a dedicated bridge network;
- a published port on `127.0.0.1` only.

**The site is fully static** and can be deployed to any static host instead.
