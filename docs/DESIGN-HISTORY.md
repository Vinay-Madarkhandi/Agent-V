# Design history

This is a sanitized account of how the architecture came to be: the decisions, the alternatives we rejected and the mistakes we learned from. **It is a summary, not a log.** Private task records, transcripts and evaluation material are not published.

## Motivation

**We wanted to stop managing coding agents by hand,** not to produce more code faster. A capable agent still needs someone to:
- restate context;
- check its claims;
- rerun the tests;
- remember last week's correction;
- notice that "done" is not done.

**That person was the bottleneck,** and also the only place where experience accumulated.

**The goal:** a system that does that supervisory work, learns from it, and leaves the engineer only the decisions an engineer must own:
> Eliminate yourself from the execution loop while keeping yourself in the accountability and decision-making loop.

## How the architecture evolved

**1. Feasibility first.** Before building anything, small spikes tested the assumptions everything else would rest on:
- worker sessions could be resumed across restarts;
- a macOS Seatbelt profile could confine a real Claude Code worker (writes, reads under `$HOME`, network) without breaking it;
- a deny-by-default egress proxy could sit between the worker and the network;
- a delivery could be applied and verified exactly.

The OpenHands Agent Server was chosen to host worker conversations (REST plus an ACP bridge), so we did not have to build one.

**2. A Master Supervisor, not a smarter agent.**
- **The core decision:** separate *proposing* from *deciding*. A Reasoner proposes one action at a time; deterministic policy decides whether it may run; a completion gate decides whether work is done.
- **Alternatives considered and rejected:** letting the worker manage its own completion; a hierarchy of agents supervising agents; a general workflow engine. Each put a model's word, or a second engine, where we needed an auditable rule.
- **A second worker engine** was explored and dropped, to keep one well-understood harness.

**3. Journals and recovery.** Every state change became a journal event, with pure reducers, and every external effect a write-ahead intent. This made it possible to state, for every crash point, exactly what happens on restart:
- instructions are reconciled from server evidence;
- deliveries are inspected;
- uncertain outcomes wait for the engineer.

**4. Audits and remediation.** Before any broad use, we audited the first implementation for security, reliability, evidence and memory, then fixed what the audits found in phases. Results:
- workspace isolation per task, with no edits in the engineer's checkout;
- delivery of the exact verified artifact by hash;
- host-execution surfaces;
- structured gate rejections;
- requirements and criteria with revisions;
- independent review with coverage;
- explainable memory retrieval;
- context budgets that never truncate mandatory content.

**5. Interfaces without new authority.**
- **A read-only dashboard** over the Supervisor's own records.
- **A conversational front-end for T3 Code over ACP.** It translates conversation into the same command layer the CLI uses. Decisions stay bound to exact content and default to the CLI, because a chat client cannot prove who answered.

**6. Measure before learning.** A results ledger, run provenance and independent evaluation came before any learning:
- held-out evaluation packs with hidden tests;
- mutation testing with PIT and curated semantic mutants;
- a reviewer benchmark with planted defects and clean controls.

**Mutation testing showed that our first hidden suites were weaker than they looked**, which led to a versioned evaluation extension instead of silent edits.

**7. Learning from experience.** Learning v1 turns only the engineer's decisions and confirmed observations into *candidates*. Every other signal is withheld, with its reason. Repeated lessons consolidate deterministically, and transfer across projects is default-deny.

**8. Whole projects.** A project became a spec and a dependency graph of ordinary tasks. Project acceptance suites are scoped per requirement, and integration is controlled: only into a dedicated branch of a new disposable repository.

**9. Learning how to learn.** Informed by research on self-organized self-improvement (Sundaram, Sancaktar and Isola, 2026), we built the smallest controlled extension:
- a jailed learner;
- a broker as its only channel;
- self-written challenges with mechanical validation;
- versioned candidate skills;
- an independent judge that compares no-learning, prescribed and self-organized arms.

**10. V1 closure.** We stopped adding architecture and prepared to *use and evaluate* the system.

**About tags in the code.** Source comments carry short traceability tags from these audits and decisions, such as `SEC-05`, `REL-01` or `D2`. They identify the finding or decision that motivated the code; the private audit documents themselves are not published.

## Things we chose not to build

- **A vector database or embeddings for memory.** Managed memory uses lexical retrieval with explicit applicability, which is explainable (native memory later added local semantic vectors); we add semantic retrieval only if real misses justify it.
- **Message brokers, databases or a second orchestrator.** Append-only journals plus file locks cover a single-engineer, local system.
- **A permanent multi-agent hierarchy.** Roles are worker sessions (implementer, reviewer, investigator, learner) under one supervisor.
- **Containers as the sandbox.** A Linux container is not equivalent to the per-worker Seatbelt jail for this threat model.
- **Automatic promotion of learned knowledge.** It would let a coincidence become a rule.

## Mistakes and what they taught us

| What went wrong | Lesson |
|---|---|
| A project-wide acceptance suite was run before each node's integration, and could never pass before the last node. | Scope acceptance by requirement. Earlier suites keep running, which is exactly how a later regression is caught. |
| Greenfield initialization first committed the skeleton to `main`. | "No commits to main" is enforced by construction: the disposable repository has no `main`. |
| A task accepted on its own but refused by project acceptance still left a "delivered" episode, and still counted as a success in usage statistics. | Integration outcome is a separate fact. Invalidate the episode, record the refusal, and never count it as success. |
| A worker sweep reported "quiescent" because it looked for process records in the wrong place. | Enumerate every place a worker can be recorded, and treat "nothing tracked" with suspicion. |
| "Unknown" model identities on both sides of a comparison would have matched. | Unknown never matches. A partially identified comparison is not comparable. |
| An integration test run failed with timeouts. | The machine had slept with its lid closed. Check the environment (power logs) before suspecting the code, and run long suites with the machine kept awake. |
| A canonical-path comparison missed paths that did not exist yet under a symlinked directory (`/tmp` → `/private/tmp`). | Canonicalize the longest existing ancestor. Boundary checks must fail closed on edge cases. |
| One of our own practice challenges had a planted defect its oracle could not see. | Validate test material mechanically, including our own. |
| A dismissal of a review finding was about to be treated as evidence that the reviewer was wrong. | Record *why* a finding was dismissed (false positive, changed requirement, preference, trade-off, accepted risk). Only a false positive says anything about the reviewer. |

## Where it stands

**Done:**
- The V1 architecture is complete.
- The deterministic and zero-quota validation is extensive: 412 tests in the private baseline.
- Whole-project orchestration is validated with replay workers, and experimental learning with scripted learners.
- Live task execution has been exercised, but only to a limited extent.

**Pending:**
- An integrated live evaluation of V1.
- Any demonstration that learning improves engineering outcomes.

See [V1-READINESS-REPORT.md](V1-READINESS-REPORT.md).
