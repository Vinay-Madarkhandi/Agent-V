<p align="center">
  <img src="brand/agent-v-logo.svg" alt="Agent V" width="300">
</p>

<p align="center">
  <b>Persistent professional memory, governed engineering orchestration and experimental learning for AI coding agents.</b><br>
  <a href="https://vinay-madarkhandi.github.io/Agent-V/">Website</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="integrations/claude-code/README.md">Claude Code</a> ·
  <a href="docs/DEPLOYMENT.md">Install</a> ·
  <a href="docs/VALIDATION.md">Validation</a>
</p>

<p align="center">
  <a href="https://github.com/Vinay-Madarkhandi/Agent-V/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Vinay-Madarkhandi/Agent-V/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Linux and macOS" src="https://img.shields.io/badge/native-Linux%20%7C%20macOS-informational">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-informational">
</p>

> Eliminate yourself from the execution loop while keeping yourself in the accountability and decision-making loop.

## Quick start (Linux & macOS, 2 minutes)

Native folder memory gives Claude Code, Codex and Antigravity a local memory that persists across sessions. No daemon, no `npm ci`, no build step.

It works in folders with or without git, including folders that hold several repositories. In Claude Code, a human gate asks you to confirm business-critical actions such as force-pushes, publishes and secret edits, and nothing auto-approves them. Details: [docs/NATIVE.md](docs/NATIVE.md).

**Prerequisites**
- `git` is optional.
- Node.js 24+, **or** npm with network access once. The launcher fetches an isolated Node 24.16.0 on first run (silent, about 10 seconds) and caches it. A Node 22 on your PATH is fine.
- Linux only: util-linux `flock`.
- `python3` 3.11+ only if you use Codex and `~/.codex/config.toml` (or a project `.codex/config.toml`) already has content. It is used to merge the TOML safely. Claude Code and Antigravity do not need it.

**Install**
```bash
git clone https://github.com/Vinay-Madarkhandi/Agent-V.git ~/agent-v
~/agent-v/bin/agent-v native setup all
```

`setup all` configures only the clients it detects (a client counts as installed if its executable is on PATH or its config folder exists, such as `~/.claude`) and reports `skipped` for the rest. To configure just one client, run `setup claude`. It prints the next steps on stderr.

Optional, to type `agent-v` instead of the full path:
```bash
echo 'export PATH="$HOME/agent-v/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
```

**Verify**
```bash
~/agent-v/bin/agent-v native status
```

It prints a JSON health report and `"ok": true` when everything is wired.

**Use it.** Open Claude Code in any project. Memory works automatically.

**Remove it**
```bash
~/agent-v/bin/agent-v native uninstall all
```

This removes only Agent V's MCP entries, instruction blocks and Claude hooks. It never deletes memory stores. Details, troubleshooting and the full command list: [docs/NATIVE.md](docs/NATIVE.md).

## Managed engineering workflow (macOS)

**AI coding agents produce changes quickly, but you still do the engineering management around them:**
- restating context;
- checking claims;
- re-running tests;
- remembering last week's correction;
- deciding when work is really done.

**Experience accumulates in your head, or in a vendor's conversation history.** Whatever a session learned is gone when the session, the model or the tool changes.

**Agent V takes over that management loop, while every decision that matters stays yours.** It:
- plans the work;
- runs it in isolated workers;
- verifies and independently reviews the exact result;
- waits for your approval;
- keeps what was learned, with its evidence, authority, provenance and applicability, in plain files you own.

**Agent V is not another coding agent, and not only a memory plugin.** It is a governed layer around an existing coding harness: Claude Code today.

**Principles:**
- **Models and harnesses change; your knowledge stays.** Professional memory is plain Markdown and JSON in your own data directory, independent of any model or interface.
- **Experience shapes future decisions,** but only what you confirm becomes a rule.
- **Verification and authorization do not depend on a model's instructions.** They are enforced in code and by the operating-system sandbox.
- **Processes improve through observed evidence.**

## Managed interfaces

