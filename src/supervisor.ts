// The Supervisor: deterministic orchestration around a Reasoner (proposes) and a
// Policy (decides). All state changes are journaled; external effects follow
// write-ahead intents; nothing an LLM returns can bypass policy, approvals,
// budgets, ownership or the evidence gate.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Budgets, type ProjectConfig, DEFAULT_BUDGETS, paths } from "./config.ts";
import { Journal } from "./journal.ts";
import { atomicWrite } from "./util/fs.ts";
import { acquireFileLock, LockHeldError } from "./util/lock.ts";
import { assertAllowed, refusal, TransitionRefused } from "./lifecycle.ts";
import { checkArtifactBinding, checkPlanBinding, checkQuestionBinding, planBinding, type ArtifactBinding } from "./commands/bindings.ts";
import { newId, nowIso, redact } from "./util/misc.ts";
import { reduce, emptyTask, activeDispatches, implementer, unresolvedDispatches, TERMINAL_MODES, TASK_STATE_SCHEMA, type TaskState, type Mode, type Plan } from "./state.ts";
import { reconcileCriteria } from "./evidence/criteria.ts";
import { loadFacts } from "./grounding/facts-store.ts";
import { memoryContradictions, renderFacts } from "./grounding/repo-facts.ts";
import { type Action } from "./actions.ts";
import { HEARTBEAT_MS, lifetimeExceeded } from "./core/budget.ts";
import { MODE_ACTIONS, budgetExhaustion, lastApprovedCriteria, validateAction, type PolicyContext } from "./policy.ts";
import { retryInheritance, type Inheritance } from "./core/retry.ts";
import { assembleContext } from "./context/assembler.ts";
import { nextAction, reasoningLogPath } from "./reasoner.ts";
import { type MemoryRecord, type NewRecord, type Generality, type MemoryKind } from "./memory.ts";
import { sandboxSelfTest, sweepWorker, type SelfTestResult } from "./worker/jail.ts";
import { baselineFor } from "./verify.ts";
import { breakerTrip } from "./diagnostics.ts";
import { gcOrphanWorkspaces, inspectOrigin, provisionWorkspace, removeWorkspace } from "./workspace/workspace.ts";
import { acquireRepoLock, interventionReasons, ownsRepo, releaseRepoLock } from "./ownership.ts";
import { TaskRuntime, SimulatedCrash, CancelRequested, submissionOutcome, type SupervisorDeps, type EngineSpec } from "./orchestration/runtime.ts";
import { WorkerCoordinator } from "./orchestration/workers.ts";
import { EvidenceCoordinator } from "./orchestration/evidence-flow.ts";
import { DeliveryCoordinator } from "./orchestration/delivery.ts";
import { report } from "./orchestration/reports.ts";
import { runEnvironment, UNKNOWN, type RunEnvironment } from "./core/provenance.ts";
import { assertNotHeldOut } from "./security/held-out.ts";
import { assertExperimentHome, isExperimentHome } from "./experiment/home.ts";
import { supervisorHome } from "./config.ts";
import { DISMISSAL_DISPOSITIONS, type DismissalDisposition } from "./learning/extract.ts";

/** Bounded futility: consecutive policy-rejected proposals / identical gate rejections before escalation. */
const MAX_POLICY_REJECTIONS = 3;
const HUMAN_MODES: Mode[] = ["AwaitingApproval", "Waiting", "Suspended", "ReadyForReview", "Done", "Failed", "Cancelled", "HandedOver"];

export { SimulatedCrash, CancelRequested, submissionOutcome, type SupervisorDeps, type EngineSpec };

export class Supervisor {
  private d: SupervisorDeps;
  private selfTest?: SelfTestResult;
  // Composition root: one runtime and one coordinator per concern (explicit dependency direction:
  // supervisor → delivery/evidence → workers → runtime; no globals).
  private readonly rt: TaskRuntime;
  private readonly workers: WorkerCoordinator;
  private readonly evidence: EvidenceCoordinator;
  private readonly delivery: DeliveryCoordinator;

  constructor(deps: SupervisorDeps) {
    // Stage 3 closure: no Supervisor (and so no learning or experiment run built on it) ever works from a home that
    // overlaps held-out evaluation material.
    assertNotHeldOut(supervisorHome(), "Supervisor home");
    if (deps.skills) assertExperimentHome("candidate skill artifacts in context");
    this.d = deps;
    this.rt = new TaskRuntime(deps);
    this.workers = new WorkerCoordinator(this.rt);
    this.evidence = new EvidenceCoordinator(this.rt, this.workers);
    this.delivery = new DeliveryCoordinator(this.rt, this.workers);
  }

  /** Project lookup (public: used by the CLI and tests). */
  project(id: string): ProjectConfig { return this.rt.project(id); }

  // ================================================================ tasks

  journal(taskId: string): Journal<TaskState> {
    const j = new Journal<TaskState>(paths.task(taskId), reduce, emptyTask, 20, TASK_STATE_SCHEMA, { clock: this.rt.now });
    j.load();
    return j;
  }

