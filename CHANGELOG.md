# Changelog

## Unreleased

### Native memory
- **Claude Code hooks.** `agent-v native setup claude` (or `all`) writes lifecycle hooks into `settings.json`, preserving other hooks. Use `--no-hooks` to opt out. Hooks recall memories per prompt, save "remember that" directives, record tool activity, checkpoint sessions, and consolidate each session's outcome at `SessionEnd`. Errors go to `hooks.log` and never block Claude.
- **Memory consolidation.** Recall strengthens memories. Unreinforced candidates and episodic entries fade during dreaming, and recurring episodes across 3 or more sessions generalize into patterns. Dreaming runs at most every 18 hours from hooks.
- **Experience profile.** Level, XP and career, computed from recorded outcomes. Exposed through the new `experience_profile` MCP tool (13 tools in total) and shown at session start.
- **Health report.** `agent-v native status` prints a JSON report: per-client MCP, instructions and hooks, store location, the `hooks.log` tail and a live hook self-test, with an overall `ok`.
- **Uninstall.** `agent-v native uninstall [claude|codex|antigravity|all] [--workspace]` removes only Agent V's MCP entries, fenced instruction blocks and Claude hooks. It never deletes memory stores.
- **Detected-client setup.** `native setup all` now configures only the clients it detects, reports `skipped` for the rest, and prints next steps on stderr.
- **No git required.** The memory folder resolves to an existing store, then the nearest `.git`, then the opened folder. The store ignores itself through `.agent-v/.gitignore`. Folders with several projects get a workspace scan (remote credentials stripped) and a SessionStart `Workspace:` line.
- **Human gate (PreToolUse).** Claude Code's `PreToolUse` hook asks for confirmation before business-critical actions (force-push, history rewrite, recursive delete, destructive DB, publish or deploy, sensitive-file and CI edits). It applies at every experience level, never auto-approves, and only an explicit instruction in the current message waives it. Opaque commands containing danger words fail closed. Claude Code hooks are now eight events.
- **Earned autonomy.** Supervised, guided and independent tiers, per area, from recorded outcomes. Tiers only change the SessionStart guidance. New `agent-v native autonomy` command (`guidance on|off`, `reset [CLASS@AREA]`); `autonomy on|off` is refused.
- **Standing approvals.** `agent-v native autonomy allow CLASS[@AREA][:TARGET] [--for 7d|24h|forever] [--note TEXT]` and `revoke` let the human waive the gate for a kind of action (default 30 days), recorded as `granted`. Agents cannot grant themselves: running `autonomy allow` is the new human-gated class `grant-approval`, edits to `autonomy.json` always ask, and `opaque-risky` and broad deletes are never covered.

### Documentation
- **Docs overhaul.** README leads with a Linux and macOS quick start; the managed macOS install is a separate section. `docs/NATIVE.md` gains prerequisites, verify, uninstall, troubleshooting and a full command reference. The Claude Code integration page explains `native setup claude` versus `agent-v claude`.
- **Fixes.** Corrected repository and website links, removed "private repository" wording from the website, and aligned the test count and retrieval descriptions (managed lexical, native semantic vectors).

## 1.0.0 (unreleased: release candidate)

**The first public release of Agent V.**

### Engine
- **Supervision loop.**
  - The Reasoner proposes one action at a time; deterministic policy decides.
  - Journaled task lifecycle with write-ahead external effects and inspected recovery.
- **Worker harness.**
  - Claude Code workers on the OpenHands Agent Server (pinned 1.63.1), each in a per-worker macOS Seatbelt jail.
  - Egress proxy, process sweeping, and a pinned, sealed ACP adapter.
- **Evidence.**
  - Verification bound to the exact candidate.
  - Test analysis.
  - Independent read-only review with coverage.
  - Findings lifecycle.
  - A completion gate with structured rejections.
- **Delivery.** Hash-bound, inspected delivery of the accepted artifact into the working tree only. Host-execution surface protection.
- **Memory.** Four memory systems with scope, authority and applicability. Explainable lexical retrieval. A write-ahead op log. Verified episodes.
- **Learning.**
  - Experiential learning: candidates only, default-deny transfer, evidence-triggered reconsideration.
  - Self-organized experimental learning: a broker, mechanically validated challenges, versioned candidate skills, an independent judge, a prescribed comparator.
- **Whole projects.** Spec, dependency graph, sequential scheduling, acceptance by requirement, controlled integration into a disposable greenfield repository.
- **Interfaces.**
  - The `agent-v` CLI.
  - An ACP front-end for T3 Code.
  - A read-only dashboard API, with an optional Agent Canvas dashboard patch.

