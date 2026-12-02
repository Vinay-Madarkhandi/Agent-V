# Memory

The Supervisor keeps four kinds of memory. **They are separate on purpose**: each has its own store, writer, authority and lifetime, so history is never mistaken for a rule and a model's claim never becomes knowledge on its own.

| System | Question it answers | Where it lives | Written by |
|---|---|---|---|
| **Semantic** | What is true? | Verified repository facts (`grounding/repo-facts.ts`, per task, digest-bound). Memory records of kind `domain`, `lesson`, `architecture`, `semantic` (`memory.ts`). | Fact discovery (deterministic); the engineer; learning candidates the engineer accepts |
| **Episodic** | What happened? | Task journals (`journal.ts`: complete, CRC-checked, append-only). **Episodes**: verified summaries of *delivered* work (`memory/consolidation.ts`). | The Supervisor, for every event. Episodes only after an inspected delivery. |
| **Procedural** | How is work done here? | Records of kind `procedure`, `convention`, `policy`, `correction`, `preference`, `decision`. In experiment homes only: candidate skill bundles. | The engineer; accepted learning candidates; experiments (candidates only) |
| **Working** | What matters right now? | The task's reduced state (`state.ts`). Task-scoped records (`task:<id>`). The context pack for the current decision (`context/assembler.ts`). | The Supervisor (journal reducer, assembler) |

```mermaid
flowchart LR
  subgraph Sem[Semantic]
    F[Repository facts<br/>git object DB at baseline]
    K[Knowledge records]
  end
  subgraph Epi[Episodic]
    J[Task journals]
    EP[Verified episodes]
  end
  subgraph Pro[Procedural]
    R[Rules · defaults · policies<br/>engineer-approved]
    C[Candidates<br/>never binding]
  end
  subgraph Work[Working]
    S[Task state]
    P[Context pack]
  end
  F --> P
  K -- retrieval --> P
  EP -- precedents --> P
  R -- binding --> P
  J --> S --> P
  J -- "extraction<br/>(opt-in)" --> C
  C -- "engineer accepts" --> R
  C -- "engineer accepts" --> K
  J -- "inspected delivery" --> EP
```

## Records: scope, authority, applicability

**Each record** (`memory.ts` `MemoryRecord`) is a Markdown file with JSON frontmatter under `memory/<scope>/`. Every change is first written to a write-ahead op log (`memory/ops.jsonl`), so a crash can never leave two contradicting active records.

- **Scope**, most general to most specific:
  - `user` (personal);
  - `profession:<id>`;
  - `org:<id>`, visible only to that organization's projects;
  - `project:<id>`;
  - `task:<id>`.

  Nothing is widened automatically.
- **Authority:**
  - `user-stated` and `user-confirmed` can **bind**;
  - `verified` and `inferred` are knowledge or precedent, never rules;
  - `agent-claimed` is a candidate only.
- **Generality:** `case` (a precedent), `default`, or `rule`. Only engineer-authority defaults and rules bind.
- **Applicability:** these decide where a binding record applies:
  - `technologies`;
  - `appliesWhen` and `notWhen`;
  - conditions (versions, dependencies, basis files, review dates).

  Lexical relevance never decides it.
- **Lifecycle:** `candidate` → `active` → `superseded` or `invalidated`. Supersession creates a new record and keeps the old one as history. Nothing is edited in place.

## Retrieval

**`memory/retrieval.ts` is deterministic and explainable.** This section covers managed memory, which uses no embeddings and no extra model. Native folder memory differs: it adds local semantic vectors alongside FTS5 (see [NATIVE.md](NATIVE.md)).

Managed retrieval works as follows:

1. **Candidates:** active records in the task's scopes only.
2. **Applicable:** technologies must match; a matching `notWhen` excludes; a failed path, version or dependency condition marks a record **stale** (shown, never binding).
3. **Relevant:**
   - binding records apply by declared applicability;
   - knowledge and precedents need lexical relevance (BM25 over title, statement, applicability and tags).
4. **Conflicts:**
   - between records of different scope or authority, the more specific scope wins, then higher authority, then the newer record;
   - two contradictory engineer rules at the same level are **never resolved silently**: the task escalates.
5. **Selection:**
   - mandatory policies and binding records always appear, in full;
   - knowledge and precedents fill the remaining budget;
   - episodes appear in a compact form.

**Every decision is written to the task's evidence** (`memory-retrieval.json`), including why something was *not* shown.

**What the plan must do with binding records.** The Reasoner's plan must cite the binding records it applies (`memoryCited`), or justify each one it does not apply (`memoryNotApplied`). The engineer sees both when approving.

## Memory lifecycle and consolidation

