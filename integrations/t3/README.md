# T3 Code integration

[T3 Code](https://github.com/pingdotgg/t3code) (MIT) is Agent V's browser interface. Agent V appears in T3 as a local ACP agent named **Agent V** (`agent-v acp`). T3 is **only a user interface**: Agent V re-checks every action under the task lock, whatever T3 sends. T3 is not part of this repository. `agent-v setup` installs the pinned release into Agent V's data directory and manages it as a background service.

## Managed by agent-v

| | |
|---|---|
| Version | `t3@0.1.10` (pins.json): npm, exact version, 7-day release age, no install scripts. The runtime is verified against the release's `SHA256SUMS`. |
| Home | `~/.agent-v/t3` (`T3CODE_HOME`): conversations, settings, pairing state. Unreadable by workers. |
| Service | launchd user agent `local.agent-v.default.t3`, `t3 serve --host 127.0.0.1 --port 3774 --no-browser --auto-bootstrap-project-from-cwd ~/.agent-v/control` |
| Environment | Minimal: no provider CLIs on T3's own `PATH`; telemetry off |
| Settings | Written by `agent-v setup`/`start` and checked by `agent-v doctor`. Your other T3 settings are preserved. |

**The settings `agent-v` enforces:**
- **Agent V is the only enabled provider.** Every other provider instance is disabled.
- **Title generation uses Agent V.** Otherwise T3 0.1.10 runs its default title generator (another vendor's agent) even when that provider is disabled.
- **The Agent V provider launches `agent-v acp`** with `AGENT_V_HOME` and a `PATH` that includes the directory containing `claude`.
- **Device approval is required.**
- **These T3 features are off:** sharing, linked environments and agent browser access.

[`settings.example.json`](settings.example.json) shows the shape for reference; you do not need to copy it.

## Using it

```bash
agent-v start     # Agent Server + T3 in the background
agent-v open      # first time in a browser: a one-time pairing link (5 minutes); then bookmark http://127.0.0.1:3774
```

1. In T3, open the **control** project (Agent V's control folder; T3 creates it at startup) and start a **new thread**.
2. The provider is **Agent V**: the only one enabled.
3. Describe the task. Before anything is created, you confirm which **registered project** it is for, in a form. Register projects with `agent-v project add` in the terminal.
4. Progress appears as short lines and the plan as a checklist.
5. **Decisions** (answers, the exact plan version, the exact artifact) are shown with the exact CLI command, for example `agent-v approve <task> --plan N`. Decide in the terminal, then send `/decide`.
6. Commands: `/decide`, `/status`, `/help`. `/changes` and `/cancel` show the CLI command, because they record decisions in your name. **Once a task exists, free text is never an answer, an approval or an instruction.**

**Closing the browser or T3 does not stop a task.** The engine is a separate, detached process. Reopening the thread restores the same task; it never creates a second one. Finished or cancelled tasks never run again: start a new thread for new work.

**Where conversations can act.** Only conversations opened in the control folder can act. Other sessions, such as T3's hidden title-generation sessions, are inert.

**What the front-end never does:**
- use ACP permission requests;
- connect to MCP servers that T3 offers;
- request files or terminals;
- hold credentials.

**`--decision-forms`.** This renders decisions as in-chat forms. It is **not enabled by `agent-v`**: in a shared T3 environment another agent could answer a pending form, and Agent V could not tell who answered.

**Never:**
- start T3 with `--lan`;
- sign in to T3 Connect;
- pair other devices or outside agents;
- enable other providers in this T3 home.

## Zero-quota trial

An installation set up with `agent-v setup --engine demo` makes T3 launch the zero-quota demo engine instead of `agent-v acp`: a scripted Reasoner and scripted, jailed workers. Use it only in a separate, disposable data directory (`./install.sh --home /tmp/agent-v-demo --engine demo --instance demo --t3-port <free port> --agent-server-port <free port>`).