  async createTask(o: { projectId: string; title: string; description: string; constraints?: string[]; retryOf?: string; inherit?: Inheritance; id?: string }): Promise<string> {
    const project = this.rt.project(o.projectId);
    if (project.kind !== "fixture" && project.kind !== "personal") throw new Error("only personal or disposable fixture repositories are allowed (D2)");
    assertNotHeldOut(project.path, "project repository");
    gcOrphanWorkspaces((tid) => existsSync(join(paths.task(tid), "journal.jsonl")));
    // Command layer: a caller-supplied deterministic id makes creation idempotent (the caller holds the create lock).
    if (o.id !== undefined && !/^t-[a-z0-9]{6,30}$/.test(o.id)) throw new Error(`invalid task id ${o.id}`);
    if (o.id !== undefined && existsSync(join(paths.task(o.id), "journal.jsonl"))) throw new TransitionRefused(`task ${o.id} already exists`);
    const id = o.id ?? newId("t").slice(0, 16);
    // Revised D4: every task gets a Supervisor-owned isolated workspace; workers never write project.path.
    // Provisioning requires a clean origin and happens BEFORE the task exists, so a failure leaves nothing behind.
    const ws = await provisionWorkspace(id, project.path, { inventoryFile: join(paths.task(id), "evidence", "workspace-baseline-tree.json") });
    const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA, { clock: this.rt.now });
    j.append("task.created", { id, projectId: project.id, title: o.title, description: o.description, constraints: o.constraints ?? [], budgets: { ...this.d.cfg.budgets }, ...(o.retryOf ? { retryOf: o.retryOf } : {}) });
    j.append("workspace.created", ws);
    j.append("requirement.recorded", { id: "R1", text: `${o.title}: ${o.description}`, source: "task" });
    if (o.inherit) this.recordInheritance(j, o.inherit);
    await this.rt.ensureFacts(j, project);
    const mem = await this.rt.memoryFor(j, project, loadFacts(j.state.facts));
    j.append("memory.retrieved", { ids: mem.shownIds });
    if (this.d.skills) j.append("observation", { kind: "experiment", summary: `disposable experiment: candidate skill bundle ${this.d.skills.sha.slice(0, 16)} is shown to the Reasoner and reviewer; plan approvals here are mechanical (harness), never the engineer's` });
    j.append("observation", { kind: "memory", summary: `retrieved ${mem.binding.length} binding, ${mem.knowledge.length} knowledge, ${mem.precedents.length} precedent, ${mem.stale.length} stale record(s) (explained in evidence/memory-retrieval.json)` });
    j.snapshot();
    return id;
  }

  /**
   * Retry finished or cancelled work as a NEW task with explicit provenance. The original is final and is
   * never touched (REL-01): its journal, evidence and workspace stay exactly as they are.
   */
  async retryTask(taskId: string): Promise<string> {
    const old = Journal.peek(paths.task(taskId), reduce, emptyTask);
    if (!old.id) throw new Error(`unknown task ${taskId}`);
    if (!TERMINAL_MODES.includes(old.mode)) throw new TransitionRefused(`task ${taskId} is ${old.mode}, not finished; resume or cancel it instead of retrying`);
    return this.createTask({
      projectId: old.projectId, title: old.title, description: old.description, retryOf: old.id,
      constraints: [...old.constraints, `Retry of task ${old.id}, which ended ${old.mode}${old.modeReason ? ` (${old.modeReason})` : ""}. The original task is final and untouched.`],
      inherit: retryInheritance(old),
    });
  }

  /**
   * Phase 5B: a retry continues the same objective. Record the engineer's approved task-specific requirements and
   * decisions from the original (with provenance), once. Nothing else is carried over: the new task proposes a fresh
   * plan that must cover every inherited requirement and is approved again, and it gathers fresh evidence.
   */
  private recordInheritance(j: Journal<TaskState>, inh: Inheritance): void {
    const requirementIds: string[] = [];
    for (const r of inh.requirements) {
      const id = `R${(j.state.requirements ?? []).length + 1}`;
      j.append("requirement.recorded", { id, text: r.text, source: "inherited", inheritedFrom: r.inheritedFrom });
      requirementIds.push(id);
    }
    const decisionIds: string[] = [];
    for (const text of inh.decisions) {
      const id = newId("dec");
      j.append("decision.recorded", { id, text, by: "user", at: nowIso() });
      decisionIds.push(id);
    }
    j.append("retry.inherited", { from: inh.from, requirementIds, decisionIds });
    j.append("observation", { kind: "retry", summary: `inherited from ${inh.from}: ${requirementIds.length} approved requirement(s) (${requirementIds.join(", ") || "none"}) and ${decisionIds.length} engineer decision(s); no plan, evidence or memory was carried over` });
  }

  /**
   * A retry created before inheritance existed (Phase 5B) is hydrated once, before any plan is approved: the
   * inherited requirements are recorded and a pending draft plan, which was proposed without them, is withdrawn
   * (it is re-proposed and approved again). An approved or executing retry is never changed underneath you.
   */
  private hydrateRetry(j: Journal<TaskState>): void {
    const s = j.state;
    if (!s.retryOf || s.inheritance || !["Clarifying", "AwaitingApproval"].includes(s.mode) || lastApprovedCriteria(s)) return;
    if (!existsSync(join(paths.task(s.retryOf), "journal.jsonl"))) return;
    const inh = retryInheritance(Journal.peek(paths.task(s.retryOf), reduce, emptyTask));
    this.recordInheritance(j, inh);
    if (s.mode === "AwaitingApproval" && inh.requirements.length) {
      j.append("approval.cleared", {});
      j.append("mode.changed", { mode: "Clarifying", reason: `retry inheritance: ${j.state.inheritance!.requirementIds.join(", ")} inherited from ${s.retryOf}; draft plan v${s.plan?.version ?? "?"} was proposed without them and is withdrawn; re-plan to cover them` });
    }
    j.snapshot();
  }

  // ================================================================ human commands

  /**
   * Single writer per task (REL-10): a kernel-managed exclusive lock (O_EXLOCK) held for the whole command.
   * Released by the kernel if this process dies; never reclaimed by guessing, never revocable while held.
   */
  private withTask<T>(taskId: string, fn: (j: Journal<TaskState>) => Promise<T> | T): Promise<T> {
    if (!existsSync(join(paths.task(taskId), "journal.jsonl"))) return Promise.reject(new Error(`unknown task ${taskId}`));
    let lock: ReturnType<typeof acquireFileLock>;
    try {
      lock = acquireFileLock(join(paths.task(taskId), "lock"), { purpose: `task ${taskId}` });
    } catch (e) {
      if (e instanceof LockHeldError) return Promise.reject(new Error(`task ${taskId} is being driven by another Supervisor process${e.holder?.pid ? ` (pid ${e.holder.pid})` : ""}; wait for it to stop or use \`agent-v cancel\``));
      return Promise.reject(e);
    }
    return Promise.resolve()
      .then(async () => {
        const j = this.journal(taskId);
        await this.honourPendingCancel(j);
        return fn(j);
      })
      .finally(() => lock.release());
  }

  /**
   * A cancel request written while another process held the task (it may have finished before seeing it) is
   * never lost: the next process to take the task honours it before doing anything else.
   */
  private async honourPendingCancel(j: Journal<TaskState>): Promise<void> {
    if (!this.rt.cancelRequested(j.state.id)) return;
    if (TERMINAL_MODES.includes(j.state.mode)) { rmSync(join(paths.task(j.state.id), "cancel-requested"), { force: true }); return; }
    const refused = refusal("cancel", j.state);
    if (refused) {
      j.append("observation", { kind: "cancel", summary: `a pending cancel request was not applied: ${refused}` });
      rmSync(join(paths.task(j.state.id), "cancel-requested"), { force: true });
      return;
    }
    await this.doCancel(j, "cancelled by the engineer (requested while another Supervisor process was driving the task)");
    throw new TransitionRefused(`task ${j.state.id} was cancelled by your pending cancel request; nothing else was done`);
  }

  approve(taskId: string, o: { expect?: { planVersion: number; planDigest?: string }; decisionId?: string; harness?: boolean } = {}): Promise<"applied" | "already-applied"> {
    // X0: the mechanical stand-in may approve only inside a disposable experiment home, and is recorded as such.
    if (o.harness) { try { assertExperimentHome("an experiment-harness plan approval"); } catch (e) { return Promise.reject(e); } }
    return this.withTask(taskId, async (j) => {
      const s = j.state;
      // Shared command layer (Phase 1): replay and exact-binding checks run under this task's kernel lock.
      if (o.decisionId && s.decisions.some((d) => d.id === o.decisionId)) return "already-applied";
      if (o.expect) {
        checkPlanBinding(s, { taskId, ...o.expect });
        if (s.plan!.status === "approved" && s.mode !== "AwaitingApproval") return "already-applied";
      }
      assertAllowed("approve", s);
      const project = this.rt.project(s.projectId);
      // The plan was made against the workspace baseline: it must still be the checkout's HEAD.
      const hadWorkspace = !!s.workspace;
      const ws = await this.rt.workspace(j);
      if (hadWorkspace) {
        const o = await inspectOrigin(ws);
        if (o.realpath !== ws.originPath || o.head !== ws.baseHead) {
          throw new TransitionRefused(`your checkout's HEAD moved (${ws.baseHead.slice(0, 12)} → ${o.head.slice(0, 12)}) or its path changed since the task started; this plan's baseline is no longer valid. Create a new task (\`agent-v task retry\` after cancelling, or \`task new\`).`);
        }
        if (o.stateId !== ws.originStateId) j.append("observation", { kind: "workspace", summary: `note: your checkout has uncommitted changes made after the task started (${o.changes.join(", ").slice(0, 300)}); they are never touched, and delivery will be refused until the checkout matches its baseline again` });
      }
      acquireRepoLock(project.path, s.id);
      if (!s.baseline) j.append("baseline.recorded", await baselineFor(ws.path, project, join(paths.task(s.id), "evidence", "baseline-tree.json")));
      // Idempotent after a crash part-way (REL-22): only the missing steps are appended.
      if (s.plan!.status === "draft") {
        j.append("plan.approved", { version: s.plan!.version });
        j.append("decision.recorded", o.harness
          ? { id: o.decisionId ?? newId("dec"), text: `[experiment harness, not the engineer] Plan v${s.plan!.version} approved mechanically: ${s.plan!.approach}`, by: "harness", at: nowIso() }
          : { id: o.decisionId ?? newId("dec"), text: `Plan v${s.plan!.version} approved: ${s.plan!.approach}`, by: "user", at: nowIso() });
        if (o.expect) j.append("observation", { kind: "decision", summary: `plan v${s.plan!.version} approval bound to content digest ${planBinding(s)!.planDigest.slice(0, 16)}` });
      }
      if (j.state.pendingApproval) j.append("approval.cleared", {});
      j.append("ownership.checkpoint", { stateId: await this.rt.stateId(j) });
      j.append("mode.changed", { mode: "Executing", reason: "plan approved" });
      j.snapshot();
      return "applied" as const;
    });
  }

  reject(taskId: string, reason: string, remember?: { generality: Generality; appliesWhen?: string; kind?: MemoryKind; title?: string }, o: { expect?: { planVersion: number; planDigest?: string }; decisionId?: string } = {}): Promise<string | undefined> {
    return this.withTask(taskId, async (j) => {
      const s = j.state;
      if (o.decisionId && s.decisions.some((d) => d.id === o.decisionId)) return undefined;
      if (o.expect) checkPlanBinding(s, { taskId, ...o.expect });
      assertAllowed("reject", s);
      // Memory first (ME-07): if it is refused, nothing is journaled and the task is unchanged.
      const mem = remember ? this.storeMemory(j, reason, { ...remember, kind: remember.kind ?? "correction", context: `Rejected plan v${s.plan!.version}: ${s.plan!.approach}`, key: `correction:${s.id}:plan-v${s.plan!.version}` }) : undefined;
      j.append("plan.rejected", { version: s.plan!.version, reason });
      j.append("decision.recorded", { id: o.decisionId ?? newId("dec"), text: `Plan v${s.plan!.version} rejected: ${reason}`, by: "user", at: nowIso() });
      const memId = mem ? this.journalMemory(j, mem) : undefined;
      j.append("approval.cleared", {});
      j.append("mode.changed", { mode: "Clarifying", reason: "plan rejected; re-plan with the engineer's correction" });
      j.snapshot();
      return memId;
    });
  }

  answer(taskId: string, questionId: string, text: string, remember?: { generality: Generality; appliesWhen?: string; kind?: MemoryKind; title?: string }, o: { expect?: { questionDigest?: string }; decisionId?: string } = {}): Promise<string | undefined> {
    return this.withTask(taskId, async (j) => {
      if (o.decisionId && j.state.decisions.some((d) => d.id === o.decisionId)) return undefined;
      if (o.expect) checkQuestionBinding(j.state, { taskId, questionId, ...o.expect });
      assertAllowed("answer", j.state);
      const q = j.state.questions.find((x) => x.id === questionId);
      if (!q) throw new TransitionRefused(`unknown question ${questionId}`);
      if (q.answer !== undefined) throw new TransitionRefused(`question ${questionId} is already answered`);
      const mem = remember ? this.storeMemory(j, text, { ...remember, kind: remember.kind ?? "decision", context: `Question: ${q.text}`, key: `answer:${j.state.id}:${questionId}` }) : undefined;
      j.append("question.answered", { id: questionId, answer: text });
      const decisionId = o.decisionId ?? newId("dec");
      j.append("decision.recorded", { id: decisionId, text: `Answer to "${q.text}": ${text}`, by: "user", at: nowIso() });
      // Phase 4: a material answer (requirement, business, security, architecture; or unclassified) is a
      // requirement the acceptance criteria must cover, not only context for the Reasoner.
      if ((q.kind ?? "requirement") !== "technical") {
        j.append("requirement.recorded", { id: `R${(j.state.requirements ?? []).length + 1}`, text: `${q.text} → ${text}`, source: "answer", decisionId, questionId });
      }
      const memId = mem ? this.journalMemory(j, mem) : undefined;
      if (j.state.mode === "Waiting" && j.state.questions.every((x) => x.answer !== undefined)) {
        j.append("mode.changed", { mode: j.state.resumeMode ?? "Clarifying", reason: "questions answered" });
      }
      j.snapshot();
      return memId;
    });
  }

  /** Store an engineer correction/decision as authoritative memory (user-stated). Idempotent by `key`; may throw (nothing journaled). */
  private storeMemory(j: Journal<TaskState>, text: string, o: { generality: Generality; appliesWhen?: string; kind: MemoryKind; title?: string; context: string; rationale?: string; supersedes?: string[]; key?: string; scope?: string }): MemoryRecord {
    const project = this.rt.project(j.state.projectId);
    // ME-06 / Phase 4: an engineer's memory stays in the project unless the engineer explicitly names a wider scope
    // (`--scope personal|profession:<id>|org:<id>`); nothing is promoted to personal or global rules implicitly.
    const scope = o.scope === "personal" ? "user" : o.scope ?? `project:${project.id}`;
    const rec: NewRecord = {
      scope, kind: o.kind, generality: o.generality, title: o.title ?? text.split(/[.\n]/)[0].slice(0, 90), statement: text,
      context: `${j.state.title} — ${o.context}`.slice(0, 1000), rationale: o.rationale ?? "Stated by the engineer during task review.", alternatives: [],
      appliesWhen: o.appliesWhen ?? `tasks in project ${project.id}`, notWhen: "", authority: "user-stated",
      provenance: [{ taskId: j.state.id, seq: j.lastSeq, kind: o.kind, at: nowIso() }], tags: [], ...(o.key ? { key: o.key } : {}),
    };
    return o.supersedes?.length ? this.d.memory.supersede(o.supersedes, rec) : this.d.memory.create(rec);
  }

  private journalMemory(j: Journal<TaskState>, r: MemoryRecord): string {
    j.append("memory.captured", { ids: [r.id] });
    j.append("observation", { kind: "memory", summary: `captured ${r.generality} ${r.kind} ${r.id} (${r.authority}, ${r.scope}): ${r.title}` });
    return r.id;
  }

  remember(taskId: string, text: string, o: { generality: Generality; appliesWhen?: string; kind?: MemoryKind; title?: string; rationale?: string; supersedes?: string[]; scope?: string }): Promise<string> {
    return this.withTask(taskId, (j) => { assertAllowed("remember", j.state); return this.journalMemory(j, this.storeMemory(j, text, { ...o, kind: o.kind ?? "correction", context: "explicit instruction" })); });
  }

  /** Engineer-only: raise one budget of one task (recorded as the engineer's decision). Decreases are refused. */
  raiseBudget(taskId: string, field: keyof Budgets, to: number, reason: string): Promise<void> {
    return this.withTask(taskId, (j) => {
      const s = j.state;
      assertAllowed("budget", s);
      if (!(field in s.budgets) && !(field in DEFAULT_BUDGETS)) throw new Error(`unknown budget ${field}`);
      const from = s.budgets[field] ?? DEFAULT_BUDGETS[field] ?? 0;
      if (!Number.isFinite(to) || to <= from) throw new Error(`budget ${field} can only be raised (current ${from})`);
      j.append("decision.recorded", { id: newId("dec"), text: `Budget ${field} raised ${from} → ${to}: ${reason}`, by: "user", at: nowIso() });
      j.append("budget.raised", { field, from, to });
      j.snapshot();
    });
  }

  requestChanges(taskId: string, text: string, requirementsChanged: boolean, o: { decisionId?: string } = {}): Promise<"applied" | "already-applied"> {
    return this.withTask(taskId, (j) => {
      const s = j.state;
      if (o.decisionId && s.decisions.some((d) => d.id === o.decisionId)) return "already-applied" as const;
      assertAllowed("changes", s);
      const decisionId = o.decisionId ?? newId("dec");
      j.append("decision.recorded", { id: decisionId, text: `${requirementsChanged ? "Requirement change" : "Change request"} from the engineer: ${text}`, by: "user", at: nowIso() });
      // L13: an approved change request is a requirement; the plan must represent it in its criteria before work continues.
      const rid = `R${(s.requirements ?? []).length + 1}`;
      j.append("requirement.recorded", { id: rid, text, source: "change-request", decisionId });
      j.append("budget.used", { field: "consecutiveCorrections", delta: 0, reset: true });
      // I5: changed requirements invalidate the approved plan.
      j.append("mode.changed", requirementsChanged ? { mode: "Clarifying", reason: `requirements changed (${rid}); plan must be revised and re-approved` } : { mode: "Executing", reason: `change request ${rid} recorded; the plan must cover it with acceptance criteria before work continues` });
      j.snapshot();
      return "applied" as const;
    });
  }

  /** Resume a Suspended task or a Waiting task whose wait kind allows it (REL-12); refuses with guidance otherwise. */
  resume(taskId: string): Promise<void> {
    return this.withTask(taskId, async (j) => {
      const s = j.state;
      assertAllowed("resume", s);
      if (s.mode === "Waiting" && s.wait === "escalation") return this.resumeEscalation(j);
      const project = this.rt.project(s.projectId);
      acquireRepoLock(project.path, s.id);
      if (s.mode === "Waiting" && (s.wait === "quota" || s.wait === "agent-unreachable")) {
        j.append("decision.recorded", { id: newId("dec"), text: `Engineer resumed the task (${s.wait}): ${s.modeReason}`, by: "user", at: nowIso() });
      } else {
        const impl = implementer(s);
        const foreign = impl ? (await this.rt.ext(s.id, "userMessages", this.d.adapter.userMessages(impl.conversationId))).filter((m) => !m.nonce || !s.dispatchOrder.includes(m.nonce)).map((m) => m.id) : [];
        const current = await this.rt.stateId(j);
        j.append("ownership.acknowledged", { messageIds: foreign, stateId: current });
        j.append("observation", { kind: "ownership", summary: `engineer resumed Supervisor ownership; ${foreign.length} manual message(s) and the current workspace candidate (${current.slice(0, 12)}) acknowledged as human-authored` });
      }
      this.resumeTo(j, s, "resumed by the engineer");
      j.snapshot();
    });
  }

  private resumeTo(j: Journal<TaskState>, s: TaskState, reason: string): void {
    if (unresolvedDispatches(j.state).length) {
      j.append("mode.changed", { mode: "Waiting", wait: "uncertain-dispatch", reason: "resolve the superseded/uncertain instruction first (agent-v resolve)", resumeMode: "Executing" });
      return;
    }
    const next: Mode = s.resumeMode && !HUMAN_MODES.includes(s.resumeMode) ? s.resumeMode : "Executing";
    j.append("mode.changed", { mode: next, reason });
  }

  /**
   * Engineer resumes after an escalation. Nothing persisted is rewritten: evidence, counters and
   * sessions stay as they are; the engineer's decision is journaled, and worker failures before it
   * no longer count towards the circuit breaker (the engineer says the cause was addressed).
   */
  private async resumeEscalation(j: Journal<TaskState>): Promise<void> {
    const s = j.state;
    acquireRepoLock(this.rt.project(s.projectId).path, s.id);
    j.append("decision.recorded", { id: newId("dec"), text: `Engineer resumed the task after the escalation: ${s.modeReason}`, by: "user", at: nowIso() });
    j.append("escalation.resumed", { reason: s.modeReason ?? "" });
    this.resumeTo(j, s, "resumed by the engineer after escalation");
    j.snapshot();
  }

  release(taskId: string): Promise<void> {
    return this.withTask(taskId, (j) => {
      assertAllowed("release", j.state);
      releaseRepoLock(this.rt.project(j.state.projectId).path, taskId);
      j.append("mode.changed", { mode: "Waiting", wait: "release", reason: "released by the engineer (repository lock released)", resumeMode: j.state.mode === "Suspended" || j.state.mode === "Waiting" ? j.state.resumeMode : j.state.mode });
      j.snapshot();
    });
  }

  /**
   * The engineer takes over the worker conversation. FINAL (HandedOver): the Supervisor never sends to it,
   * never drives the task again; in-flight instructions are abandoned (not resent); the workspace is kept.
   */
  handover(taskId: string): Promise<void> {
    return this.withTask(taskId, (j) => {
      assertAllowed("handover", j.state);
      const impl = [...j.state.workers].reverse().find((w) => w.role === "implementer" && (w.status === "active" || w.status === "unusable"));
      for (const d of activeDispatches(j.state)) j.append("dispatch.state", { id: d.id, state: "ABANDONED", note: "handed over to the engineer; never resent by the Supervisor", at: nowIso() });
      if (impl) j.append("worker.status", { conversationId: impl.conversationId, status: "detached" });
      j.append("observation", { kind: "ownership", summary: `worker conversation ${impl?.conversationId ?? "-"} handed over to the engineer; the Supervisor will never send to it again. Workspace kept at ${j.state.workspace?.path ?? "-"}` });
      releaseRepoLock(this.rt.project(j.state.projectId).path, taskId);
      j.append("mode.changed", { mode: "HandedOver", reason: "handed over to the engineer (final)" });
      j.snapshot();
    });
  }

  /**
   * Engineer decision for an UNCERTAIN/SUPERSEDED instruction. The message is NEVER re-prompted on its
   * session (the server would re-run it from its cursor): the session is retired as unusable.
   *  - abandon: the instruction is dropped.
   *  - rerun: the engineer inspected the workspace and wants the instruction executed again; it is sent as
   *    a NEW instruction (new nonce) on a NEW implementer session in the same workspace, marked as such.
   */
  resolve(taskId: string, dispatchId: string, how: "rerun" | "abandon"): Promise<void> {
    return this.withTask(taskId, async (j) => {
      assertAllowed("resolve", j.state);
      const d = j.state.dispatches[dispatchId];
      if (!d || (d.state !== "UNCERTAIN" && d.state !== "SUPERSEDED")) throw new TransitionRefused(`dispatch ${dispatchId} is not uncertain/superseded`);
      // The decision is durable first; the dispatch keeps its id, result, submissions and session (provenance).
      j.append("dispatch.state", { id: d.id, state: "ABANDONED", note: how === "rerun" ? "engineer approved a recovery as a NEW instruction on a new session; this message is never re-prompted" : "engineer abandoned the instruction", at: nowIso() });
      j.append("worker.status", { conversationId: d.conversationId, status: "unusable" });
      await this.workers.fenceSession(j, d.conversationId);
      if (how === "rerun" && d.role === "implementer" && d.kind === "message") {
        j.append("rerun.requested", { fromDispatch: d.id, text: d.text.replace(/^\[sv:[^\]]+\]\n/, "") });
      }
      j.append("decision.recorded", { id: newId("dec"), text: `Uncertain instruction ${d.id}: ${how}`, by: "user", at: nowIso() });
      if (!unresolvedDispatches(j.state).length && j.state.mode === "Waiting" && j.state.wait === "uncertain-dispatch") j.append("mode.changed", { mode: "Executing", reason: `uncertain instruction resolved (${how})` });
      j.snapshot();
    });
  }

  /**
   * Cancel. If another process drives the task (it holds the kernel task lock), a durable cancel request is
   * written; that process honours it at its next bounded wait. Otherwise the task is cancelled here.
   */
  async cancel(taskId: string): Promise<"cancelled" | "requested"> {
    if (!existsSync(join(paths.task(taskId), "journal.jsonl"))) throw new Error(`unknown task ${taskId}`);
    assertAllowed("cancel", Journal.peek(paths.task(taskId), reduce, emptyTask));
    let lock: ReturnType<typeof acquireFileLock>;
    try { lock = acquireFileLock(join(paths.task(taskId), "lock"), { purpose: `cancel ${taskId}` }); } catch (e) {
      if (!(e instanceof LockHeldError)) throw e;
      writeFileSync(join(paths.task(taskId), "cancel-requested"), nowIso());
      return "requested";
    }
    try {
      const j = this.journal(taskId);
      assertAllowed("cancel", j.state);
      await this.doCancel(j, "cancelled by the engineer");
      return "cancelled";
    } finally { lock.release(); }
  }

  /** Interrupt and abandon in-flight work (never resent), stop every worker process, release the lock. */
  /**
   * End a task in a final mode: Cancelled (the engineer) or Failed (the absolute lifetime boundary, L14).
   * In-flight work is interrupted and abandoned (never resent), workers are stopped, the lock is released and
   * the workspace is kept for inspection.
   */
  private async doCancel(j: Journal<TaskState>, reason: string, mode: "Cancelled" | "Failed" = "Cancelled"): Promise<void> {
    const project = this.rt.project(j.state.projectId);
    for (const d of activeDispatches(j.state)) {
      await this.rt.ext(j.state.id, "interrupt", this.d.adapter.interrupt(d.conversationId), 15_000, true).catch(() => undefined);
      j.append("dispatch.state", { id: d.id, state: "ABANDONED", note: `${mode === "Failed" ? "the task failed" : "cancelled by the engineer"}; execution may have partially happened; never resent`, at: nowIso() });
    }
    for (const w of j.state.workers.filter((x) => x.status === "active" || x.status === "unusable")) {
      const sweep = await sweepWorker(this.workers.workerIdOf(w), this.rt.workRepo(j.state, project));
      j.append("observation", { kind: "cancel", summary: `worker ${w.conversationId}: killed ${sweep.killed.length} process(es); survivors ${sweep.survivors.length}` });
      j.append("worker.status", { conversationId: w.conversationId, status: "closed" });
    }
    // P5B-N3: every worker of a final task is retired, including ones closed earlier (idempotent).
    for (const w of j.state.workers) this.workers.retire(j, w, mode === "Failed" ? "task failed" : "task cancelled");
    releaseRepoLock(project.path, j.state.id);
    if (j.state.workspace && !j.state.workspaceRemoved) j.append("observation", { kind: "workspace", summary: `workspace retained for inspection at ${j.state.workspace.root}; your checkout ${project.path} was never written. Remove it with \`agent-v workspace remove ${j.state.id}\`` });
    j.append("mode.changed", { mode, reason });
    rmSync(join(paths.task(j.state.id), "cancel-requested"), { force: true });
    j.snapshot();
  }

  /**
   * The engineer approves delivery of the EXACT artifact (`artifact` = its sha256, at least 12 characters).
   * Delivery happens only if the candidate is unchanged since verification, has no violations, sensitive
   * changes are acknowledged, and your checkout is identical to its recorded baseline. It is write-ahead
   * (`delivery.state applying`), applied to the working tree only (never index, refs or history), and
   * recorded as applied only after independently inspecting the checkout. After an interruption the
   * checkout is inspected first and the artifact is NEVER re-applied automatically (W-8, W-9).
   */
  async accept(taskId: string, opts: { acknowledgeSensitive?: boolean; artifact?: string; expect?: ArtifactBinding } = {}): Promise<"applied" | "already-applied"> {
    // X0 closure: an experiment's artifact is SCORED, never accepted or delivered. Acceptance is a human act on real
    // work only, so it does not exist in a disposable experiment home (no delivery, no episode, no "Done").
    if (isExperimentHome()) throw new TransitionRefused("experiment artifacts are scored by the broker, never accepted or delivered: acceptance does not exist in a disposable experiment home");
    return this.withTask(taskId, async (j) => {
      const s = j.state;
      if (opts.expect) {
        // The exact candidate presented: same verification, same candidate, full SHA-256 (command layer).
        const done = s.mode === "Done" && s.delivery?.state === "applied" && s.delivery.artifactSha === opts.expect.artifactSha;
        if (done && this.delivery.finalizationComplete(s)) return "already-applied" as const;
        if (!done) checkArtifactBinding(s, opts.expect);
        await this.delivery.accept(j, { ...opts, artifact: opts.expect.artifactSha });
        return "applied" as const;
      }
      await this.delivery.accept(j, opts);
      return "applied" as const;
    });
  }

  /** Engineer command: remove the workspace of a finished or cancelled task (boundary-checked; never the origin). */
  /** Returns false when there was nothing to remove (already removed): no state change is claimed. */
  removeWorkspace(taskId: string): Promise<boolean> {
    return this.withTask(taskId, (j) => {
      const s = j.state;
      assertAllowed("workspace-remove", s);
      if (!s.workspace || s.workspaceRemoved) return false;
      removeWorkspace(s.workspace);
      j.append("workspace.removed", {});
      j.snapshot();
      return true;
    });
  }

  // ================================================================ workspace (revised D4)

  /**
   * Explicit migration of a task created before Phase 3 (compatibility policy). Records R1 from the task, converts
   * legacy text-only records into structured ones ONCE (turn accounting; wait kinds), discovers repository facts and
   * marks the task migrated. Existing evidence stays unbound (the gate refuses it); the approved plan must be revised
   * to cover R1 before any further work, and the engineer approves that revision.
   */
  migrate(taskId: string): Promise<string[]> {
    return this.withTask(taskId, async (j) => {
      assertAllowed("migrate", j.state);
      const s = j.state;
      const converted: string[] = [];
      j.append("requirement.recorded", { id: "R1", text: `${s.title}: ${s.description}`, source: "task" });
      converted.push("R1 recorded from the task title and description");
      // Old journals recorded turn accounting only as observation text; convert it into turn.accounted records.
      for (const e of Journal.readEntries(j.file, { repair: false }).entries) {
        const m = e.type === "observation" ? /^\w+ turn (\S+) completed/.exec((e.data as { summary: string }).summary ?? "") : null;
        if (m && s.dispatches[m[1]]?.state === "COMPLETED" && !(j.state.accountedTurns ?? []).includes(m[1])) {
          j.append("turn.accounted", { dispatchId: m[1] });
          converted.push(`turn ${m[1]} accounting (from legacy observation #${e.seq})`);
        }
      }
      if (s.mode === "Waiting" && s.wait) {
        j.append("mode.changed", { mode: "Waiting", wait: s.wait, reason: s.modeReason ?? "migrated", resumeMode: s.resumeMode });
        converted.push(`wait kind ${s.wait} recorded explicitly (was derived from the reason text)`);
      }
      if (await this.rt.ensureFacts(j, this.rt.project(s.projectId))) converted.push("repository facts discovered");
      else converted.push("no repository facts (no workspace): this task cannot be delivered; retry it as a new task");
      j.append("task.migrated", { from: "pre-phase-3", converted });
      j.append("observation", { kind: "migration", summary: `migrated: ${converted.join("; ")}. Legacy evidence is not reused; the plan must cover R1 before work continues.` });
      j.snapshot();
      return converted;
    });
  }

  /** The engineer closes a blocking finding without a code change (an authorized human decision; never automatic). */
  dismissFinding(taskId: string, findingId: string, reason: string, disposition?: DismissalDisposition): Promise<void> {
    return this.withTask(taskId, (j) => {
      assertAllowed("finding", j.state);
      const f = (j.state.findings ?? []).find((x) => x.id === findingId);
      if (!f || f.status !== "open") throw new TransitionRefused(`finding ${findingId} is not open`);
      if (!reason.trim()) throw new TransitionRefused("a reason is required");
      // Stage 3a: WHY it was dismissed (false positive, changed requirement, preference, accepted trade-off, accepted
      // risk). Optional; without it learning treats the dismissal as no evidence about the reviewer.
      if (disposition !== undefined && !(DISMISSAL_DISPOSITIONS as readonly string[]).includes(disposition)) throw new TransitionRefused(`unknown disposition ${disposition}; one of: ${DISMISSAL_DISPOSITIONS.join(", ")}`);
      const decisionId = newId("dec");
      j.append("decision.recorded", { id: decisionId, text: `Blocking finding ${findingId} dismissed by the engineer${disposition ? ` (${disposition})` : ""}: ${reason}`, by: "user", at: nowIso() });
      j.append("finding.dismissed", { id: findingId, reason, decisionId, ...(disposition ? { disposition } : {}) });
      j.snapshot();
    });
  }

  async run(taskId: string, opts: { maxIterations?: number } = {}): Promise<TaskState> {
    return this.withTask(taskId, async (j) => {
      assertAllowed("run", j.state);
      // L14: active time is accounted from journaled run boundaries. Stage 0: each run records its provenance
      // (Supervisor source and configuration digests) so evaluations remain comparable across versions.
      j.append("run.started", { pid: process.pid, ...(await this.provenance(j.state.projectId)) });
      // D4: a heartbeat bounds the unaccounted tail of a crash to one interval, even during long waits.
      const beat = setInterval(() => { try { j.append("run.heartbeat", {}); } catch { /* poisoned journal: the run is failing anyway */ } }, HEARTBEAT_MS);
      beat.unref();
      try {
        await this.loop(j, opts.maxIterations ?? 60);
      } catch (e) {
        if (e instanceof SimulatedCrash) throw e;
        if (e instanceof CancelRequested || (this.rt.cancelRequested(taskId) && !TERMINAL_MODES.includes(j.state.mode))) {
          await this.doCancel(j, "cancelled by the engineer");
          return j.state;
        }
        j.append("observation", { kind: "error", summary: `engine error: ${redact(String((e as Error).message)).slice(0, 400)}` });
        throw e;
      } finally {
        clearInterval(beat);
        await this.workers.stopProxies();
        try { j.append("run.ended", {}); } catch { /* poisoned journal: the next process accounts from the last record */ }
        j.snapshot();
      }
      return j.state;
    });
  }

  /** Journals the Reasoner's reported model when it is first seen, or changes, in this process (provenance only). */
  private readonly reasonerModelSeen = new Map<string, string>();
  private observeReasonerModel(j: Journal<TaskState>, m: { resolved?: string; used?: string[] } | undefined): void {
    if (!m || (!m.resolved && !m.used?.length)) return; // nothing reported (e.g. a fixture Reasoner): run.started already says unknown
    const resolved = m.resolved ?? (m.used?.length === 1 ? m.used[0] : UNKNOWN);
    const alsoUsed = (m.used ?? []).filter((x) => x !== resolved);
    const key = `${resolved}|${alsoUsed.join(",")}`;
    if (this.reasonerModelSeen.get(j.state.id) === key) return;
    this.reasonerModelSeen.set(j.state.id, key);
    j.append("model.observed", { role: "reasoner", requested: this.d.cfg.claude.reasonerModel, resolved, ...(alsoUsed.length ? { alsoUsed } : {}), source: "claude-cli stream" });
  }

  /** Never fails a run: provenance that cannot be established is recorded as absent (or, field by field, as unknown). */
  private async provenance(projectId: string): Promise<{ environment?: RunEnvironment }> {
    try {
      let project: ProjectConfig | undefined;
      try { project = this.rt.project(projectId); } catch { project = undefined; }
      const spec = this.d.engines[this.d.defaultEngine]?.adapter?.spec;
      let agentServer: { version?: string; sdkVersion?: string } | undefined;
      try { agentServer = await this.d.agentServerInfo?.(); } catch { agentServer = undefined; }
      return { environment: runEnvironment(this.d.cfg, project, { reasonerCli: this.d.reasonerCliVersion?.(), workerAdapter: spec ? `${spec.name}@${spec.version}` : undefined, agentServer }) };
    } catch { return {}; }
  }

  private async loop(j: Journal<TaskState>, maxIterations: number): Promise<void> {
    const project = this.rt.project(j.state.projectId);
    // A durable cancel request wins over everything, including human-wait modes (REL-09).
    if (this.rt.cancelRequested(j.state.id)) { await this.doCancel(j, "cancelled by the engineer"); return; }
    // L14: the absolute lifetime is an independent boundary. Beyond it the task is Failed (final; retry as a new task).
    const expired = lifetimeExceeded(j.state, this.rt.now());
    // D3: expiry ends AUTONOMOUS execution only. A delivery in progress or a task awaiting your acceptance is
    // finished or decided by you (accept), never failed underneath you.
    const humanOwned = j.state.mode === "ReadyForReview" || (!!j.state.delivery && ["approved", "applying", "applied", "uncertain"].includes(j.state.delivery.state));
    if (expired && humanOwned) { j.append("observation", { kind: "budget", summary: `${expired}; no autonomous execution. ${j.state.delivery ? "Finish the delivery with `agent-v accept`." : "Accept or request changes."}` }); return; }
    if (expired) { await this.doCancel(j, `${expired}; the task is final. Inspect the workspace, then retry with \`agent-v task retry ${j.state.id}\``, "Failed"); return; }
    this.d.memory.recover();
    this.hydrateRetry(j);
    if (!(await this.ensureSelfTest(j))) return;
    // In-flight work is reconciled only for modes that may drive workers; never for terminal tasks (REL-01).
    if (!HUMAN_MODES.includes(j.state.mode) || (j.state.mode === "Waiting" && j.state.wait === "agent-unreachable")) {
      await this.workers.reconcileActive(j, project);
      await this.evidence.recoverReviews(j, project);
    }

    let rejectedInARow = 0;
    for (let i = 0; i < maxIterations; i++) {
      const s = j.state;
      if (this.rt.cancelRequested(s.id)) { await this.doCancel(j, "cancelled by the engineer"); return; }
      if (HUMAN_MODES.includes(s.mode)) return;
      if (s.mode === "Executing" && s.pendingRerun) { await this.workers.dispatchRerun(j, project); continue; }
      if (s.mode === "Executing" && !(await this.checkOwnership(j, project))) return;
      if (s.mode === "Executing" && !Object.keys(this.d.engines).length) {
        this.rt.escalate(j, "no worker engine is enabled (prerequisite P1: the Claude token file is missing or insecure)", ["run `claude setup-token` yourself, store the token at the configured path with mode 0600, then `agent-v run`"]);
        return;
      }
      const exhausted = budgetExhaustion(s, this.rt.now());
      if (exhausted) { this.rt.escalate(j, exhausted, ["raise the budget and resume", "request changes", "cancel the task"]); return; }
      // Circuit breaker: an unchanged infrastructure failure is escalated deterministically,
      // never handed back to the Reasoner to rediscover.
      const trip = breakerTrip(s);
      if (trip) {
        this.rt.escalate(j, `worker circuit breaker: ${trip.count} consecutive worker turn(s) failed with the same root cause (${trip.failure.cls}: ${trip.failure.signature})`, ["fix the underlying cause (see Recovery), then `agent-v resume <task>`", "cancel the task"]);
        return;
      }

      const facts = await this.rt.ensureFacts(j, project);
      const mem = await this.rt.memoryFor(j, project, facts);
      if (!facts && s.workspace && !s.workspaceRemoved && s.mode === "Clarifying") {
        this.rt.escalate(j, "repository facts could not be discovered; a plan would not be grounded in the repository", ["check the workspace, then `agent-v resume <task>`", "cancel"]);
        return;
      }
      const allowed = MODE_ACTIONS[j.state.mode];
      const lastWorker = [...s.dispatchOrder].reverse().map((id) => s.dispatches[id]).find((d) => d.result?.finalText)?.result?.finalText;
      // D10: contradictory engineer rules are the engineer's decision; never resolved silently.
      if (mem.conflicts.length) {
        this.rt.escalate(j, `contradictory engineer rules apply to this task: ${mem.conflicts.map((c) => `${c.ids.join(" vs ")} (${c.subject})`).join("; ")}`, ["supersede one with `agent-v remember <task> \"...\" --supersedes <id> --generality ...`, or `agent-v memory invalidate <id>`, then `agent-v resume <task>`"]);
        return;
      }
      const assemblyStart = performance.now();
      const assembled = assembleContext(j.state, {
        memory: mem.lines, projectSummary: `${project.id} (${project.kind}); workers work in the isolated workspace ${this.rt.workRepo(s, project)} (never in ${project.path}); verify: ${project.verify.map((v) => v.argv.join(" ")).join(" && ")}`,
        allowed, lastWorkerMessage: lastWorker, now: this.rt.now(),
        factsText: facts ? renderFacts(facts) : undefined, memoryWarnings: facts ? memoryContradictions(mem.text, facts) : [],
        ...(this.d.skills ? { skills: this.d.skills } : {}),
      });
      const assemblyMs = performance.now() - assemblyStart;
      // D2: mandatory context (requirements, criteria, decisions, policies, findings, rules) is never cut; if it
      // cannot fit, the Reasoner is not called at all (fail closed).
      if (assembled.overflow) {
        this.rt.escalate(j, assembled.overflowReason ?? `mandatory context (${assembled.mandatoryChars} characters) exceeds the safe limit; the Reasoner was not called and nothing was truncated`, ["shorten the task description or requirements, or split the task", "cancel"]);
        return;
      }
      const pack = assembled.text;
      j.append("budget.used", { field: "reasonerCalls", delta: 1 });
      const n = j.state.used.reasonerCalls;
      const r = await nextAction(this.d.reasoner, pack, allowed);
      atomicWrite(reasoningLogPath(paths.task(s.id), n), JSON.stringify({ at: nowIso(), reasoner: this.d.reasoner.name, mode: s.mode, allowed, pack: redact(pack), output: r.out.raw, error: r.error, costUsd: r.out.costUsd, usage: r.out.usage, purpose: assembled.purpose, contextMs: Math.round((assemblyMs) * 100) / 100, contextChars: assembled.chars, mandatoryChars: assembled.mandatoryChars, criticalChars: assembled.criticalChars, contextBudget: assembled.budget, sections: assembled.sections, rateLimit: r.out.rateLimit, durationMs: r.out.durationMs, model: r.out.model }, null, 2));
      this.observeReasonerModel(j, r.out.model);
      if (r.out.rateLimit?.fiveHourUtilization !== undefined && r.out.rateLimit.fiveHourUtilization >= 0.85) {
        j.append("mode.changed", { mode: "Waiting", wait: "quota", reason: `subscription quota: five-hour window ${(r.out.rateLimit.fiveHourUtilization * 100).toFixed(0)}% used; resets at ${r.out.rateLimit.resetsAt ? new Date(r.out.rateLimit.resetsAt * 1000).toISOString() : "?"}`, resumeMode: s.mode });
        return;
      }
      if (!r.action) {
        j.append("observation", { kind: "reasoner-error", summary: r.error ?? "no action" });
        const recentErrors = j.state.observations.slice(-3).filter((o) => o.kind === "reasoner-error").length;
        if (recentErrors >= 3) { this.rt.escalate(j, "the Reasoner failed to produce a valid action 3 times in a row", ["check `claude -p` health and resume"]); return; }
        continue;
      }
      const a = r.action;
      const ctx: PolicyContext = {
        ownsRepoLock: ownsRepo(project.path, s.id), enabledEngines: Object.keys(this.d.engines),
        bindingMemoryIds: mem.binding.map((m) => m.id), shownMemoryIds: mem.shownIds, forbiddenPaths: project.forbiddenPaths, now: this.rt.now(),
        ...(facts ? { repo: { identity: facts.identity.baseHead, files: facts.files, configKeys: facts.configKeys, factIds: facts.facts.map((f) => f.id) } } : {}),
      };
      const verdict = validateAction(a, j.state, ctx);
      j.append("observation", { kind: "action", summary: `${a.type} proposed: ${a.rationale.slice(0, 200)}${verdict.ok ? "" : ` → REJECTED by policy: ${verdict.reason}`}` });
      if (!verdict.ok) {
        // Stage 0: the same rejection as a structured record (the observation above stays for display).
        j.append("policy.rejected", { action: a.type, code: verdict.code, reason: redact(verdict.reason).slice(0, 600), forceEscalate: !!verdict.forceEscalate, consecutive: rejectedInARow + 1 });
        if (verdict.forceEscalate) { this.rt.escalate(j, verdict.reason, ["resolve the blocking condition, then `agent-v resume <task>`"]); return; }
        if (++rejectedInARow >= MAX_POLICY_REJECTIONS) { this.rt.escalate(j, `the Reasoner proposed ${rejectedInARow} actions in a row that policy rejected (last: ${verdict.reason})`, ["inspect the task state and decide how to proceed, then `agent-v resume <task>`"]); return; }
        continue;
      }
      rejectedInARow = 0;
      await this.execute(j, project, a, verdict.requiresApproval, mem.binding.map((m) => `[${m.id}] ${m.title}: ${m.statement}`));
    }
    j.append("observation", { kind: "loop", summary: `iteration limit reached in this run (${maxIterations}); run again to continue` });
  }

  private async ensureSelfTest(j: Journal<TaskState>): Promise<boolean> {
    this.selfTest ??= await sandboxSelfTest(this.d.sandbox, { agentServerPort: Number(new URL(this.d.cfg.agentServer.url).port || 80) });
    if (this.selfTest.ok) return true;
    const failed = this.selfTest.checks.filter((c) => !c.pass).map((c) => `${c.probe} (${c.outcome}: ${c.detail})`);
    this.rt.escalate(j, `sandbox self-test failed — refusing to run workers or verification unconfined: ${this.selfTest.error ?? failed.join("; ")}`, ["fix the sandbox provider and run again"]);
    return false;
  }

  // ================================================================ ownership

  private async checkOwnership(j: Journal<TaskState>, project: ProjectConfig): Promise<boolean> {
    const s = j.state;
    if (!ownsRepo(project.path, s.id)) {
      j.append("ownership.suspended", { reasons: ["the Supervisor no longer holds the repository lock"], resumeMode: s.mode });
      return false;
    }
    const impl = implementer(s);
    if (!impl || activeDispatches(s).length) return true;
    const known = new Set(s.dispatchOrder);
    const ack = new Set(s.acknowledgedMessages);
    const rethrowCancel = (e: unknown) => { if (e instanceof CancelRequested) throw e; return undefined; };
    const msgs = await this.rt.ext(s.id, "userMessages", this.d.adapter.userMessages(impl.conversationId)).catch(rethrowCancel);
    const snap = await this.rt.ext(s.id, "snapshot", this.d.adapter.snapshot(impl.conversationId)).catch(rethrowCancel);
    const current = await this.rt.stateId(j);
    const check = {
      foreignMessages: (msgs ?? []).filter((m) => (!m.nonce || !known.has(m.nonce)) && !ack.has(m.id)).map((m) => ({ id: m.id, text: m.text })),
      unexpectedRun: snap?.executionStatus === "running",
      repoDrift: s.lastKnownStateId !== undefined && current !== s.lastKnownStateId,
    };
    const reasons = interventionReasons(check);
    if (!reasons.length) return true;
    j.append("ownership.suspended", { reasons, resumeMode: s.mode });
    j.append("report.set", { report: report(j.state, `Supervisor suspended itself: ${reasons.join("; ")}`, ["`agent-v resume <task>` to acknowledge the manual changes and continue", "`agent-v handover <task>` to keep control of the worker yourself", "`agent-v cancel <task>`"]) });
    return false;
  }

  // ================================================================ execution

  private async execute(j: Journal<TaskState>, project: ProjectConfig, a: Action, approval: "plan" | "plan-revision" | undefined, binding: string[]): Promise<void> {
    const s = j.state;
    switch (a.type) {
      case "ASK_USER": {
        const qs = a.questions!.map((q) => ({ id: newId("q").slice(0, 12), text: q.text, whyNeeded: q.whyNeeded, kind: q.kind }));
        j.append("questions.asked", { questions: qs });
        j.append("mode.changed", { mode: "Waiting", wait: "questions", reason: `questions for the engineer: ${qs.map((q) => q.id).join(", ")}`, resumeMode: s.mode });
        return;
      }
      case "PROPOSE_PLAN":
      case "REVISE_PLAN": {
        const p = a.plan!;
        // Stable criterion identities; revisions assigned here (never by the Reasoner) against what the engineer approved.
        const { criteria, changes } = reconcileCriteria(lastApprovedCriteria(s), p.criteria.map(({ id, text, evidenceType, requirementIds, regression }) => ({ id, text, evidenceType, requirementIds, regression })));
        const plan: Plan = {
          version: (s.plan?.version ?? 0) + 1, approach: p.approach, steps: p.steps, criteria, touchSet: p.touchSet, risks: p.risks, alternatives: p.alternatives,
          memoryCited: p.memoryCited, memoryNotApplied: p.memoryNotApplied ?? [], facts: p.facts ?? [], factsIdentity: s.facts?.identity,
          assumptions: p.assumptions ?? [], proposedChanges: p.proposedChanges ?? [], configReferences: p.configReferences ?? [], unresolvedDecisions: p.unresolvedDecisions ?? [],
          criteriaChanges: changes, status: "draft",
        };
        j.append("plan.proposed", { plan });
        if (approval) {
          j.append("approval.requested", { kind: approval, ref: `plan-v${plan.version}` });
          j.append("mode.changed", { mode: "AwaitingApproval", reason: `plan v${plan.version} awaits the engineer's approval` });
        } else {
          j.append("plan.approved", { version: plan.version });
          j.append("decision.recorded", { id: newId("dec"), text: `Non-material plan revision v${plan.version} auto-approved by policy`, by: "policy", at: nowIso() });
        }
        return;
      }
      case "DELEGATE":
      case "CONTINUE_SESSION": {
        let w = implementer(s);
        if (a.type === "DELEGATE") w = await this.workers.createWorker(j, project, a.engine ?? this.d.defaultEngine, "implementer", false);
        if (!w) return;
        const lastV = s.verifications.at(-1);
        if (a.type === "CONTINUE_SESSION" && lastV && !lastV.passed) j.append("budget.used", { field: "consecutiveCorrections", delta: 1 });
        await this.workers.dispatchAndDrive(j, project, w, this.rt.instructionText(j.state, a.instruction!, binding));
        return;
      }
      case "RUN_VERIFICATION":
        await this.evidence.quiesceAndVerify(j, project);
        return;
      case "REQUEST_REVIEW":
        await this.evidence.review(j, project, a.engine ?? this.d.defaultEngine, a.reviewScope!, a.reviewFocus ?? []);
        return;
      case "INVESTIGATE":
        await this.evidence.investigate(j, project, a.investigateQuestion!);
        return;
      case "UPDATE_MEMORY": {
        const m = a.memory!;
        const rec = this.d.memory.create({
          scope: `project:${project.id}`, kind: m.kind, generality: m.generality, title: m.title, statement: m.statement, context: `task ${s.id}`,
          rationale: m.rationale, alternatives: [], appliesWhen: m.appliesWhen, notWhen: "", authority: "agent-claimed",
          provenance: [{ taskId: s.id, seq: j.lastSeq, kind: "reasoner-proposal", at: nowIso() }], tags: [],
        });
        j.append("memory.captured", { ids: [rec.id] });
        j.append("observation", { kind: "memory", summary: `stored agent-proposed CANDIDATE ${rec.id} (not authoritative until you confirm it): ${m.title}` });
        return;
      }
      case "ESCALATE":
        this.rt.escalate(j, a.escalation!.reason, a.escalation!.options);
        return;
      case "COMPLETE":
        await this.evidence.complete(j, project, a);
        return;
    }
  }
}

export { TERMINAL_MODES };
