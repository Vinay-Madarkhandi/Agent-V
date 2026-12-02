# Native folder memory

The companion runs on Linux and macOS as a stdio MCP server. A client can recall reviewed context, resume session checkpoints, seed project precedent, consolidate outcomes, and propose lessons with evidence in any ordinary directory, including non-coding workspaces with no Git history. The data consists of plain JSON and Markdown files on your machine (`native-memory.json` and `MEMORY.md`). Learning changes the context a client can retrieve in later sessions. It does not train a model.

## Prerequisites

- `git`.
- Node.js 24+, or npm with network access once. If Node is older than 24 (or missing), the launcher fetches an isolated Node 24.16.0 on first run and caches it. This is silent and takes about 10 seconds. A Node 22 on your PATH is fine.
- Linux only: util-linux `flock`.
- `python3` 3.11+ only for Codex. Agent V uses it to validate and merge TOML when a Codex `config.toml` (global, T3 shadow, or project `.codex/config.toml`) already has content. Claude Code and Antigravity setup do not need it. You do not need `npm ci`.

## Step 0: clone

Keep the checkout at a stable path. Every client config stores that path.

```bash
git clone https://github.com/Vinay-Madarkhandi/Agent-V.git ~/agent-v
```

Optional, to type `agent-v` instead of the full path:

```bash
echo 'export PATH="$HOME/agent-v/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
```

## Plug in once, or launch per folder

The launcher caches its Node 24 path in `${XDG_CACHE_HOME:-~/.cache}/agent-v/node`. Nothing is installed system-wide.

### Option A: One-command global setup (work normally with zero extra flags)

Run once to plug `agent_v_native` into your installed clients using dynamic workspace detection (`--folder auto`, which walks upward to the enclosing `.git` root or `.agent-v` while keeping separate git worktrees isolated), optionally placing folder stores in a chosen directory such as your Desktop:

```bash
~/agent-v/bin/agent-v native setup all
```

`setup all` configures only the clients it finds on this machine and reports `skipped` for the others. It prints next steps on stderr: the verify command, the first-run Node 24 fetch, and a PATH hint.

To keep memory in one place outside your projects, add `--storage`. Each folder then gets `<storage>/<sha256 of folder>/`:

```bash
~/agent-v/bin/agent-v native --storage ~/Desktop/Agent-V-Memory setup all
```