```mermaid
flowchart TD
  X[Engineering experience<br/>task journal] --> E1{Delivered and inspected?}
  E1 -- yes --> EP[Verified episode<br/>precedent, never a rule]
  E1 -- no --> NONE[No episode]
  X --> L{Learning enabled here?<br/>opt-in, disposable homes only}
  L -- yes --> C[Candidate lesson<br/>evidence · provenance · scope · uncertainty]
  C --> D{Engineer}
  D -- accept --> A[Active record<br/>binds only if default/rule + engineer authority]
  D -- reject --> R[Invalidated; never proposed again]
  A --> U[Retrieved into later tasks' working context]
  U --> O[Usage recorded as associations,<br/>never as proof of causation]
  O --> RC{Checkable evidence says reconsider?}
  RC -- yes --> RV[Engineer: keep · narrow · revise · supersede · invalidate]
```

**Episodes and integration.** If a project refuses an artifact at integration, the episode of that individually accepted task is **invalidated**, so code the project does not contain is never a precedent.

## Cross-project sharing

**Project knowledge stays in its project.** Reusable, profession-scope knowledge is only ever *proposed*, and only when all of these hold:
- every contributing project and its organization is explicitly authorized (`learning.shareableProjects` / `shareableOrgs`; **default deny**);
- sources are engineer-authored or verified;
- kinds are general lessons, procedures, corrections or conventions; never decisions, preferences, trade-offs or risk acceptances;
- the same lesson appears in two or more projects;
- the text names nothing project-specific: paths, identifiers, hosts, ids, configured confidential terms.

**Accepting reusable knowledge** requires an explicit applicability condition (`--applies-when`). See [LEARNING.md](LEARNING.md).

## Commands

```bash
agent-v memory list [--project ID] [--all]
agent-v memory show <id>
agent-v remember <task> "<text>" --generality case|default|rule [--applies-when TEXT] [--kind KIND] [--supersedes ID]
agent-v memory add --scope user|project:ID|org:ID --title T --statement S --generality G
agent-v memory invalidate <id> "<reason>"
```

## Storage, backup and portability

**Everything lives in the Agent V data directory** (`AGENT_V_HOME`, by default `~/.agent-v`), as plain files. Nothing is stored in a model, a vendor service, Claude Code's conversation history or a database server.

| What | Where | Format | Human-readable |
|---|---|---|---|
| Knowledge, rules, procedures, preferences, episodes, learned candidates | `memory/<user\|profession/<id>\|org/<id>\|project/<id>\|task/<id>>/<record-id>.md` | One Markdown file per record; the frontmatter holds `key: <JSON>` fields (scope, kind, generality, authority, status, applicability, provenance, evidence, supersession) | Yes |
| Memory operations (write-ahead) | `memory/ops.jsonl` | JSON lines | Yes |
| Task experience (episodic, complete) | `tasks/<task>/journal.jsonl` (+ `task.json` snapshot) | CRC-checked JSON lines | Yes |
| Evidence | `tasks/<task>/evidence/`: verification runs, reviews, delivery artifacts and manifests, `memory-retrieval.json`, `reasoning/` (context packs), `facts/` | JSON, patches, logs | Yes |
| Your classifications of observations | `classifications/` | JSON-lines journal | Yes |
| Whole projects | `projects/<id>/` | JSON-lines journal | Yes |
| Configuration | `config.json` (projects, verification, budgets, credential **references**) | JSON | Yes |

**How evidence relates to knowledge:**
- **Verified episodes** carry `evidence` (task id, artifact SHA-256, verification id) and `provenance` that point back into `tasks/<task>/…`.
- **Learned candidates** carry `learning.evidence` (task, journal sequence, signal).
- **Rules you authored** carry your authority and, when made from a task, that task in their provenance.

**Model and interface independence.**
- **What records contain:** statements, applicability and provenance in plain text. They name no model.
- **The exception:** run provenance in the ledger records which models were observed. That is informational, and never used to retrieve or apply knowledge.
- **What depends on Agent V's implementation:**
  - the *semantics*: which authority binds, how applicability, supersession and conflicts are resolved, how retrieval ranks;
  - the journal reducers.

  The files themselves are readable without Agent V.

**Backup.**
- When no task is running (`agent-v status` shows no work in progress), copy the data directory:
  ```bash
  ditto ~/.agent-v ~/AgentV-backup-$(date +%Y%m%d)
  ```
- `secrets/` contains only what you put there (a credential file reference target). Keep the backup private.
- `workers/`, `workspaces/` and `adapters/` can be excluded and regenerated.

**Moving to another Agent V installation.**
- Copy `memory/`, `tasks/`, `classifications/`, `projects/` and `config.json`, then run `agent-v setup` on the new machine. Paths in `config.json` (repositories, credential reference) may need updating.
- Record ids, scopes and supersession chains are preserved as they are.

**Taking authorized knowledge to a future system.**
- **What is portable:** the active records you authored or accepted (`authority: user-stated | user-confirmed`) in **personal (`user`) and `profession:<id>` scopes**. They are self-contained Markdown, with statement, rationale, applicability and alternatives.
- **What stays behind:** `org:<id>` and `project:<id>` records belong to that organization or project. Never export them across an organization boundary without that organization's authorization.
- **What does not transfer as knowledge:** candidates (`status: candidate`) and `agent-claimed` records are unconfirmed.
