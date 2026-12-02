# Claude Code integration

Two different things share the name Agent V. Pick the one you want.

| | `agent-v native setup claude` | `agent-v claude` |
|---|---|---|
| What it is | A memory plug-in for your normal Claude Code | A managed, supervised session |
| Scope | Global: writes MCP entry, instructions and hooks into your Claude settings | This session only; nothing global is installed |
| Platform | Linux and macOS | macOS (needs the managed install) |
| Tools | 13 `agent_v_native` tools (memory, sessions, review) | 8 `agent_v_*` tools (submit, follow, decide, memory) |
| Docs | [docs/NATIVE.md](../../docs/NATIVE.md) | This page |

The eight `agent_v_*` tools are a different MCP server from the 13 `agent_v_native` tools. They do not share a store or tool names. This page documents `agent-v claude`.

Use Agent V from the **real, unmodified Claude Code CLI**:

```bash
cd ~/code/my-project
agent-v claude            # once per session; any `claude` arguments pass through (e.g. --resume, --model)
```

`agent-v claude` starts `claude` in the current directory with three additions **for that session only**, using Claude Code's supported mechanisms. Nothing global is installed or changed. Your own settings, plugins, hooks, MCP servers, slash commands, models, session resumption and compaction work as usual.

| Added | Mechanism | Purpose |
|---|---|---|
| The Agent V MCP server (`agent-v mcp`) | `--mcp-config` | Submit and follow engineering work; read project memory |
| The Agent V skill | `--plugin-dir integrations/claude-code/plugin` | Tells Claude when and how to hand work to Agent V |
| Enforcement settings | `--settings <AGENT_V_HOME>/claude-session/settings.json` | The boundaries below |

Plain `claude` remains ordinary Claude Code without Agent V.

## What the session can do

**MCP tools** (server `agent-v`):

| Tool | Effect | Permission |
|---|---|---|
| `agent_v_context` | The registered project for this directory, its verification, binding engineer-approved rules, open tasks | allowed |
| `agent_v_memory_search`, `agent_v_memory_get` | Explained, project-scoped retrieval (index first, then details) | allowed |
| `agent_v_submit_task` | Creates an ordinary Agent V task and starts the engine. **Idempotent**: the same request returns the same task. | asks you |
| `agent_v_task_status`, `agent_v_list_tasks` | Mode, plan and criteria, questions, and the **exact CLI command** for each decision that waits | allowed |
| `agent_v_continue` | Lets the engine continue a task that is not waiting for you. It never starts a second engine. | asks you |
| `agent_v_validate_spec` | Checks a whole-project spec drafted in `~/agent-v-specs/`; returns the execution order and the `agent-v orchestrate …` commands | allowed |

**Not available to the session, by design:**
- approving or rejecting plans, answering questions, accepting artifacts;
- change requests, cancellation, dismissing findings;
- classification, learning or memory writes;
- starting orchestration.

These remain **your** decisions, in **your** terminal: `agent-v approve|reject|answer|accept|changes|cancel|finding|classify|learn|memory|remember|orchestrate`.

## Enforced boundaries

These are Claude Code's own enforcement mechanisms. Prompts and hooks are not relied on.

- **No file-editing tools.** `permissions.deny` contains `Edit`, `Write` and `NotebookEdit`.
  - Deny rules hold in every permission mode, and project or local settings cannot lift them.
  - The built-in file tools run outside the Bash sandbox, so they are removed altogether; otherwise they could plant code that a later unsandboxed process runs.
- **Sandboxed Bash, fail-closed:**
  - **Settings:** `sandbox.enabled`, `failIfUnavailable: true`, and `allowUnsandboxedCommands: false` (no escape parameter).
  - **Writes:** allowed only to the working directory, temporary space and `~/agent-v-specs/`, minus `denyWrite`: Agent V's data directory, its source, the T3 home, Agent V's configuration, held-out evaluation material, and **the project repository**.
  - **Reads:** denied for credentials, the Agent Server key, runtime keys, T3 secrets and held-out material (`denyRead`, plus `Read(...)` deny rules for the Read tool).
  - **Claude Code's own settings and shell rc files** cannot be written by sandboxed commands.
- **The outer session cannot impersonate you.** Running `agent-v approve …` in the session's shell would need to write Agent V's journal, which the sandbox denies. The MCP server exposes no decision.
- **Agent V's own model sessions are isolated from your Claude Code configuration:**
  - The Reasoner runs `claude -p` with `--setting-sources ""`, no tools and `mcp__*` disallowed. A dummy user plugin's hooks did not fire under exactly these flags; see VALIDATION.
  - Workers get a private `CLAUDE_CONFIG_DIR` and `HOME`, and `~/.claude` is jail-denied.
  - `agent-v mcp` refuses to run inside Agent V's own processes (`AGENT_V_INTERNAL`).

**Other MCP servers and plugins you enable** run outside the sandbox, as they always do in Claude Code. Agent V's boundary assumes they do not write into Agent V's data directory.

## Working this way

1. **Talk normally.** Claude calls `agent_v_context` and searches memory when relevant, then submits coherent changes with `agent_v_submit_task`. You confirm the submission prompt.
2. **Make decisions in your terminal.** When Agent V waits, the session shows the exact command, for example `agent-v approve t-… --plan 1`. Then say "continue".
3. **Whole projects:**
   - **Draft the spec:** the session drafts it in `~/agent-v-specs/<name>.json`, and `agent_v_validate_spec` checks it.
   - **Start it yourself:** run `agent-v orchestrate init|create|step` in your terminal.
   - **Follow the nodes:** each node is an ordinary task that you follow from the session.
4. **Close and return any time.** Tasks live in Agent V, not in the conversation. Use `agent-v claude --resume`, or open a new session and ask for the status of open tasks (`agent_v_list_tasks`).

## Native memory hooks

Separately from `agent-v claude`, `agent-v native setup claude` installs Agent V's native memory into Claude Code for every session, including plain `claude`. It registers the MCP server and writes lifecycle hooks to `~/.claude/settings.json` (or `.claude/settings.json` with `--workspace`), preserving your other hooks. Its `PreToolUse` hook asks you to confirm business-critical actions (such as force-pushes, publishes and secret edits) before Claude runs them; it never allows or denies on its own, and `--no-hooks` turns it off too. Pass `--no-hooks` to skip the hooks. See [native memory hooks](../../docs/NATIVE.md#always-on-memory-loop-in-claude-code-hooks) for the events and behavior.

## Requirements

- `agent-v start` running (the Agent Server).
- A registered project: `agent-v project add <path> …`. The repository needs at least one commit.
- Claude Code with sandbox support (macOS). Validated with Claude Code 2.1.331.
