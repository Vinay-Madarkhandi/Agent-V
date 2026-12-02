# Architecture

This document describes the system as implemented in `src/`. Diagrams use Mermaid, which GitHub renders. Each section names the modules that implement it.

**Contents**

1. [The problem and the design stance](#1-the-problem-and-the-design-stance)
2. [System context](#2-system-context)
3. [Components](#3-components)
4. [Deployment](#4-deployment)
5. [End-to-end engineering flow](#5-end-to-end-engineering-flow)
6. [Task lifecycle](#6-task-lifecycle)
7. [Workers and the Agent Server](#7-workers-and-the-agent-server)
8. [Context engineering](#8-context-engineering)
9. [Harness engineering](#9-harness-engineering)
10. [Loop engineering](#10-loop-engineering)
11. [Whole-project orchestration](#11-whole-project-orchestration)
12. [Memory and learning](#12-memory-and-learning) (see [MEMORY.md](MEMORY.md) and [LEARNING.md](LEARNING.md))
13. [Independent evaluation](#13-independent-evaluation)
14. [Human authority and trust boundaries](#14-human-authority-and-trust-boundaries) (see [SECURITY.md](SECURITY.md))
15. [Recovery and failure handling](#15-recovery-and-failure-handling)
16. [Trade-offs](#16-trade-offs)
17. [Limitations](#17-limitations)
18. [Extending the system](#18-extending-the-system)

## 1. The problem and the design stance

Coding agents are capable at producing changes, but a person using them for serious work ends up doing the engineering management around them:
- restating context;
- checking claims;
- re-running tests;
- remembering what went wrong last time;
- deciding when work is really done.

Agent V takes over that management loop while leaving decisions with the engineer:

> Remove yourself from the execution loop, while staying in the accountability and decision-making loop.

**Three commitments follow from it:**
1. **The model proposes; deterministic code decides.**
   - A Reasoner (Claude, through `claude -p`) proposes actions.
   - A policy (`src/policy.ts`) decides whether they may run.
   - A completion gate (`src/evidence/gate.ts`) decides whether work is done.
   - No model output can approve a plan, accept an artifact, waive evidence or change a rule.
2. **Everything that matters is journaled.** Task state is the reduction of an append-only, CRC-checked journal (`src/journal.ts`, `src/state.ts`). External effects follow write-ahead records, so every crash point has a defined recovery.
3. **The engineer decides.** The engineer approves:
   - plan approval, bound to the exact plan version and digest;
   - answers to material questions;
   - acceptance of the exact artifact (by SHA-256);
   - dismissal of review findings;
   - classification of observations;
   - promotion of learned knowledge.

## 2. System context

```mermaid
flowchart LR
  E([Engineer]) -- "CLI decisions<br/>(approve, answer, accept, classify, learn accept)" --> S
  CC[Claude Code CLI<br/>agent-v claude] -- "MCP over stdio<br/>(submit, follow, read memory)" --> S
  T3[T3 Code<br/>browser chat UI] -- "ACP over stdio" --> S
  C[Agent Canvas<br/>optional dashboard] -- "HTTP GET, read-only" --> API
  subgraph Host["macOS host (native)"]
    S[Agent V<br/>src/supervisor.ts]
    API[Dashboard API<br/>src/api/server.ts]
    R[Reasoner<br/>claude -p, no tools]
    AS[OpenHands Agent Server<br/>pinned 1.63.1]
    W[Claude Code workers<br/>jailed by Seatbelt]
    H[(Supervisor home<br/>journals, memory, evidence)]
    REPO[(Your repository)]
  end
  S -- "context pack (stdin)" --> R
  R -- "one JSON action" --> S
  S -- "REST: create, queue, run, snapshot" --> AS
  AS -- "ACP" --> W
  W -- "edits an isolated workspace" --> WS[(Task workspace)]
  S -- "verify, review, gate" --> WS
  S -- "deliver the accepted artifact<br/>(working tree only)" --> REPO
  S <--> H
  API --> H
  W -. "egress via proxy:<br/>provider API only" .-> P((Anthropic API))
  R -.-> P
```

## 3. Components

```mermaid
flowchart TB
  subgraph Interfaces
    CLI[cli.ts] --- CMD[commands/*<br/>shared command layer]
    ACP[acp/*<br/>T3 front-end] --> CMD
    MCP[mcp/*<br/>Claude Code tools] --> CMD
    API[api/*<br/>read-only dashboard]
  end
  CMD --> SUP[supervisor.ts<br/>composition root]
  SUP --> REA[reasoner.ts + actions.ts]
  SUP --> POL[policy.ts + lifecycle.ts]
  SUP --> CTX[context/assembler.ts]
  CTX --> GR[grounding/repo-facts.ts]
  CTX --> MEM[memory.ts + memory/*]
  SUP --> WRK[orchestration/workers.ts<br/>worker/*]
  WRK --> SBX[sandbox/* · security/*]
  SUP --> WSP[workspace/workspace.ts]
  SUP --> EVD[verify.ts + evidence/*]
  EVD --> SBX
  SUP --> JNL[journal.ts + state.ts]
  SUP --> ACC[ledger.ts · metrics.ts · core/*]
  PRJ[project/*] --> SUP
  LRN[learning/*] --> MEM
  LRN --> JNL
  EXP[experiment/*] --> SUP
  EXP --> SBX
  API --> JNL
  API --> MEM
```

| Area | Modules | Responsibility |
|---|---|---|
| Composition root | `supervisor.ts`, `orchestration/runtime.ts` | Wires the Reasoner, policy, workers, evidence, delivery and memory. Exposes the engineer commands. |
| Reasoner | `reasoner.ts`, `actions.ts` | `claude -p` with **no tools**, no settings, no session. Returns exactly one schema-validated action: INVESTIGATE, ASK_USER, PROPOSE_PLAN, DELEGATE, CONTINUE_SESSION, REQUEST_REVIEW, RUN_VERIFICATION, REVISE_PLAN, UPDATE_MEMORY, ESCALATE or COMPLETE. |
| Policy | `policy.ts`, `lifecycle.ts` | Which action is allowed in which mode, and why not. Which engineer command is allowed in which state. Refusals become observations the Reasoner sees. |
| Context | `context/assembler.ts` | Purpose-specific context packs with mandatory and optional sections and budgets (§8). |
| Grounding | `grounding/repo-facts.ts` | Read-only repository facts from the git object database at the task baseline. |
| Workers | `orchestration/workers.ts`, `worker/*` | Worker creation, nonce-reconciled dispatch, jail assembly, process sweeping, the launcher/ACP relay, the pinned adapter. |
| Workspace | `workspace/workspace.ts` | An isolated workspace per task; candidate artifacts; hash-bound, inspected delivery. |
| Evidence | `verify.ts`, `evidence/*` | Jailed verification bound to the exact candidate, test analysis, independent review, findings, the completion gate, observation classification. |
| Memory | `memory.ts`, `memory/*` | Scoped records with authority and applicability, write-ahead op log, explainable retrieval, episodes ([MEMORY.md](MEMORY.md)). |
| Learning | `learning/*` | Experiential learning: candidates, usage, consolidation, transfer policy, reconsideration ([LEARNING.md](LEARNING.md)). |
| Experiments | `experiment/*` | Self-organized experimental learning: broker, challenges, experiments, judge, prescribed comparator ([LEARNING.md](LEARNING.md)). |
| Projects | `project/*` | Whole-project orchestration: spec and DAG, project journal, scheduler, integration (§11). |
| Security | `sandbox/*`, `security/*` | Seatbelt profiles, the egress proxy, host-execution surfaces, held-out guard ([SECURITY.md](SECURITY.md)). |
| Interfaces | `cli.ts`, `commands/*`, `acp/*`, `mcp/*`, `api/*` | CLI (the only surface for protected decisions); the shared command layer; the ACP front-end for T3; the MCP server for Claude Code sessions (no protected operation); the read-only dashboard API. |
| Runtime | `runtime/*` | launchd services, setup, T3 settings, autostart, and the `agent-v claude` session settings (sandbox, deny rules) |
| Accounting | `ledger.ts`, `metrics.ts`, `core/*` | Results ledger, per-task metrics, durable budgets, run provenance. |

## 4. Deployment

```mermaid
flowchart TB
  subgraph mac["macOS host: native processes (required)"]
    CLI["agent-v CLI / agent-v run<br/>Node 24.16.0"]
    ASV["Agent Server 1.63.1<br/>launchd user agent (uvx)"]
    JAIL["sandbox-exec jail per worker<br/>launcher.ts + pinned ACP adapter + Claude Code"]
    PRX["egress proxy (loopback)"]
    APIP["dashboard API :18002 (optional)"]
    T3P["T3 Code<br/>launchd user agent"]
    CCS["Claude Code session<br/>agent-v claude (sandboxed Bash,<br/>no file-edit tools)"]
    CNV["patched Agent Canvas (optional)"]
  end
  subgraph docker["Docker Compose (optional)"]
    WEB["website: nginx, 127.0.0.1:8080<br/>read-only, no capabilities"]
  end
  CLI --> ASV --> JAIL --> PRX
  T3P --> CLI
  CCS -- "agent-v mcp" --> CLI
  CNV --> APIP --> CLI
```

**Why the runtime is native.**
- **Worker isolation is macOS Seatbelt** (`src/sandbox/sandbox.ts`); no other provider exists, and on another OS the Supervisor fails closed.
- **Task locks use BSD `O_EXLOCK`** (`src/util/lock.ts`).
- **The Agent Server spawns the jailed worker command.** Inside a Linux container that command could not be jailed, so containerising the Agent Server or the Supervisor would weaken isolation, and the Supervisor would refuse it.
- **Docker Compose serves only the static website** and documentation. See [DEPLOYMENT.md](DEPLOYMENT.md).

## 5. End-to-end engineering flow

```mermaid
flowchart TD
  A[Task text + project] --> B[Workspace provisioned from a clean baseline]
  B --> C[Repository facts + memory retrieval]
  C --> D{Clarifying}
  D -- ASK_USER --> Q[Questions → engineer answers<br/>answers become requirements]
  Q --> D
  D -- PROPOSE_PLAN --> P[Plan: approach, criteria per requirement,<br/>touch set, proposed changes, memory cited]
  P --> V{Plan policy}
  V -- refused --> D
  V -- ok --> AP[[Engineer approves plan vN<br/>or rejects with a correction]]
  AP -- reject --> D
  AP -- approve --> X[Executing]
  X -- DELEGATE / CONTINUE_SESSION --> WK[Jailed worker edits the workspace]
  WK --> VR[RUN_VERIFICATION: jailed, bound to the exact candidate]
  VR --> RV[REQUEST_REVIEW: independent read-only reviewer]
  RV --> G{Completion gate}
  G -- "rejected: structured problems" --> X
  G -- passed --> RR[ReadyForReview]
  RR --> AC[[Engineer accepts artifact by SHA-256<br/>or requests changes]]
  AC -- changes --> X
  AC -- accept --> DL[Inspected delivery into the working tree]
  DL --> EP[Episode + optional learning candidates]
```

## 6. Task lifecycle

```mermaid
stateDiagram-v2
  [*] --> Clarifying
  Clarifying --> Waiting: questions
  Waiting --> Clarifying: answered
  Clarifying --> AwaitingApproval: plan proposed
  AwaitingApproval --> Clarifying: rejected
  AwaitingApproval --> Executing: approved
  Executing --> AwaitingApproval: plan revision
  Executing --> Waiting: escalation / quota / uncertain instruction
  Waiting --> Executing: resume / resolve
  Executing --> Suspended: foreign activity on the worker
  Suspended --> Executing: acknowledged
  Executing --> ReadyForReview: gate passed
  ReadyForReview --> Executing: change request
  ReadyForReview --> Done: artifact accepted, delivered, inspected
  Clarifying --> Cancelled
  Executing --> Cancelled
  Executing --> HandedOver: engineer takes the worker
  Done --> [*]
  Cancelled --> [*]
  HandedOver --> [*]
```

**Terminal modes are final** (`state.ts` `TERMINAL_MODES`). Retrying is a new task with provenance (`task retry`), which inherits requirements and decisions, never evidence. Every engineer command is checked against `lifecycle.ts` before it changes anything.

## 7. Workers and the Agent Server

```mermaid
sequenceDiagram
  participant S as Supervisor
  participant J as Task journal
  participant AS as Agent Server
  participant L as Launcher (jail)
  participant W as Claude Code worker
  S->>J: dispatch.planned (nonce, text)
  S->>AS: queue message [sv:nonce] (run=false)
  S->>J: dispatch.state SUBMITTING
  S->>AS: run conversation
  AS->>L: ACP command (sandbox-exec + launcher)
  L->>W: start or reload the ACP session in the jail
  W-->>L: edits workspace, tool calls
  S->>AS: snapshot (find nonce, events after it)
  AS-->>S: finished / error / still running
  S->>J: dispatch.state COMPLETED (or FAILED, UNCERTAIN)
  Note over S,J: An instruction whose outcome cannot be established<br/>becomes UNCERTAIN and waits for the engineer:<br/>it is never resent automatically.
```

**What workers can reach:**
- **Write access:** their task workspace and a private directory only.
- **Network:** only the egress proxy, which allows the provider's API host.
- **Credentials, homes, other workspaces and held-out roots:** never readable.

**What the Supervisor does around them:**
- **Process sweeping:** it tracks every worker process tree and sweeps it before verification and at retirement.
- **Foreign activity:** typing into a supervised worker conversation suspends the task, so there is no silent competition.

## 8. Context engineering

`context/assembler.ts` builds a pack for the Reasoner's *current* decision: planning, implementation, verification, completion or recovery.
- **Mandatory, never truncated:**
  - the task and its requirements;
  - approved criteria and decisions;
  - open findings;
  - binding memory and policies;
  - the last policy rejection.

  If mandatory content would exceed the hard limit, the Reasoner is **not called** and the task escalates. Nothing is cut silently.
- **Optional, in priority order, within a budget:**
  - verified repository facts;
  - the last worker message, labelled as a claim;
  - verification evidence and the evidence catalogue;
  - review results and investigation answers;
  - knowledge and precedent memory;
  - in experiment homes only, candidate skill artifacts.
- **Untrusted text is fenced** (worker output, repository text, memory text), so it cannot impersonate instructions.
- **Every pack is logged** with its sections and sizes for inspection.

## 9. Harness engineering

**The harness is what makes a stochastic worker safe to supervise:**
- **The jail:** a Seatbelt profile generated per worker (`worker/jail.ts`, `sandbox/sandbox.ts`):
  - default-deny reads under `$HOME`;
  - writes only to the workspace and private dirs;
  - no network except the proxy;
  - no signals outside the sandbox;
  - always-denied credential and Supervisor-state paths.
- **The launcher/ACP relay** (`worker/launcher.ts`): the only process the Agent Server starts. It verifies the pinned adapter, applies the jail, tracks process trees, records the worker's reported model, and reloads ACP sessions after restarts.
- **The egress proxy** (`sandbox/egress-proxy.ts`): deny by default, a per-project allowlist, and every decision logged.
- **Host-execution surfaces** (`security/surfaces.ts`): repository files that tools outside the jail would execute (hooks, editor and CI configuration, …) are classified. Changes to them block delivery or need explicit acknowledgement.
- **Provenance** (`core/provenance.ts`): every run records the source digest, Agent Server version, models observed, runtime and dependencies. "unknown" means not observable, never assumed.

## 10. Loop engineering

**The supervisory loop** (`supervisor.ts` `run`) repeats:
1. Assemble context.
2. Ask the Reasoner for one action.
3. Validate it with policy.
4. Execute it through a journaled intent.
5. Observe the result.

**What bounds it:**
- **Durable budgets** (`core/budget.ts`): Reasoner calls, worker turns, verification runs, worker launches, active time, lifetime. They are derived from journal timestamps, so a restart cannot reset them.
- **Structured gate rejections** (`evidence/gate.ts`) tell the Reasoner exactly what is missing. Examples: `TESTS_NOT_EXECUTED`, `TEST_NOT_NEW_OR_CHANGED`, `REVIEW_SCOPE_MISMATCH`, `FINDING_OPEN`.
- **A repeated identical rejection escalates** instead of looping.
- **Quota awareness:** when the subscription window is nearly used, the task waits.
- **Retries inherit** what they must (`core/retry.ts`): requirements and decisions, not evidence.

## 11. Whole-project orchestration

**A project** is a validated JSON spec (`project/spec.ts`):
- requirements, each covered by a node;
- architectural constraints, passed to every node task;
- nodes with dependencies and a **boundary** (allowed paths);
- acceptance **suites per requirement**;
- a dedicated integration branch.

```mermaid
flowchart LR
  SPEC[Project spec<br/>requirements · constraints · nodes · suites] --> DAG
  subgraph DAG[Dependency graph]
    N1[N1 Domain] --> N2[N2 Create & read] --> N3[N3 List]
  end
  DAG --> SCH[Sequential scheduler<br/>project journal]
  SCH --> T[Node = ordinary Supervisor task<br/>engineer approves plan, accepts artifact]
  T --> ACC{Project acceptance<br/>suites for requirements implemented so far,<br/>run in the jail on the exact tree}
  ACC -- fail --> REV[Checkout restored exactly;<br/>episode invalidated; node failed;<br/>dependents blocked; engineer may retry]
  ACC -- pass --> INT[Integration commit<br/>compare-and-swap on the dedicated branch]
  INT --> SCH
```

**How it runs:**
- **Scheduling** (`project/orchestrator.ts`) is sequential and dependency-aware. A failed node blocks only its dependents.
- **Task ids are deterministic** per (project, node, attempt) and requested write-ahead, so a restart never creates a second task.
- **Integration** (`project/integration.ts`) happens only in a new disposable repository created by greenfield init. That repository has no `main` and no remote, carries the Supervisor's marker, and its only branch is the integration branch.
- **What integration checks:**
  - baseline consistency;
  - artifact hash;
  - that the checkout equals head plus artifact, computed with throwaway indexes;
  - that changes stay within the node's boundary.
- **The commit:** a compare-and-swap `update-ref` with no hooks.
- **Interrupted integrations** are inspected, never guessed.

**V1 scope:** sequential nodes, Java/Maven, disposable greenfield repositories. No parallel nodes, and no integration into existing repositories.

## 12. Memory and learning

There are four memory systems:
- **Semantic:** facts and knowledge.
- **Episodic:** journals and verified episodes.
- **Procedural:** procedures, conventions, policies and candidate skills.
- **Working:** task state and the context pack.

They have explicit scope, authority and applicability. Two learning mechanisms build on them:
- **experiential learning** from real work;
- **self-organized experimental learning** in isolated experiments.

See [MEMORY.md](MEMORY.md) and [LEARNING.md](LEARNING.md).

## 13. Independent evaluation

```mermaid
flowchart LR
  subgraph In["Inside the system"]
    GATE[Completion gate<br/>verification · test analysis · review · findings]
    LED[Results ledger<br/>interventions · post-gate signals · integration status]
    CLS[Classification<br/>agent proposes · engineer confirms]
  end
  subgraph Out["Held out (never readable by workers or learners)"]
    JUDGE[Judge set<br/>hidden oracles · curated mutants · regression tasks]
    BENCH[Reviewer benchmark<br/>planted defects · clean controls]
  end
  GATE --> LED --> CLS
  ARMS[Arms: no learning · prescribed · self-organized] --> JUDGE
  JUDGE --> REP[Per-arm report<br/>correctness near/far · regression · mutants killed ·<br/>human intervention · resources · model comparability]
```

**Passing tests is not enough:**
- **The gate requires** new or changed tests for behaviour changes, executed in the exact candidate, with assertions and no weakening, and confirmed by an independent reviewer.
- **The evaluation instruments** are held out by machine configuration ([SECURITY.md](SECURITY.md)) and frozen by digest:
  - hidden oracle tests;
  - mutation catalogues;
  - a reviewer benchmark;
  - a judge set.
- **What it measures:** correctness, test effectiveness (mutants killed), reviewer effectiveness, regression, and generalization.
- **Comparability:** arms count as comparable only when every run reported real model identities that agree.

## 14. Human authority and trust boundaries

```mermaid
flowchart TB
  subgraph Human["Engineer (CLI only)"]
    D1[approve / reject plan vN]
    D2[answer questions]
    D3[accept artifact SHA-256]
    D4[classify observations]
    D5[learn accept / reject]
    D6[dismiss findings with disposition]
  end
  subgraph Deterministic["Deterministic code"]
    POL[Policy] --- GT[Gate] --- DEL[Inspected delivery] --- MEMR[Memory rules]
  end
  subgraph Models["Models (untrusted proposals)"]
    RE[Reasoner] --- WO[Workers] --- RVW[Reviewer] --- LRN[Experimental learner]
  end
  Models -- "proposals, claims, artifacts" --> Deterministic
  Human -- "decisions bound to exact content" --> Deterministic
  Deterministic -- "never accepts a model's word for a decision" --> Models
```

**Model output never becomes a decision.** Experiments use a mechanical stand-in for plan approval only, inside disposable experiment homes. It is recorded as `harness`, never as the engineer. See [SECURITY.md](SECURITY.md).

## 15. Recovery and failure handling

```mermaid
flowchart TD
  CR[Crash or restart] --> RJ[Replay journals<br/>CRC-checked; torn tails repaired]
  RJ --> DI{In-flight dispatch?}
  DI -- "server shows nonce" --> RC[Reconcile from server evidence]
  DI -- "cannot establish" --> UN[UNCERTAIN → engineer decides<br/>rerun or abandon]
  RJ --> DV{Delivery applying?}
  DV --> INS[Inspect checkout:<br/>applied / not applied / uncertain]
  INS -- uncertain --> STOP[Stop; never re-apply]
  RJ --> MEM[Memory op log: apply unapplied ops]
  RJ --> PJ{Project integration started?}
  PJ --> BR[Inspect branch: committed / redo safely / uncertain]
  RJ --> EX{Experiment interrupted?}
  EX --> SW[Sweep its home; broker halts until an operator clears it]
```

**One rule throughout: when the system cannot establish what happened, it stops and asks. It never repeats work blindly.**

## 16. Trade-offs

- **macOS Seatbelt instead of containers:** strong, inspectable isolation for local workers, at the cost of a macOS-only runtime.
- **Lexical, explainable retrieval instead of embeddings (managed memory; native memory also uses local semantic vectors):** every inclusion and exclusion is explainable, at the cost of missing paraphrases.
- **Sequential project scheduling:** simpler integration and recovery, at the cost of throughput.
- **Engineer decisions bound to exact content:** more steps for the engineer, but no decision can be replayed onto different content.
- **Candidates instead of automatic learning:** slower knowledge growth, but nothing becomes authoritative without the engineer.

## 17. Limitations

- **Runtime:** macOS only; workers use Claude Code. Projects, verification adapters and test analysis are Java/Maven first.
- **Not validated with live models:**
  - integrated V1 live evaluation;
  - live learning effectiveness;
  - live whole-project runs.

  Earlier live task execution was limited. See [V1-READINESS-REPORT.md](V1-READINESS-REPORT.md).
- **No parallel project nodes**, and no integration into existing repositories.

## 18. Extending the system

- **A new verification adapter:** `evidence/tests.ts` (test identity and assertion idioms) and project `verify` commands.
- **A new worker engine:** an `EngineSpec` in `orchestration/runtime.ts` plus a jailed launcher path. It must keep the jail and the egress proxy.
- **A new sandbox provider (for example Linux):** implement `SandboxProvider` in `sandbox/sandbox.ts`, plus `util/lock.ts` with `flock(2)`. It must pass the same boundary self-test before workers may run.
- **New memory kinds or learning signals:** `memory.ts` and `learning/extract.ts`. Keep the authority rules: models propose, engineers confirm.

See [DEVELOPMENT.md](DEVELOPMENT.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).
