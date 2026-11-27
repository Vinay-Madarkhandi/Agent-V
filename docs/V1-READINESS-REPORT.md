# V1 readiness report

**Status:** the V1 architecture is complete and ready to be *used and evaluated*. Everything validated so far is **deterministic and uses zero model quota**. Nothing in this report shows that the system engineers well, learns or improves; only live evaluation can show that.

| Claim | Status |
|---|---|
| V1 architectural implementation | **Complete** |
| Regression baseline of the original (private) V1 implementation | **412/412** tests passing (`SUPERVISOR_IT=1`, 39 files) |
| Regression in this public release | The same suite, with the adaptations for portable configuration listed in [DEVELOPMENT.md](DEVELOPMENT.md#regression-baseline) |
| Whole-project orchestration | Validated end to end with **replay workers** (scripted, zero quota) and the real Supervisor, sandbox and Maven |
| Experimental learning mechanisms | Validated with **scripted learners** in the real jail |
| Live task execution | **Limited**, earlier in development |
| Integrated V1 live evaluation | **Pending** |
| Live Trial 1 (the first planned live trial) | **Deferred, not passed** |
| Genuine autonomous learning improvement | **Not yet demonstrated** |
| Runtime platform | macOS only; Linux/container support is future work |

**No productivity claims.** We make no claim that the system is faster, cheaper or better than working with an agent directly. That is what the live evaluation is for.

## Capability audit

Legend:
- **implemented:** in the source;
- **validated:** deterministic tests and zero-quota integration;
- **unproven:** needs live evidence.

| Capability | Implemented | Validated | Unproven |
|---|---|---|---|
| **Semantic memory** | Verified repository facts from the git object database (`grounding/repo-facts.ts`). Knowledge records with scope, authority and applicability (`memory.ts`). Lexical BM25 retrieval with applicability, conflict and staleness rules (`memory/retrieval.ts`). | Ranking, scope isolation, conflict reporting, staleness conditions | Whether lexical retrieval surfaces the right knowledge on real tasks. It misses paraphrases. |
| **Episodic memory** | CRC-checked append-only task journals. Verified episodes only from inspected deliveries, invalidated when a project refuses the artifact. | Construction, compaction, invalidation | Whether precedents help the Reasoner |
| **Procedural memory** | Engineer-approved procedures, conventions and policies. Procedure candidates from repeated gate codes. Candidate skill bundles, in experiment homes only. | Extraction, consolidation, acceptance rules, transfer policy, bundle isolation | Whether any procedure or skill changes outcomes |
| **Working memory** | Durable task state reduced from the journal. Task-scoped memory. The worker's ACP session. | Recovery at every write-ahead step, schema versioning | — |
| **Context engineering** | Purpose-specific packs. Mandatory content is never truncated (an overflow escalates). Prioritized optional sections. Fenced untrusted text. | Budgets, priorities, overflow refusal, fencing | Pack quality and cost with the live Reasoner |
| **Harness engineering** | Seatbelt jail per worker. Egress proxy. Read denials. Process sweeper. Sealed, pinned ACP adapter. Host-surface protection. Run provenance. | 32-probe sandbox self-test, held-out denial probes, worker retirement tests | Long live runs: adapter or CLI drift, rate limits |
| **Loop engineering** | Model proposes, policy decides. Write-ahead dispatch with nonce reconciliation. Completion gate with structured rejections. Verification bound to the exact candidate. Independent review. Durable budgets. | Scenario integration tests, recovery at every crash point, uncertain-dispatch handling | How often live tasks converge without the engineer, and at what cost |
| **Whole-project orchestration** | Spec and dependency graph. Project journal. Sequential scheduler. Acceptance suites per requirement. Disposable greenfield repository. Exact-artifact integration with compare-and-swap. | Unit tests with real git; an end-to-end replay integration test | Live node planning and implementation on a real project |
| **Experiential learning** | Candidates only, from engineer decisions and confirmed observations. Usage recorded as associations. Contradictions. Deterministic consolidation. Default-deny transfer. Evidence-triggered reconsideration. | Synthetic-journal suite | That accepted lessons improve later tasks |
| **Self-organized experimental learning** | Broker. Mechanically validated challenges. Jailed learner. Versioned candidate bundles. Fail-closed sweep. Independent judge. Prescribed comparator. Frozen comparator configuration. | Scripted learner end to end in the real jail; boundary probes; recovery; comparability rules | **All learning effectiveness** |
| **Evaluation intelligence** | Completion gate. Evidence catalogue. Observation classification. Results ledger. Support for held-out packs, mutation testing, a reviewer benchmark and a judge. | Mechanical validation of each instrument | No instrument has yet been run against live Supervisor output |

**Out of scope by decision:**
- parallel project nodes;
- integration into existing repositories;
- embedding-based retrieval, which is an option to consider only once live misses are observed.

## Evaluation instruments

**What was built and validated, privately:**
- held-out evaluation packs with hidden oracle tests;
- a mutation-testing extension (PIT plus curated semantic mutants);
- a reviewer benchmark with planted defects and clean controls;
- a judge set for the learning comparison;
- a practice set for the prescribed learning arm.

**They are not published.** Publishing held-out material would make it useless for evaluation. The public repository contains only the mechanisms that use them, and a synthetic example challenge (`examples/challenge-clamp/`).

## Planned live evaluation, in order (not executed)

| # | Milestone | Purpose |
|---|---|---|
| 1 | **Live Trial 1**: one supervised task on a held-out pack | The first measurement of the real Supervisor on real work |
| 2 | **Reviewer-benchmark pilot** | Calibrate the reviewer before anything learns from reviews |
| 3 | **Self-organized learning pilot** | Does a live learner write valid, non-trivial challenges? What does an experiment cost? |
| 4 | **No-learning baseline on the judge** | Saturation check and baseline |
| 5 | **Three-way comparison** (no learning, prescribed, self-organized; several seeds) | Does learning help, and which kind? |
| 6 | **A real greenfield project** | Whole-project orchestration with live planning and implementation |

Each milestone uses model quota and needs an explicit decision to run. See [V1-OPERATING-GUIDE.md](V1-OPERATING-GUIDE.md).
