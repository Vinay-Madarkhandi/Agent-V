# V1 operating guide

**This guide covers day-to-day use:**
- a supervised task;
- the decisions you make;
- memory and learning;
- whole projects;
- evaluation runs.

Setup and services are in [DEPLOYMENT.md](DEPLOYMENT.md).

**Every live command uses model quota** (`run`, `orchestrate step`, `experiment session|prescribed|judge`). The zero-quota demo (`examples/zero-quota-demo/`) shows the same flow with scripted models.

**Two surfaces, one engine:**
- **T3 Code in the browser:** describe work, follow progress, return to conversations.
- **The `agent-v` command:** administration, registration and the protected decisions.

The background services (`agent-v start`) keep running when you close the terminal or the browser. The data location is `~/.agent-v` unless you chose another (`AGENT_V_HOME`). Long runs on battery: keep the Mac awake (`caffeinate -ims`), because a closed lid on battery suspends work.

| Operation | T3 (browser) | `agent-v` (terminal) |
|---|---|---|
| Describe a task, choose its registered project | ✓ | `agent-v task new` |
| Follow progress, see the plan, see what waits | ✓ (`/status`, `/decide`) | `agent-v status <task>` · `report` · `metrics` |
| Answer questions, approve/reject plans, accept artifacts | shows the exact command | ✓ (protected decisions) |
| Request changes, cancel | shows the exact command | ✓ |
| Register repositories, organizations | | ✓ |
| Whole-project orchestration | | ✓ (`agent-v orchestrate …`) |
| Memory and learning | | ✓ (`agent-v memory …`, `learn …`) |
| Services, health, logs, autostart | | ✓ |

## 1. Register a project

```bash
agent-v project add /path/to/repo --kind personal --verify "mvn -q -B test" --reports target/surefire-reports \
  [--egress repo.maven.apache.org] [--forbid "pom.xml"] [--test-glob "src/test/**/*.java"] [--maven-tail]
agent-v project list
```

**Things to know:**
- **A repository needs at least one commit:** tasks start from a baseline commit. For a new project: `git init && git commit --allow-empty -m "initial commit"`.
- **Your checkout is never edited during a task.** Each task works in its own isolated workspace. Only an accepted artifact is delivered, and only into your working tree.
- **Organizations:** `org add <id> <remotePattern>…` maps repositories to an organization scope for memory. Without a mapping, nothing is organization-scoped.

## 2. A supervised task

```bash
agent-v task new <project> "Add GET /api/version" --description "Return the build version as JSON" [--constraint "…"]
agent-v run <task>            # drives the task until it needs you
agent-v status <task>         # mode, requirements, plan vN, questions, findings, evidence, next decision
```

**What `run` stops for:**

| `status` shows | Your decision |
|---|---|
| Open questions | `answer <task> <questionId> "<text>" [--remember case\|default\|rule]` |
| Plan vN awaiting approval | `approve <task> --plan N`, or `reject <task> "<correction>" --plan N`. A newer plan is never approved by an older number. |
| ReadyForReview | `patch <task>` (inspect the artifact and manifest), then `accept <task> --artifact <sha256>`, or `changes <task> "<request>"` |
| A blocking review finding you disagree with | `finding <task> <BF-n> --dismiss "<reason>" --as false-positive\|changed-requirement\|preference\|accepted-trade-off\|risk-accepted` |
| Waiting (escalation, quota, Agent Server unreachable) | Address the cause, then `resume <task>` |
| An uncertain instruction | `resolve <task> <instructionId> --rerun\|--abandon` |
| Host-execution surface changed | Read the manifest; `accept … --acknowledge-sensitive` only if you mean it |

**Other commands:**
- `budget <task> <field> <value> "<reason>"`: raise a budget (never lower).
- `cancel <task>`.
- `handover <task>`: take over the worker conversation yourself. This is final.
- `task retry <task>`: start a new task with provenance.
- `workspace remove <task>`.
- `report <task>`, `metrics <task>`, `ledger [--project ID]`: what happened, at what cost, with which interventions.

## 3. Memory

```bash
agent-v memory list --project <project>      # active records, scope, authority, generality
agent-v memory show <id>
agent-v remember <task> "<lesson>" --generality default --applies-when "<condition>"
agent-v memory invalidate <id> "<reason>"
```