```mermaid
flowchart LR
  CC["Claude Code CLI<br/>agent-v claude"] -- "MCP: submit · follow · memory" --> CORE
  T3["T3 Code (browser)<br/>127.0.0.1:3774"] -- "ACP" --> CORE
  CLI["agent-v CLI<br/>protected decisions"] --> CORE
  subgraph CORE["Agent V core: one engineering state, one memory"]
    S[Master Supervisor<br/>policy · gates · budgets] <--> M[(Memory<br/>semantic · episodic ·<br/>procedural · working)]
    S --> J[(Task journals<br/>and evidence)]
  end
  S --> AS[OpenHands Agent Server] --> W[Claude Code workers<br/>Seatbelt jail each]
  S -- "accepted artifact only" --> REPO[(Your repository)]
```

| Interface | Use it for | |
|---|---|---|
| **Claude Code** (`agent-v claude`) | Talking about work, submitting requests, following progress, recalling your knowledge | The **real, unmodified** Claude Code CLI, with your slash commands, models, `--resume` and compatible marketplace plugins. For the session, Agent V adds an MCP server and a skill, removes the file-editing tools and sandboxes Bash ([details](integrations/claude-code/README.md)). |
| **T3 Code** (browser, `agent-v open`) | The same in a browser | Select the Agent V provider ([details](integrations/t3/README.md)) |
| **`agent-v` CLI** | **Protected decisions**, registration, orchestration, memory, administration | Decisions are bound to exact content (plan version and digest, artifact SHA-256) |

**All three share the same tasks, journals, memory and orchestration.**

## Managed install (macOS only)

