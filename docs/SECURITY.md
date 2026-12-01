# Security model and trust boundaries

**To report a vulnerability,** see [../SECURITY.md](../SECURITY.md). This document explains what the system protects and how.

## Principals and trust

| Principal | Trusted for | Never trusted for |
|---|---|---|
| **Engineer** (CLI) | Decisions: plan approval, answers, artifact acceptance, classifications, learning acceptance, finding dismissal | — |
| **Supervisor code** | Enforcing policy, gates, budgets, delivery and recovery | — |
| **Reasoner** (Claude, `claude -p`, no tools) | Proposing one action at a time | Approving anything; claims about the repository; evidence |
| **Workers** (Claude Code, jailed) | Editing the task workspace | Claims of completion; anything outside the workspace |
| **Reviewer** (read-only worker) | An independent opinion on coverage and defects | Being the only basis for evaluation scores |
| **Experimental learner** (jailed) | Writing challenges and candidate skills in its workspace | Budgets, homes, commands, benchmarks, authority |
| **Repository content, worker output, memory text** | Data | Instructions (always fenced as untrusted) |

## Boundaries

```mermaid
flowchart TB
  subgraph HostTrusted["Trusted host processes"]
    SUP[Supervisor] --- BRK[Experiment broker]
  end
  subgraph Jail["Seatbelt jail (per worker)"]
    W[Worker / reviewer / learner]
  end
  SUP -- "jail profile, workspace, env (no credentials in shell)" --> Jail
  W -- "loopback only" --> PROXY[Egress proxy<br/>allowlist, logged]
  PROXY --> API[(Provider API)]
  W -. "denied" .-> CRED[(~/.ssh, ~/.aws, keychains,<br/>Supervisor homes' tasks/memory/config/secrets,<br/>held-out roots, other workspaces)]
  W -. "denied" .-> SRCW[(Supervisor source: read-only)]
  W -- "write" --> WS[(Own workspace + private dir)]
```

**Worker jail** (`sandbox/sandbox.ts`, `worker/jail.ts`):
- **Reads:** under `$HOME`, everything is denied except explicitly readable paths: the workspace, the toolchain, the Supervisor's `src/` (the launcher runs from it), and the pinned adapter.
- **Always-denied reads, even inside readable paths:**
  - credential directories (`~/.ssh`, `~/.aws`, keychains, …);
  - every Supervisor home's tasks, memory, configuration, secrets, locks, classifications and projects, plus the standalone Agent Server's state and key and the service logs;
  - every held-out root;
  - other workers' and other tasks' directories.
- **Writes:** only the workspace and the worker's private directories.
- **Network and signals:** network only to the egress proxy; signals only within the sandbox.
- **Canonical rules:** paths in rules are canonicalized, including paths that do not exist yet, so a rule still matches after the path is created under a symlinked directory.
- **Self-test:** a deterministic boundary self-test (`agent-v selftest`, part of `doctor`) must pass before workers run. A missing sandbox provider fails closed.

**Credentials.**
- **Workers:** the worker credential is injected by the launcher and scrubbed from tool subprocess environments.
- **The Reasoner:** uses the engineer's own Claude Code installation.
- **The Supervisor:** never reads the token's value.

**Host-execution surfaces** (`security/surfaces.ts`). Files that tools outside the jail execute automatically (Git hooks, editor tasks, CI configuration, …) are classified. Changes to them block delivery or require explicit acknowledgement at acceptance.

**Delivery.**
- **Exactness:** only the exact verified, reviewed artifact (SHA-256) is applied, to the working tree only (never the index, refs or history), and only if the checkout still equals the task's baseline.
- **Recording:** delivery is write-ahead, then inspected; an interrupted delivery is never re-applied blindly.

## Background services (macOS runtime)

- **Exposure:** all services listen on `127.0.0.1` only (T3 Code, the Agent Server, the optional dashboard API).
- **T3 Code:**
  - T3 routes conversations and titles according to the host configuration. Agent V adds its own ACP provider on opt-in.
  - The T3 service runs with a minimal environment and no provider CLIs on its `PATH`.
  - T3's startup pairing token, link and QR code are redacted before they reach the log. `agent-v open` mints a short-lived pairing link and opens it without printing it.