### Interfaces
- **Claude Code CLI:** `agent-v claude` (MCP server, skill, enforced session settings). The real Claude Code CLI, unmodified.
- **T3 Code in the browser:** ACP.
- **The `agent-v` CLI:** the only surface for protected decisions.
- **One state:** all three share the same tasks, journals and memory.

### Native folder memory (Linux & macOS)
- **Zero-daemon MCP companion (`agent-v native`):** Plugs into Claude Code, Codex, Antigravity, and T3 Code via one-command `setup all` (with cached Node 24 launcher startup, `--folder auto` git/project root resolution, T3 Codex `shadow` + Antigravity sync, and fenced `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` workflow instructions).
- **Hybrid SQLite FTS5 + local semantic vectors + knowledge graph:** Stores `native-memory.json`, `MEMORY.md`, and `native-memory.sqlite` with `semantic`/`episodic`/`procedural` entries, admission & short-directive contradiction guardrails, SHA-256 `fileDigests` staleness detection, `seed_memory`, anti-self-approval `dream_memory`, `memory_graph`, `checkpoint_session` with disjoint-lane conflict detection, and `handoff_brief` with fresh `verifier`/`reviewer` claim isolation.

### Repository
- CI on macOS: typecheck, deterministic unit tests and the website build, with no credentials and actions pinned by SHA.
- Issue and pull-request templates.

### Installation and runtime (macOS)
- **`install.sh`:** a single-command installer that never uses `sudo` and is safe to repeat. It installs:
  - dependencies from the lockfile;
  - the pinned T3 Code (exact version, 7-day release age, runtime verified by SHA-256);
  - the sealed worker adapter;
  - the pinned Agent Server (via uv).
- **Location check:** the installer refuses a checkout in a macOS-protected folder (Desktop, Documents, Downloads, iCloud Drive), which launchd services cannot read.
- **Adopting a T3 home:** `agent-v setup --t3-home <existing T3 home> --t3-provider-id <id>` keeps an existing T3 home's conversations and pairing. The T3 home must be inside your home folder, where the worker sandbox denies reads.
- **`agent-v claude`:** opens the real Claude Code CLI with Agent V connected for one session.
  - **What it adds:** an MCP server (submit and follow tasks, read project memory, validate specs) and a skill.
  - **What it enforces:** a fail-closed Bash sandbox, and the built-in file-editing tools removed. No protected decision is model-callable.
- **`agent-v setup`:** first-time configuration. It asks only for the essentials, detects port conflicts, and stores credential **references** only.
- **Background services as launchd user agents** (Agent Server, T3 Code, optional dashboard API):
  - `agent-v start | stop | restart | status | logs | open | doctor`;
  - optional `agent-v autostart enable` (infrastructure only: no task ever starts on its own);
  - `agent-v uninstall`, which keeps all data.
- **T3 Code** is managed with Agent V as its only provider, including title generation. Its startup pairing secrets are redacted from logs; `agent-v open` mints a short-lived pairing link.

### Changed for the public release (relative to the private V1)
- **Name.** The product is **Agent V**; the CLI is `agent-v`. "Supervisor" remains the name of the internal supervisory component.
- **Data location.**
  - A new default home, `~/.agent-v`, selected with `AGENT_V_HOME`.
  - The legacy `SUPERVISOR_HOME` and the legacy default `~/.openhands/supervisor` keep working and are never moved.
  - Both default locations count as the default professional home: no experiments or learning validation there.
  - **An ambiguous home is refused** (`AGENT_V_HOME` and `SUPERVISOR_HOME` set to different places), so a child process can never act on an inherited, different home.
- **Held-out roots** are machine configuration: `AGENT_V_HELD_OUT`/`SUPERVISOR_HELD_OUT`, `~/.config/agent-v/held-out.json`, **and** the legacy `~/.config/engineering-supervisor/held-out.json`. Both files are combined, and the guard stays fail-closed.
- **Security fixes (fail-open in the private V1):**
  - **Canonicalization.** The held-out guard and sandbox rules canonicalize a path that does not exist yet through its longest existing ancestor, so it still matches once it is created under a symlinked directory (`/tmp` → `/private/tmp`).
  - **Runtime state.** The runtime state (Agent Server state and key, T3 home, ACP bindings, service definitions, installed components, logs) is always denied to workers, including when the home is outside `$HOME`.
- **Registration.** A repository without any commit is refused at registration, with an actionable message. A task that cannot be created is explained in the conversation.
- **Toolchain discovery.** JDK 17 and Maven are discovered from the environment (`JAVA17_HOME`, `MVN`, `SUPERVISOR_MVN`).
- **Removed:**
  - an unused second worker engine;
  - unused exports;
  - feasibility spikes;
  - the Playwright development dependency.
