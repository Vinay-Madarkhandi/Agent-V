# Learning

There are two learning mechanisms. **Both produce candidates only**: nothing learned binds until the engineer accepts it.
- **Experiential learning** (`src/learning/`): learns from real engineering work.
- **Self-organized experimental learning** (`src/experiment/`): learns from self-generated experiments in isolation.

**Status.**
- Both mechanisms are implemented and validated deterministically: synthetic journals, scripted learners, replay workers.
- **Neither has been shown to improve engineering outcomes with live models.** That evaluation is pending ([V1-READINESS-REPORT.md](V1-READINESS-REPORT.md)).
- Learning is measured by outcomes on independent tasks, never by how much memory accumulates.

## 1. Experiential learning

```mermaid
flowchart LR
  W[Real task<br/>journal] --> X[Extraction<br/>learning/extract.ts]
  CL[Engineer-confirmed<br/>classifications] --> X
  X --> C[Candidates<br/>evidence · provenance · scope ·<br/>applicability · uncertainty]
  X --> WH[Withheld signals<br/>with reasons]
  X --> U[Usage observations<br/>associations only]
  C --> CO[Deterministic consolidation<br/>≥2 independent tasks]
  CO --> Q[Engineer queue<br/>learn queue]
  C --> Q
  Q -- accept --> M[Active memory]
  Q -- reject --> INV[Invalidated, sticky]
  M --> NEXT[Later tasks' working context]
  NEXT --> W
```

**What can become a candidate.** Only the engineer's decisions and observations the engineer confirmed:
- plan-rejection reasons;
- change requests before the gate;
- answers to material questions;
- post-gate change requests the engineer **confirmed** as a defect (an escaped-defect lesson) or as a preference;
- finding dismissals that carry the engineer's **disposition**:
  - `false-positive` gives a reviewer-calibration lesson;
  - `preference` and `accepted-trade-off` give contextual candidates;
  - `risk-accepted` gives a case-only decision, never generalized;
- a completion-gate code repeated within a task, which gives a procedure candidate. It uses Supervisor-authored text, never the model's words.

**What is withheld, always with its reason:**
- unclassified, agent-proposed-only, potential-defect or inconclusive observations;
- changed requirements (not evidence of a defect);
- dismissals without a disposition, or dismissed for a changed requirement (not evidence that the reviewer was wrong).

**Usage and outcomes.** For each record a task retrieved, applied or explicitly did not apply, the outcome is recorded as an **association**:
- accepted, cancelled, an escaped defect, cited by a rejected plan, or refused at project integration.

A successful task never proves that a memory caused it, and nothing is promoted or demoted for that reason.

**Contradictions and duplicates:**
- **Contradictions.** A candidate on the same subject as an active record, but saying something different, is recorded on both. It cannot be accepted silently: the engineer supersedes or narrows. The engineer's own words naming a record (in a rejection or a confirmed defect) count as contradictory evidence.
- **Duplicates.** A near-duplicate of existing knowledge becomes *support* for that record, not a copy.

**Consolidation** is deterministic merging, never a model summary. The same lesson from two or more independent tasks becomes one consolidated candidate citing all of them. Cross-project reuse follows the default-deny transfer policy in [MEMORY.md](MEMORY.md).

**Staleness is reconsideration, not expiry.** A record is listed for the engineer when checkable evidence says so:
- a technology version changed;
- a described file changed or disappeared;
- a newer engineer record contradicts it;
- contradictory evidence was recorded;
- a record it depends on was invalidated;
- its technologies left the project;
- repeated bad outcomes are associated with it.

A review date only prompts review. Age alone never invalidates a principle.

**Where it runs.**
- **Learning V1 is an evaluation feature.** Extraction runs only in a home explicitly opted in as a disposable evaluation environment (`"learning": {"environment": "disposable-evaluation"}` in its `config.json`). It never runs in the default home (`~/.agent-v`) or in a home that overlaps held-out material.
- **Automatic extraction** at task completion additionally needs `"autoExtract": true`.
- **Manual commands:**

  ```bash
  agent-v learn status | sweep | queue | show <id>
  agent-v learn accept <id> --reason "<why>" [--generality G] [--supersedes ID] [--statement S] [--applies-when A] [--scope profession:ID|user]
  agent-v learn reject <id> "<reason>"
  agent-v learn revise <id> --reason "<why>" [--statement S]
  agent-v learn reconsider --project ID
  agent-v finding <task> <BF-n> --dismiss "<reason>" --as false-positive|changed-requirement|preference|accepted-trade-off|risk-accepted
  ```

## 2. Self-organized experimental learning