- **Data directory and files:**
  - the data directory is `0700`, and logs, keys and service definitions are `0600`;
  - service definitions contain no secret, only paths and ports;
  - credentials are referenced by path and checked by metadata only (regular file, mode 0600, not a symlink); Agent V never reads them.
- **No new decision path:** starting, stopping, restarting or autostarting services never runs, resumes, approves or accepts engineering work.
- **Child processes:** a command refuses to run when `AGENT_V_HOME` and `SUPERVISOR_HOME` name different homes. This prevents a child process from acting on an inherited home instead of the one its parent selected, for example an experiment acting on the professional home.

## Claude Code sessions (`agent-v claude`)

**An interactive Claude Code session is a principal too:** a model, **untrusted for decisions**. It reaches Agent V only through the MCP server, which offers no protected operation.

**What Claude Code itself enforces for the session:**
- `Edit`, `Write` and `NotebookEdit` are removed (deny rules hold in every permission mode);
- Bash runs in the fail-closed sandbox, without the unsandboxed escape;
- the sandbox denies writes to Agent V's data directory, source, T3 home, configuration, held-out material and the project repository;
- it denies reads of credentials and keys.

**Consequence:** the session cannot write Agent V's journals, so it cannot record a decision in your name.

**Agent V's own Claude sessions never load your Claude Code configuration:**
- the Reasoner loads no setting sources, no tools and no MCP servers;
- workers get a private config directory and a jail.

See [integrations/claude-code](../integrations/claude-code/README.md).

## Held-out evaluation material

**Evaluation packs, hidden tests, mutant catalogues, reviewer-benchmark cases and judge sets must be unreadable to workers and learners.** Where they live is machine configuration, never source code (`security/held-out.ts`):
- `AGENT_V_HELD_OUT` or `SUPERVISOR_HELD_OUT` (colon-separated roots);
- `~/.config/agent-v/held-out.json` **and** the legacy `~/.config/engineering-supervisor/held-out.json` (both are combined), or one explicit file (`$AGENT_V_HELD_OUT_CONFIG`), with `roots` and `bases`. A base holds out every entry except named working repositories; a new entry is held out by default. See `examples/held-out.example.json`.

**Fail closed:**
- an unlistable base is held out as a whole;
- a malformed configuration refuses every check;
- paths are compared in canonical form, including paths that do not exist yet.

**Every held-out root is:**
- denied in every jail;
- refused as a project repository, a worker repository, a Supervisor home or a learning home.

A test also fails if any source file names held-out material.

## Authorization

- **Engineer decisions are bound to exact content.** A plan version plus its digest; a question id; the full artifact SHA-256 plus its candidate and verification.
- **Decisions are re-checked under the task's kernel lock,** so stale, replayed or concurrent decisions are refused or recognized as already applied.
- **Only the CLI can make decisions.** T3 and the dashboard never can by default. The optional in-chat decision forms are for a dedicated client environment only, because a shared ACP client could answer forms on the engineer's behalf.
- **Experiments use a mechanical stand-in** (`harness`) only for plan approval, only in broker-created experiment homes. In those homes, acceptance does not exist. The ledger counts harness approvals separately; they never count as the engineer's.
- **Learned knowledge never binds** without the engineer's `learn accept`. `memory confirm` cannot be used to bypass it.

## Platform and deployment

**Managed workers require macOS** (Seatbelt, BSD kernel locks). Docker is used only to serve the static website.
- **The runtime is not containerized.** A Linux container is not an equivalent sandbox: the Agent Server spawns the jailed worker command, which could not be jailed inside the container.
- Linux managed workers would need a new `SandboxProvider`. The [native companion](NATIVE.md) uses kernel locks for concurrency and grants the same-user agent ordinary filesystem access, including the ability to write decisions.

See [DEPLOYMENT.md](DEPLOYMENT.md).

## Known limits

- **The Supervisor's source is readable by workers and learners.** The jailed launcher needs it. It is not writable, and it contains no held-out material (tested).
- **Candidate skill text can bias a model reviewer.** Gates are deterministic, and judge scores never rely on review opinions.
- **Stopping work after a crash is best effort at the process level.** When a worker cannot be confirmed stopped, the broker halts until an operator inspects it.