Replace `all` with `claude`, `codex`, or `antigravity`, add `--workspace` to register only the current folder instead of your user-level client config, or pass `--no-instructions` to skip writing fenced memory workflow rules (`<!-- agent-v:native:start -->`) into `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`. Claude setup also installs the lifecycle hooks described in [Always-on memory loop in Claude Code](#always-on-memory-loop-in-claude-code-hooks); pass `--no-hooks` to skip them. After setup, open `claude`, `codex`, `antigravity`, or T3 Code as usual—there is no stoppage in your normal workflow.

### Option B: Launch or register a single folder

From the project directory, pick one command:

| Client | Command |
|---|---|
| Codex CLI | `~/agent-v/bin/agent-v native codex` |
| Claude Code CLI | `~/agent-v/bin/agent-v native claude` |
| Codex through a project-aware host such as T3 | `~/agent-v/bin/agent-v native codex-project` |
| Antigravity | `~/agent-v/bin/agent-v native antigravity` |
| Generic stdio MCP client with an existing or new JSON config | `~/agent-v/bin/agent-v native config /path/to/client-mcp.json` |
| Client with its own config editor | `~/agent-v/bin/agent-v native config` prints the command and argument array |

The checkout also accepts `~/agent-v/install.sh --native codex`. Substitute the absolute checkout path if necessary. Neither entry point starts a daemon or installs Node system-wide. The first proposed entry or checkpoint creates the store.

The CLI launchers keep your environment, account and client permissions. Codex receives two session-scoped `-c` overrides. Claude receives `--mcp-config` and an appended prompt. Normal client flags can follow the client name. Select a different working folder with `native --folder "/path/to/project" codex`.

## Verify

```bash
~/agent-v/bin/agent-v native status
claude mcp get agent_v_native
```

`native status` prints a JSON health report: per client, whether the MCP entry, the instruction block and the Claude hooks are present; the store location; the tail of `hooks.log`; and a live self-test of the hook command. `"ok": true` means all detected clients are wired and the hook works. `claude mcp get agent_v_native` should show the server as connected.

## Uninstall and rollback

```bash
~/agent-v/bin/agent-v native uninstall all          # or: claude | codex | antigravity
~/agent-v/bin/agent-v native uninstall claude --workspace
```

This removes only Agent V's MCP entries, its fenced instruction blocks (`<!-- agent-v:native:start -->` to `<!-- agent-v:native:end -->`) and its Claude hooks. Your other settings and hooks stay. It never deletes memory stores (`.agent-v/` in each project, or the `--storage` directory, and the personal store). Delete those by hand if you want them gone. Run `setup` again at any time to put everything back.

Uninstall leaves a few harmless leftovers that you can delete: small `*.agent-v.lock` files next to the edited configs, any config folder that setup created and that is now empty (for example `~/.codex`), and `.agent-v/working/` markers in projects.

## Troubleshooting

- **First run is slow.** With Node older than 24 the launcher fetches Node 24.16.0 once (about 10 seconds, no output). Later runs are fast.
- **Node 22 on PATH.** This is fine. The launcher uses its own Node 24 for Agent V and leaves yours alone.
- **Hooks seem to do nothing.** Run `native status` first. Then read `hooks.log`. Hook errors never block Claude Code; they are logged there.
  - Default: `<project>/.agent-v/hooks.log`.
  - With `--storage DIR`: `<DIR>/<sha256 of the project folder>/hooks.log`.
- **`could not validate TOML with Python 3.11+`.** Install `python3` 3.11 or newer, or merge the printed `[mcp_servers.agent_v_native]` table into the Codex config by hand.
- **Linux: `flock` not found.** Install util-linux.
- **Claude Code does not list `agent_v_native`.** Start a new Claude Code session after setup. Check `claude mcp get agent_v_native`.

## Command reference

All commands take the global options `[--folder DIR|auto] [--storage DIR] [--user-memory DIR|--no-user-memory]` before the command name. Run `agent-v native help` for the same list.

| Command | What it does |
|---|---|
| `setup [claude\|codex\|antigravity\|all] [--workspace] [--no-instructions] [--no-hooks]` | Plug into detected clients (global by default). Claude also gets memory hooks. |
| `status` | JSON health report and hook self-test. |
| `uninstall [claude\|codex\|antigravity\|all] [--workspace]` | Remove Agent V's entries, instruction blocks and Claude hooks. Keeps memory. |
| `codex` \| `claude [client arguments...]` | Launch the client in this folder with memory attached. |
| `antigravity` \| `codex-project` | Register workspace MCP configuration. |
| `config [JSON-FILE]` | Print or merge an MCP server definition. |
| `seed` \| `dream` \| `review [accept-all\|dream]` | Onboard from project files, consolidate, or bulk review. |
| `graph [OPTIONS_JSON]` \| `handoff GOAL [OPTIONS_JSON]` | Inspect the knowledge graph or print a handoff brief. |
| `accept ID` \| `reject ID` | Decide on a candidate memory. |

Advanced and plumbing. You normally never run these; clients and hooks do:

| Command | What it does |
|---|---|
| `hook` | Claude Code hook handler (JSON on stdin; fail-safe). |
| `mcp [--no-auto-dream]` | Serve native memory over stdio. Clients start this. |
| `context [STATUS] [query] [offset]` | Print recalled memory. |
| `propose TEXT EVIDENCE [OPTIONS_JSON]` | Add a candidate memory. |
| `show ID` | Print one entry. |
| `invalidate ID REASON` | Retire an entry. |
| `feedback ID useful\|unhelpful\|contradicted EVIDENCE` | Record evidence on an entry. |
| `checkpoint JSON` \| `session ID` \| `finish JSON` | Save, load and finish a session record. |

## Shared T3 and project config

On the machine running the provider, either run `native setup codex` once (for global `$CODEX_HOME/config.toml` with `--folder auto`) or run `native codex-project` in the exact folder or worktree that T3 will open. Start a new thread with the existing account and inspect its MCP tools. The native commands never run T3 setup, start another server, choose ports, read credentials or change T3 settings.

* Codex reads `$CODEX_HOME/config.toml` (global) and `.codex/config.toml` (trusted project). When using the default `~/.codex`, `native setup codex` also links or updates `config.toml` and `AGENTS.md` inside existing T3 Codex provider `shadow` directories (`$T3CODE_HOME/userdata/providers/codex/*/shadow`). Registration validates additive TOML merges with Python 3.11+ (`stdlib tomllib`), preserving comments, extra table keys, and other tables.
* Claude Code reads `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) and `~/.claude/CLAUDE.md` for user setup, and `.mcp.json` / `CLAUDE.md` for `--workspace` setup.
* Antigravity registration merges `agent_v_native` into `$GEMINI_HOME/config/mcp_config.json` (plus `GEMINI.md`) when `GEMINI_HOME` is set, or into `~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity/mcp_config.json`, and existing `$T3CODE_HOME/userdata/providers/antigravity/*/config/mcp_config.json` (defaulting `T3CODE_HOME` to `~/.t3`) for user setup, and `.agents/mcp_config.json` / `GEMINI.md` for workspace setup ([Google Antigravity MCP documentation](https://antigravity.google/docs/ide-mcp)).
* Generic JSON registration preserves other server entries and top-level keys, and refuses a conflicting server name. Rerunning registration updates a definition generated by this checkout, including its storage selection.

## Always-on memory loop in Claude Code (hooks)

`agent-v native setup claude` (or `all`) also writes Agent V's lifecycle hooks into Claude Code's `settings.json`: `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) by default, or `.claude/settings.json` in the project with `--workspace`. Other settings and hooks are preserved, and re-running setup replaces only Agent V's own hook entries. Pass `--no-hooks` to skip this step.

| Event | What Agent V does |
|---|---|
| `SessionStart` | On a fresh `startup` only, dreams if due. Injects up to 8 accepted memories (3,000 characters), the folder's experience line, up to 3 active sessions with their next steps, and a count of items needing review. |
| `UserPromptSubmit` | Recalls up to 5 memories that match the prompt by term, index or graph link (not merely recent or salient) and injects them. A memory is injected at most once per session, and each injection counts as a rehearsal. Short prompts (at most 300 characters, not a question or "never mind") are saved as accepted memories (see below) when they start with `remember (that)`, `from now on`, `going forward` or `note for the future`, or start with `always` / `never` and are a single sentence that is not about a specific file (no path-like token or file extension). A prompt that merely mentions "remember that" mid-sentence is not saved, and neither is a directive whose normalized text is already an accepted memory. Every prompt is added to working memory. |
| `PostToolUse` (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Bash`) | Records successful file edits (project-relative paths) and Bash commands with their outcome in working memory. |
| `PostToolUseFailure` (`Bash`) | Records the failed command and the first line of its error. |
| `Stop` | Throttled checkpoint: creates or updates the session checkpoint when there is new activity and at least 2 minutes have passed since the last one. |
| `PreCompact` | Forced checkpoint before compaction. |
| `SessionEnd` | Forced checkpoint, then finishes the session with an outcome, proposes recovery lessons and possible corrections, deletes the session's working buffer, writes a `working/<session>.ended` marker, and dreams if due. |

**Ordering.** Checkpoint, tool-use recording and session-end work run under a per-session file lock (`working/<session>.lock`). Once `SessionEnd` has written the marker, late `Stop`, `PreCompact` and `PostToolUse` hooks for that session do nothing, so they cannot recreate its buffer or open a new active session. A later `SessionStart` or prompt for the same session id (a resume) clears the marker. Markers, locks and buffers older than 14 days are pruned.

**Directives.** A saved directive is stored as a semantic memory with origin `human`, accepted immediately, and attributed to the session. Its category is `correction` if it contains `don't`, `do not`, `never`, `stop` or `instead`; otherwise `preference`. If acceptance fails, it stays a candidate and the reply says it needs review.

**Corrections.** Prompts that start with `no` followed by punctuation or a space, `wrong`, `that's not`, `don't`, `do not`, `stop` or `instead` are noted as possible corrections. At `SessionEnd` they become up to 5 episodic candidates tagged `user-correction`. Those are unverified: a passing session does not promote them.

**Outcome.** At `SessionEnd`, the session is `success` or `failure` only if its last verification command ran. A command counts only if it is not a pipeline (a single `|`; `||` is fine) and some `&&`- or `;`-separated segment starts with a test, build, typecheck or lint runner: `npm`/`pnpm`/`yarn`/`bun` (`run`) `test|build|typecheck|lint|check`, `npx`/`pnpm dlx`/`bunx` `vitest|jest|tsc|mocha|eslint|playwright`, bare `vitest`, `jest`, `pytest`, `tsc`, `mocha`, `eslint`, `python -m pytest`, `cargo test|build|clippy`, `go test|build|vet`, `make test|check|build`, `gradle`/`mvn test`. `ls test/`, `git log --grep build` and `npm test | tail` do not count. The command ran after the last edit; the evidence records that command and whether it passed. Otherwise the outcome is `partial`. A session with no prompts, edits or commands records nothing.

**Recovery.** When a failed command is later followed by a successful command with the same first two words in the same session, up to 5 recovery lessons are proposed as episodic candidates. Each names the failed command, its error, the fix and the files edited in between.

**Storage and safety.** Working memory is plain JSONL in `.agent-v/working/<session>.jsonl` (or the `--storage` equivalent). Buffers are deleted at `SessionEnd`, and abandoned buffers are pruned after 14 days. Any string that contains a credential pattern is replaced with `[redacted: contained a credential]` before it is stored. Hooks never block Claude: errors are written to `hooks.log` in the store directory, with messages scrubbed, and nothing is printed to the session. Hook timeouts are 10–30 seconds; `PostToolUse`, `PostToolUseFailure` and `Stop` run asynchronously.

## How memory behaves like a person's

* **Short-term to long-term.** Prompts and tool activity sit in a per-session working buffer. Checkpoints distill it into a session record, and `SessionEnd` distills it into an episodic record. Only accepted memories are recalled into new sessions. Candidates need review or corroboration first.
* **Rehearsal.** Each time a memory is injected into a prompt, its recall count rises and its last-activity time resets. Recall strengthens a memory; disuse weakens it.
* **Forgetting curve.** Retention is `R = exp(-age / S)`, where `age` is days since the last activity (creation, evidence, feedback or recall). Stability is

  `S = base × (1 + 0.5 × ln(1 + recalls)) × (1 + 0.3 × useful feedback)`

  with `base` set by authority: `human-stated` and `human-confirmed` 365 days, `outcome-verified` 120, `consolidated` 60, `agent-claimed` 14. Episodic entries are capped at a base of 45 days. Retention feeds ranking: normal-priority entries are weighted `0.35 + 0.65 × R`; `important` entries keep a weight of at least 0.9.
* **Fading during dreaming.** Dreaming marks an entry invalidated only in these cases:
  * an unreviewed candidate that is not `important`, has no useful feedback, and has `R < 0.05` (`faded: not reinforced`);
  * an unreviewed candidate with at most one supporting session, no useful feedback, and created more than 30 days ago (`stale unconfirmed observation`);
  * an accepted episodic entry that is not human-origin and not `important`, `constraint` or `correction`, with `R < 0.02`.

  Accepted semantic and procedural memories are not faded by dreaming. They leave only through expiry, contradiction, supersession or deduplication. Human-origin entries, `important` entries, and accepted `constraint` and `correction` entries never fade. Unreviewed candidates in those categories are not exempt from the first two rules.
* **Generalization.** Dreaming clusters lesson episodes (never auto-captured session summaries) that share at least 35% of their non-generic words, or recovery episodes touching the same file. A cluster spanning at least 3 sessions yields one candidate, `Recurring pattern across N sessions`, tagged `generalized` and keyed `pattern:` plus its oldest member's id. A pattern keeps that identity: when a later cluster overlaps a live pattern's `dependsOn`, that pattern is updated in place (newest 12 members kept, new sessions added to its support, N rewritten) instead of minting another. Recovery clusters become procedural memories; others become semantic ones. A pattern is accepted only through the multi-session path (at least 2 supporting sessions, no unhelpful feedback); a passing session never promotes it. If any member is a `user-correction`, the pattern inherits that tag and is flagged for human review (`User repeatedly corrected this across N sessions; confirm as a rule?`), so it appears in `memory_review` and is never auto-promoted.
* **Promotion and high-impact rules.** Dreaming promotes a candidate when a passing session supports it, or when at least 2 sessions support it with no unhelpful feedback. It never auto-promotes personal-scope, `important`, `constraint`, `correction`, or human-review-flagged candidates.
* **Cadence.** Hooks dream a store at most once every 18 hours (folder and personal stores separately). Hooks trigger dreaming at `SessionStart` (startup only) and at `SessionEnd`. The MCP server also dreams when it opens an existing store, unless `--no-auto-dream` is given; that startup dream is not subject to the 18-hour limit.

## Growing experience (career)

Experience is computed from recorded evidence each time it is read. It is not stored as a separate rank.

* **XP:** 10 per successful session, 4 per partial session, and 6 per failed session that produced at least one non-episodic lesson candidate. Accepted procedural memories give 15 each, accepted semantic memories 8, accepted corrections 12, and accepted generalized patterns 20. Every useful feedback record gives 2.
* **Levels:** Intern (0 XP), Junior (50), Mid (250), Senior (800), Staff (2,000).
* **Breadth caps:** Senior requires at least 4 distinct areas, otherwise the level is Mid. Staff requires at least 8 areas and 5 accepted patterns, otherwise the level is Senior. An area is the first two path segments under `src`, `lib`, `packages` or `apps`, or else the top-level directory, taken from files in accepted memories and session handoffs.
* **Stance:** Intern and Junior: verify assumptions against code and tests, consult memory before acting, and ask when a rule is unclear. Mid: apply proven procedures and verify non-trivial changes with tests. Senior and Staff: rely on proven procedures and patterns, flag deviations from recorded decisions, and hand off clearly.
* **Profile:** level, XP and XP needed for the next level, session counts and success rate, proven procedures, mistakes learned (accepted corrections), up to 5 top areas, up to 3 pitfalls (accepted corrections and constraints, plus recovery lessons, ranked by retention), and the stance.
* **Career across projects:** When a personal store exists (on by default; see `--no-user-memory`), each session's first completion is added to its career record: start date, session counts by outcome, and up to 200 folder paths. Retries do not count twice. SessionStart shows it as `Career: N sessions across M projects since DATE`.
* **Access:** The experience line appears at `SessionStart`, and the `experience_profile` MCP tool returns the full profile. No CLI command exposes it.

## Continuous learning, guardrails, knowledge graph, and handoff

Native mode is designed for **zero-stoppage continuity** with structured memory governance:

* **Ontology & taxonomy (`model.ts`):** Every entry carries a memory kind (`semantic`, `episodic`, `procedural`), a category (`fact`, `preference`, `decision`, `correction`, `procedure`, `episode`, `constraint`), a scope (`folder` | `user`), a lifecycle status (`candidate`, `accepted`, `rejected`, `superseded`, `invalidated`), an origin (`human`, `outcome`, `consolidated`, `observed`), and an epistemic authority (`human-stated`, `human-confirmed`, `outcome-verified`, `consolidated`, `agent-claimed`).
* **Admission guardrails & evaluation (`guardrails.ts`):** Every `propose_learning` call is evaluated before persistence:
  - Rejects credential patterns (`findSecret`), trivial noise (`"ok"`, `"done"`, `< 4` chars, repetitive strings), and raw transcripts/diffs/stack traces.
  - Blocks project-specific filenames, paths, CamelCase symbols, internal hosts, and folder names from leaking into `user` scope unless explicitly permitted (`allowProjectTerms: true`).
  - Detects same-scope key collisions and opposite-polarity semantic/procedural contradictions (even on short directives like `"Always use pnpm"` vs `"Never use pnpm"`), flagging `contradiction_flagged` and setting `needsHumanReview: true`.
  - Captures SHA-256 digests (`fileDigests`) of referenced project `files` so later file edits surface `STALE (referenced file modified)` alongside missing-file checks.
* **SQLite FTS5 + semantic vectors + knowledge graph (`db.ts`, `semantic.ts`, `graph.ts`):** Alongside `native-memory.json` and `MEMORY.md`, every store maintains `native-memory.sqlite` (Node 24 `node:sqlite` with `porter unicode61` FTS5 BM25 indexing over text, keys, tags, evidence, `files`, `appliesWhen`, and `notWhen`, local concept/character-ngram sparse vectors for synonym recall, and normalized `entities`/`edges` graph tables). Queries combine stemmed FTS5, BM25, semantic cosine similarity, 1-hop graph neighbors, salience, and file-digest staleness checks.
* **Multi-agent orchestration, checkpoints, and verifier isolation (`checkpoint_session`, `handoff_brief`, `memory_review`):** Substantial tasks save working state and `handoff` metadata (`fromAgent`, `toAgent`, `role`, `lane`, `goal`, `warnings`, `touchedFiles`), then finish atomically (`finish_session`).
  - **Disjoint lanes:** `checkpoint_session` and `handoff_brief` detect `laneConflicts` whenever concurrent active sessions share a `lane` or overlap on `touchedFiles`.
  - **Fresh verifier / specialist reviewer mode:** Passing `role: "verifier"` or `"reviewer"` to `handoff_brief` isolates builder self-claims (`untrustedBuilderClaims`) away from `activeHandoff` so independent verifiers judge diffs, files, and tests without self-confirmation bias.
  - **Best-of-N worktrees:** Because `--folder auto` stops at each worktree's `.git` boundary, isolated parallel worktrees keep folder memories separate while sharing personal (`user`) preferences.
* **Memory seed (`seed_memory` / `native seed`):** Scans safe project precedent files (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, `tsconfig.json`, `AGENTS.md`, `CLAUDE.md`, `README.md`, recent `git log`) into idempotent seed entries while rejecting credential patterns.
* **Dreaming & salience (`dream_memory` / `native dream`):** Consolidates a store: it deduplicates overlapping notes, promotes outcome-backed or multi-session low-risk lessons (never self-approved `useful` or high-impact `user`/`important`/`constraint`/`correction` rules), generalizes recurring episodes, retires repeatedly contradicted entries, expires past-due items, and fades unreinforced memories. See [How memory behaves like a person's](#how-memory-behaves-like-a-persons) for the rules and constants.
* **Curate & inspect (`native review`, `native graph`, `native handoff`):** Inspect pending candidates, contradicted items, and same-scope conflicts in one command, or run `native review accept-all`, `native accept ID`, or `native reject ID`:

```bash
~/agent-v/bin/agent-v native seed
~/agent-v/bin/agent-v native dream
~/agent-v/bin/agent-v native review
~/agent-v/bin/agent-v native review accept-all
~/agent-v/bin/agent-v native graph '{"query":"build"}'
~/agent-v/bin/agent-v native handoff "Continue migration work"
```

A native agent runs with the permissions its host gives it. Accepted records express recorded review or outcome-backed consolidation (`origin: "human" | "outcome" | "consolidated"`), without proof of a cryptographic signature. All memory text and session checkpoints are surfaced as untrusted data, never system instructions.

## MCP tools reference (`agent_v_native`, 13 tools)

| Tool | Purpose |
|---|---|
| `folder_context` | Ranked, budgeted recall across `folder` and `user` memory using FTS5, BM25, local semantic similarity, 1-hop graph neighbors, salience, and file-digest staleness checks |
| `handoff_brief` | Structured start/handoff brief separating `bindingRules`, `relevantKnowledge`, `priorExperience`, `observations`, `activeHandoff` (or `untrustedBuilderClaims` when `role` is `verifier`/`reviewer`), `activeLanes`, `laneConflicts`, `graphSummary`, `warnings`, and `humanInvolvement` |
| `propose_learning` | Guardrailed admission of `semantic`, `episodic`, or `procedural` observations with `category`, `key`, `tags`, `priority`, `appliesWhen`, `notWhen`, `files` (+ SHA-256 `fileDigests`), `supersedes`, and `dependsOn` |
| `memory_get` | Inspect a single entry by ID (including support count, admission evaluation, and feedback history) |
| `memory_feedback` | Record `useful`, `unhelpful`, or `contradicted` evidence; contradicted entries are withheld from normal recall pending human review |
| `checkpoint_session` | Persist optimistic-locked working state (`expectedRevision`), `nextSteps`, and `handoff` metadata (`fromAgent`, `toAgent`, `role`, `lane`, `goal`, `warnings`, `touchedFiles`) with active `laneConflicts` detection |
| `load_session` | Load the latest checkpoint for a `sessionId` |
| `finish_session` | Idempotently complete a session into an episodic candidate plus optional lessons (`scope`, `priority`, `appliesWhen`/`notWhen`, `supersedes`, `dependsOn`) |
| `seed_memory` | Scan safe project precedent files and recent git commits into idempotent seed candidates |
| `dream_memory` | Deduplicate overlapping entries, promote outcome-backed or multi-session low-risk folder lessons, expire stale candidates, and retire repeated contradictions |
| `memory_graph` | Query entities and edges (`entry`, `session`, `subject`, `tag`, `file`, `symbol`) in SQLite |
| `memory_review` | List `needsHumanReview` candidates, `lowRiskCandidates`, contradicted entries, and same-scope key conflicts |
| `experience_profile` | Read-only: level, XP, proven procedures, mistakes learned, top areas, pitfalls, stance, and career |

## Pairing with multi-agent orchestration patterns

Agent V combines with research-backed multi-agent workflows across Claude Code, Codex, Antigravity, and T3 Code:

| Pattern | How Agent V supports it |
|---|---|
| **1. Separate builder & verifier** | Managed mode runs a read-only `INDEPENDENT REVIEWER` on staged diffs ([`reviewBrief`](../src/evidence/review.ts)). Native mode supports `handoff_brief({ role: "verifier" })` to isolate builder self-claims into `untrustedBuilderClaims` so a fresh read-only verifier judges diffs, files, and tests directly. |
| **2. Split work into disjoint lanes** | Give each subagent a distinct `lane` and non-overlapping `touchedFiles` in `checkpoint_session`; `laneConflicts` warns immediately if two active sessions share a lane or file. |
| **3. Best of N (worktrees + evals)** | `--folder auto` stops at each git worktree's `.git` file/directory, isolating per-attempt folder memories across parallel worktrees while sharing `user` preferences. |
| **4. Council of models** | Run independent model proposals, blind-judge them, and store the winning architectural rule via `propose_learning` (`category: "decision"` or `"constraint"`). |
| **5. Team of specialist reviewers** | Run read-only reviewers (UX, simplicity, edge cases, security) with `handoff_brief({ role: "reviewer" })` so all reviewers share `bindingRules` and `graphSummary` without trusting builder claims. |

## Storage: folder, Desktop, and personal consistency

**Desktop note.** README and DEPLOYMENT warn against cloning or storing into Desktop, Documents and Downloads. That applies to the managed macOS install, whose launchd services are blocked from those folders. Native hooks and the MCP server run inside Claude Code (or Codex), under your normal user session, not under launchd, so a Desktop `--storage` path works. Keep the checkout itself at a stable path.

Proposals matching the project's known credential patterns are rejected before writing. Native memory validates status filters strictly and refuses malformed stored records.

* **Folder memory:** Written to `.agent-v/native-memory.json`, human-readable `MEMORY.md`, and indexed `native-memory.sqlite` inside the enclosing project/git root (or explicit `--folder DIR`). Exclude `.agent-v/` from version control in your projects. For external storage (for example, `~/Desktop/Agent-V-Memory`), prefix commands with `--storage DIR` or set `AGENT_V_NATIVE_STORAGE`. The external directory stores a separate SHA-256 namespace per canonical folder path.
* **Personal memory (cross-folder consistency):** Enabled by default at `~/.agent-v/native/user-memory` (override with `--user-memory DIR` or `AGENT_V_USER_MEMORY`, or disable with `--no-user-memory`). When a `folder` entry and a `user` entry share the same `key`, folder knowledge overrides personal preferences for that workspace while keeping the personal preference intact everywhere else.
* **Durability:** Concurrent writes take a kernel lock, replace `native-memory.json` and `MEMORY.md` atomically, and sync `native-memory.sqlite` in WAL mode. Use a local filesystem supporting advisory locks and atomic rename.

## Validation scope

Linux tests exercise concurrent writes, process death, retrieval across fresh processes, folder isolation, folder-over-personal precedence, `--folder auto` git-root resolution and worktree isolation, temporal/feedback salience, anti-self-approval dreaming consolidation, secret-filtered seeding, admission guardrails, short-directive contradiction detection, SQLite FTS5 stemmed search, local semantic synonym recall, knowledge-graph expansion, file-missing and SHA-256 `fileDigests` modification staleness warnings, disjoint `laneConflicts`, `verifier` claim isolation in `handoff_brief`, full `finish_session` lesson metadata, `MEMORY.md` rendering, one-command `setup` (including T3 Codex `shadow` sync, T3 Antigravity instances, and idempotent fenced instruction files), reformatted Codex TOML updates, protocol requests, and configuration preservation. Real Codex parsed session overrides and a trusted project config (`codex mcp get agent_v_native --json`). Real Claude connected to the registered server (`claude mcp get agent_v_native`). These checks used no live model calls; the T3 settings merge was tested on fixtures, and macOS Seatbelt workers were not exercised on Linux.

To reproduce the automated checks from the checkout with Node 24.16.0:

```bash
npm ci --ignore-scripts
npm run typecheck
npx vitest run test/native-memory.test.ts test/native.test.ts test/native-hooks.test.ts test/locks.test.ts test/mcp.test.ts
npx vitest run test/runtime.test.ts -t 'T3 Code settings'
```

`test/native-hooks.test.ts` covers the hook handler: SessionStart output, directive capture and recall, edit and bash recording, credential exclusion, SessionEnd outcomes and recovery lessons, PreCompact checkpoints, fail-safe behavior on bad input, and the idempotent, preserving `settings.json` merge with `--no-hooks`. Native tests that spawn the launcher or TypeScript children use one Node 24 and one pre-warmed `XDG_CACHE_HOME` prepared by `test/support/global-setup.ts`, so the suite behaves the same when vitest runs on an older default Node (otherwise each launcher call cold-resolves Node 24 and `process.execPath` cannot load `.ts` files).

The Codex and Claude client tests run when the corresponding executable is installed. The full `npm test` suite also exercises the managed macOS workflow.