**The research behind it.** This mechanism was informed by Sundaram, Sancaktar and Isola, *[Do LLM Agents Still Need to Be Told How to Self-Improve?](https://arxiv.org/abs/2611.23219)* (2026).
- **Their setup:** a frozen model (the *teacher*) improves another instance of itself (the *player*) only by editing text artifacts. It has four primitives (Read, Write, Bash, and a Gameplay tool that runs the player on games the teacher writes) and a fixed budget, and **no prescribed learning procedure**.
- **Their findings, in puzzle-game environments:**
  - newer model generations improved on held-out games, while older ones showed little or no improvement;
  - successful teachers A/B-tested their artifacts and chose tasks of intermediate difficulty;
  - awareness of the evaluation setting encouraged overfitting.
- **What the paper does not show:** it studies games. It does not establish effectiveness for software engineering, and neither do we.

**Our hypothesis, untested with live models:** a capable model, given a few controlled primitives and an independent judge, can organize its own improvement of *context artifacts* for engineering work. Model weights stay frozen; this is context optimization, not training.

```mermaid
flowchart TD
  OBJ[General engineering objective<br/>workspace README; no capability hints,<br/>no curriculum, no judge description] --> L
  subgraph Jail["Learner jail (writes only its workspace)"]
    L[Learner<br/>Claude Code session]
    CH[Self-written challenges<br/>repo · reference · hidden oracle · mutants]
    SK[skills/*.md<br/>candidate artifacts]
  end
  L --> CH
  L --> SK
  L -- "request files only" --> BR
  subgraph Trusted["Broker (trusted, outside the jail)"]
    BR[Experiment broker<br/>budgets · versions · journal]
    VAL[Mechanical validation<br/>base fails · reference passes · mutants killed]
    EXP[Experiment = real Supervisor task<br/>fresh disposable home · harness approves plans only]
    SC[Mechanical scoring<br/>oracle on the delivered candidate ·<br/>Supervisor tests vs planted mutants]
  end
  BR --> VAL --> EXP --> SC
  SC -- "objective results" --> L
  BR -- "frozen bundle" --> CAND[Versioned candidate bundle]
  CAND --> JUD[Independent judge<br/>held-out tasks, after learning ends]
  JUD --> CMP[Three-way comparison<br/>no learning · prescribed · self-organized]
```

**The primitives** are all requests to the broker (`experiment/broker.ts`). The learner never names a command, budget, home, model or repository outside its workspace.
- `validate`: a challenge must be well-formed. The base must fail its hidden oracle, the learner's reference must pass, and every planted mutant must be caught.
- `run --skills current|none|<sha>`: one ordinary Supervisor task on the challenge, in a fresh disposable home, with or without a skill bundle.
- `snapshot`: record the current skill files as a content-addressed version (Markdown only, size-capped).
- `status`: remaining budgets.

**What a run returns** (objective results):
- oracle pass or fail on the delivered candidate;
- how many planted mutants the **Supervisor's own tests** kill;
- whether those tests are valid on the reference;
- resources used;
- a redacted report.

**What stays protected, enforced by the sandbox and the broker rather than by prompt:**
- **Sandbox, source and benchmarks:**
  - the learner writes only its workspace;
  - the broker root, Supervisor homes, configuration, secrets and held-out roots are unreadable;
  - the Supervisor's source is readable but not writable.
- **Budgets and authority:**
  - budgets belong to the broker; request fields cannot change them;
  - the mechanical approval stand-in (`harness`) exists only in broker-created experiment homes, only approves plans, and can never accept or deliver.
- **What results can and can't change:**
  - skill bundles are text in context: they cannot alter the gate, verification or policy;
  - bundles stay candidates in the broker root; they never become memory without the engineer's `learn accept`;
  - judge material is never visible to a learner.
- **Interrupted experiments:**
  - a killed or crashed experiment is swept; workers not confirmed stopped halt the broker until an operator clears it;
  - an interrupted experiment is never re-run.

**The three-way comparison** (`experiment/judge.ts`, `experiment/prescribed.ts`, `experiment/comparator.ts`):

| Arm | What it is |
|---|---|
| A0 | The Supervisor with no learned artifacts |
| A1 | Prescribed learning: a fixed practice set, a fixed reflect-and-revise step per round, plus Learning v1 consolidation of repeated gate procedures |
| A2 | Self-organized learning: the learner session above |

- **What the arms share:** the same models, per-task budgets, experiment budget and judge, pinned by a frozen comparator file. The CLI refuses drift.
- **What the judge reports:** correctness (near and far tasks), regression, mutants killed, human intervention, resources, and model comparability (unknown identities never count as a match).
- **How to read it:** improvement on self-generated challenges is not evidence. Only the independent judge is.

**Commands** (live commands use model quota; never in the default home):
```bash
agent-v experiment session --config <comparator.json> --root <broker-root> --workspace <learner-workspace>
agent-v experiment prescribed --config <comparator.json> --root <root>
agent-v experiment judge --config <comparator.json> --root <judge-root> --arm A0=none --arm A2=<root>:<sha>
agent-v experiment bundles --root <root>
agent-v experiment sweep --root <root> --experiment <id>
agent-v experiment clear --root <root> --workspace <ws> --reason "<what you checked>"
```

A synthetic example challenge is in `examples/challenge-clamp/`.