On Linux? Use the [Quick start](#quick-start-linux--macos-2-minutes) above.

This installs the full supervised workflow: services, sandboxed workers and T3 Code. Validated on Apple Silicon, macOS 26. Choose T3 during interactive setup or pass `--t3` for a dedicated managed T3 service. For memory only, use the Quick start.

**Command:**
```bash
cd ~ && git clone https://github.com/Vinay-Madarkhandi/Agent-V.git agent-v && cd agent-v && ./install.sh
```

**Location.** Clone into your **home folder**, as above, **not** into Desktop, Documents, Downloads or iCloud Drive. macOS privacy protection stops background services from reading those folders, and the installer refuses them.

**Prerequisites you install yourself.** The installer checks them, never uses `sudo` and installs nothing system-wide:
- Node.js **24.16.0** with npm ≥ 11.10;
- [uv](https://docs.astral.sh/uv/);
- git;
- for live work, the **Claude Code CLI with your own Anthropic account**;
- for Java projects, JDK 17 and Maven.

**What the installer does:**
- installs the pinned OpenHands Agent Server, T3 Code and worker adapter into Agent V's data directory (`~/.agent-v`);
- asks a few questions (`--yes` accepts the defaults);
- defines the background services.

**Authentication.** Agent V uses your own Claude Code installation and account; setup asks only for a credential **file path** and never reads it. **Read [Claude Code and Anthropic terms](docs/DEPLOYMENT.md#claude-code-and-anthropic-terms) before connecting workers.** Workers use a credential you create with `claude setup-token`. Anthropic's documentation directs products built on its Agent SDK to API-key authentication, and this project does not claim that subscription use through the SDK is authorized. Whether your use is permitted is for you to determine.

## Everyday use

```bash
agent-v start                     # background services (launchd); you can close the terminal afterwards
cd ~/code/my-project && agent-v claude    # the real Claude Code CLI, with Agent V connected
```

In Claude Code, `/mcp` lists **agent-v · connected**. Describe the work in your own words:
- **Submitting:** engineering requests become supervised Agent V tasks. Claude Code asks you to confirm each submission.
- **Deciding:** when Agent V needs a decision, the conversation shows the exact command to run in your terminal:

  ```bash
  agent-v status <task>                      # what it waits for
  agent-v answer <task> <questionId> "<answer>"
  agent-v approve <task> --plan <N>          # or: agent-v reject <task> "<correction>" --plan <N>
  agent-v patch <task>                       # inspect the exact artifact, then:
  agent-v accept <task> --artifact <sha256>  # delivered into your working tree; you commit
  ```

  Then say "continue".
- **In the browser:** `agent-v open` opens T3 Code at `http://127.0.0.1:3774`. Bookmark it, open the **Agent V** project and start a thread.
- **Closing things:** close the terminal, Claude Code or the browser whenever you like. Tasks live in Agent V. Use `agent-v claude --resume` and ask for your open tasks.

| Services | |
|---|---|
| `agent-v status` · `agent-v doctor` · `agent-v logs t3 -f` | health, checks (including the sandbox self-test), logs |
| `agent-v restart` · `agent-v stop` | graceful; journaled work never resumes on its own |
| `agent-v autostart enable` / `disable` | start the services at login (infrastructure only: no task ever starts on its own) |
| `agent-v uninstall` | remove services and autostart; **your data is kept** |

## Quick start: your first project

```bash
mkdir -p ~/code/my-app && cd ~/code/my-app
git init -b main && git commit --allow-empty -m "Initial commit"        # a task needs a baseline commit
agent-v project add . --kind personal --id my-app \
  --verify "mvn -q -B test" --reports target/surefire-reports --egress repo.maven.apache.org
agent-v memory add --scope user --kind convention --generality rule \
  --title "Constructor injection" --statement "Use constructor injection only."   # optional: a rule that binds plans
agent-v claude
```

**No Anthropic account or model quota?** The [zero-quota demo](examples/zero-quota-demo/README.md) runs the real system with scripted models.

## How it works

**The supervisory loop.**
- **A Reasoner proposes one action at a time;** deterministic **policy** decides whether it may run.
- **Workers** (Claude Code on the OpenHands Agent Server) run in a **per-worker macOS Seatbelt jail.** Each writes only its own workspace, reads nothing private, and reaches the network only through an allowlisting egress proxy.
- **Independent verification and review:** the tests run against the **exact candidate**, and an independent read-only **reviewer** checks the result.
- **Completion gate:** decides when the work is done.
- **Your decision:** you accept the exact artifact by its SHA-256, and it is delivered to your working tree only.
- **Everything is journaled,** with defined, inspected recovery at every crash point.

**Four memory systems** ([details](docs/MEMORY.md)):

| Memory | Holds | Authority |
|---|---|---|
| **Semantic** | Verified repository facts; knowledge, architecture and domain records | Knowledge informs; your rules bind |
| **Episodic** | Complete task journals; **verified episodes** from accepted deliveries | Precedents, never rules |
| **Procedural** | Your procedures, conventions, policies, preferences and corrections | Binding only when you authored or accepted them |
| **Working** | Task state and the purpose-built context pack for each decision | Mandatory content is never truncated |

**Governed professional knowledge.**
- **Every record carries:**
  - scope (personal, profession, organization, project, task);
  - authority (who asserted it);
  - applicability (when it applies, and when it does not);
  - provenance and evidence.
- **Lifecycle:** records can be superseded or invalidated. Contradictions between your rules are surfaced, never resolved silently.
- **Retrieval is explained:** what was shown, and why the rest was not.
- **Plans must account for binding rules:** a plan applies each one or justifies not doing so.

**Engineering orchestration.**
- **Engineering infrastructure:** context engineering (purpose-specific packs, fenced untrusted text), harness engineering (jail, proxy, sealed adapter, process sweeping) and loop engineering (durable budgets, structured gate rejections, no blind resends).
- **[Whole-project orchestration](docs/ARCHITECTURE.md#11-whole-project-orchestration):** a spec becomes a dependency graph of supervised tasks, with acceptance suites per requirement and controlled integration.

**Learning** ([details](docs/LEARNING.md)).
- **Experiential learning:** turns *your* decisions and confirmed observations into **candidates** that you accept or reject.
- **Self-organized experimental learning:** a jailed learner writes challenges and candidate skills, runs controlled experiments through a broker, and an independent held-out judge compares no-learning, prescribed and self-organized arms. It runs only in disposable evaluation homes.

**Skills.**
- **Your Claude Code skills and plugins** work in your interactive session.
- **Agent V's isolated workers do not load them:** they get a private configuration. Your procedural memory reaches them through Agent V's context.
- **Candidate skill bundles** from experiments stay in experiment homes.

## Security boundaries

- **Workers:**
  - a per-worker Seatbelt jail;
  - read denials for credentials, Agent V's state and held-out evaluation material;
  - a deny-by-default egress proxy;
  - a boundary self-test that must pass before workers run.
- **Decisions** are bound to exact content and re-checked under the task lock. **Protected decisions are made only in the CLI:**
  - approving or rejecting plans, answering questions, accepting artifacts;
  - change requests, cancellation, dismissing findings;
  - classification and knowledge promotion.

  No model can make them, and the Claude Code integration cannot. T3's in-chat decision forms are an opt-in for a dedicated T3 environment and are never enabled by `agent-v`.
- **Claude Code sessions (`agent-v claude`):**
  - the file-editing tools are removed;
  - Bash runs in Claude Code's sandbox without the unsandboxed escape, and cannot write Agent V's state or the project repository;
  - the MCP server exposes no decision.
- **Isolation from your Claude Code configuration:** Agent V's own model sessions never load it (validated with a test plugin).
- **Services** listen on `127.0.0.1` only. Managed T3 setup adds the Agent V provider and preserves your title provider and account settings.

**Further reading:** [docs/SECURITY.md](docs/SECURITY.md). Report vulnerabilities privately: [SECURITY.md](SECURITY.md).

## Status and limitations

| | |
|---|---|
| V1 architectural implementation | **Complete** |
| Original private V1 regression baseline | **412/412** tests passing |
| This release | **440/440** in integration mode (the original 412 plus 28 new); no model calls in tests ([validation](docs/VALIDATION.md)) |
| Whole-project orchestration | Validated with **replay workers** (scripted, zero model quota) |
| Experimental learning mechanisms | Validated with **scripted learners** |
| Live task execution | **Limited**, earlier in development |
| Integrated V1 live evaluation | **Pending** |
| Live Trial 1 | **Deferred, not passed** |
| Claude Code integration | Validated with the real Claude Code CLI **without** a model call. Blocked sandbox writes have not been exercised in a live session. |
| Autonomous learning improvement | **Not yet demonstrated** |
| Runtime platform | Managed workers require macOS Seatbelt. Native folder memory supports Linux and macOS. |

**Current limitations:**
- **Every engineering request follows the full managed workflow** (questions, plan approval, isolated execution, verification, review, your acceptance), including small changes. There is **no adaptive lightweight path** yet.
- **Whole-project orchestration** supports Java/Maven projects, sequential nodes, and integration only into a new repository it creates.
- **Workers use Claude Code;** their authentication caveat is described under [Managed install](#managed-install-macos-only).
- **Agent V makes no productivity or superiority claims.** Its effectiveness on real engineering work has not yet been measured.

## Documentation

[Architecture](docs/ARCHITECTURE.md) · [Native folder memory](docs/NATIVE.md) · [Memory](docs/MEMORY.md) · [Learning](docs/LEARNING.md) · [Security](docs/SECURITY.md) · [Deployment](docs/DEPLOYMENT.md) · [Operating guide](docs/V1-OPERATING-GUIDE.md) · [Design history](docs/DESIGN-HISTORY.md) · [Development](docs/DEVELOPMENT.md) · [Validation](docs/VALIDATION.md) · [Claude Code](integrations/claude-code/README.md) · [T3 Code](integrations/t3/README.md) · [Changelog](CHANGELOG.md)

## Acknowledgments

**Software:**
- [OpenHands](https://github.com/OpenHands): the Agent Server and Agent Canvas;
- [T3 Code](https://github.com/pingdotgg/t3code);
- Anthropic's Claude Code;
- the [Agent Client Protocol](https://agentclientprotocol.com) and its Claude adapter;
- the [Model Context Protocol](https://modelcontextprotocol.io).

**Research:**
- **Self-organized learning.** Shobhita Sundaram, Cansu Sancaktar and Phillip Isola, *[Do LLM Agents Still Need to Be Told How to Self-Improve?](https://arxiv.org/abs/2611.23219)*, informed the self-organized learning design. Their findings concern games; Agent V's engineering hypothesis is untested with live models.
- **Values.** [*No AI Slop: A Manifesto*](https://www.slopmanifesto.com/), written by the speakers and attendees of AIE Code Summit 2026, influenced the project's values:
  - outcomes over output;
  - understanding over speed;
  - our own thinking over a model's first draft;
  - better work over easier work;
  - improving the system over patching the output.

  The project is not endorsed by its authors.

**Not affiliated.** Agent V is not affiliated with or endorsed by Anthropic, OpenHands or T3 Code. "Claude" and "Claude Code" are trademarks of Anthropic PBC.

## Contributing

**Contributions start from evidence:** an observed failure, friction or measurement. See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md) (private reporting).

## License

**[MIT](LICENSE)** for Agent V's original implementation. Everything Agent V installs or uses keeps its own license, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md):
- **Open source:** the OpenHands Agent Server, T3 Code, the ACP adapter and SDK, nginx.
- **Proprietary:** Claude Code and Anthropic's Claude Agent SDK. They are installed by you and never distributed here.