**What binds a future plan:** only your own defaults and rules. The plan must cite them or justify why not. See [MEMORY.md](MEMORY.md).

## 4. Learning

**Learning V1 is for evaluation.** It is off in the default home. It runs only in a separate home configured as a disposable evaluation environment (add `"autoExtract": true` for extraction at task completion):

```json
"learning": { "environment": "disposable-evaluation" }
```

**In such a home,** `learn sweep` extracts candidates from finished tasks for review:

```bash
agent-v learn sweep && agent-v learn queue
agent-v learn show <id>
agent-v learn accept <id> --reason "<why>" [--applies-when "<condition>"]   # or: learn reject <id> "<reason>"
agent-v learn reconsider --project <project>
```

**Classifying observations.** An agent's classification is only a proposal; yours is binding:
- `classify propose …`: an agent's proposal.
- `classify confirm …`: your classification.

See [LEARNING.md](LEARNING.md).

## 5. A whole project (greenfield, disposable)

```bash
agent-v orchestrate init --spec examples/project-spec.json --greenfield ~/scratch/notes   # a NEW repository
agent-v project add ~/scratch/notes --kind personal --verify "mvn -q -B test" --reports target/surefire-reports --id notes-repo
agent-v orchestrate create --spec examples/project-spec.json
agent-v orchestrate step <projectId>    # advances one node: you approve its plan and accept its artifact as for any task
agent-v orchestrate status <projectId>
agent-v orchestrate retry <projectId> <node> "<reason>"
```

**How integration works:**
- **Where:** only into the dedicated integration branch of the repository `orchestrate init` created. That repository has no `main` and no remote.
- **Gate:** after project acceptance (the suites for the requirements implemented so far) passes.

**If acceptance fails:**
- your checkout is restored exactly;
- the node fails and its dependents are blocked;
- you decide whether to retry.

## 6. Evaluation and learning experiments

**Never run these in the home you use for real work.** Use a dedicated operator home, a dedicated Agent Server (`scripts/agent-server.sh <state-dir> <port>`) and held-out roots configured on the machine ([SECURITY.md](SECURITY.md)).

**A frozen comparator file pins:**
- models, per-task budgets and experiment budgets;
- the practice set digests;
- the judge digest.

**The CLI refuses to run if anything drifts.**

```bash
agent-v experiment session    --config <comparator.json> --root <broker-root> --workspace <learner-ws>
agent-v experiment prescribed --config <comparator.json> --root <root>
agent-v experiment judge      --config <comparator.json> --root <judge-root> --arm A0=none --arm A1=<root>:<sha> --arm A2=<root>:<sha>
agent-v experiment bundles    --root <root>
```

**Reading a judge report:**
- **Per arm:** correctness (near and far), regression, mutants killed, needs-human, resources.
- **If `comparable` is false,** read `comparability`: unknown or different models void the comparison.
- **Small differences on a small judge set are inconclusive.**

## 7. Termination and recovery

| Situation | What to do |
|---|---|
| Stop a task run | Ctrl-C. State is journaled; `run` again continues safely. |
| Crash or power loss | Run the same command again. In-flight instructions are reconciled from the Agent Server; anything that cannot be established becomes an uncertain instruction for you to resolve. |
| Interrupted delivery | `accept` again. The checkout is inspected (applied, not applied or uncertain) and never re-applied blindly. |
| Stop an experiment session | Ctrl-C, then `experiment sweep --root <root> --experiment <id>` until it reports `quiescent: true` |
| Broker **HALTED** | Sweep. Check that the Agent Server has no running conversation for that home. Then `experiment clear --root <root> --workspace <ws> --reason "<what you checked>"`. |
| Stop or restart services | `agent-v stop` · `agent-v restart` (task state is journaled; nothing resumes on its own) |

## 8. What never happens

- No model output approves a plan, accepts an artifact, dismisses a finding, or promotes knowledge.
- Learned candidates and skill bundles are never promoted into memory without `learn accept`.
- Experiments and learning never run in the default home or in a home that is not opted in.
- Nothing is committed to your own repositories (only to the integration branch of a disposable repository that `orchestrate init` created), and nothing is pushed.
