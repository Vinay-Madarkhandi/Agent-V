// Task state model and the PURE reducer that rebuilds it from the journal.
// Nothing here performs I/O; every state change is a journaled event.
import type { JournalEntry } from "./journal.ts";
import type { Budgets } from "./config.ts";
import type { WorkspaceRecord } from "./workspace/workspace.ts";
import { advanceTime, type TimeState } from "./core/budget.ts";
import { normalizeText } from "./util/misc.ts";
import type { RunEnvironment } from "./core/provenance.ts";

export type Mode =
  | "Clarifying" | "AwaitingApproval" | "Executing" | "Waiting" | "Suspended"
  | "ReadyForReview" | "Done" | "Failed" | "Cancelled" | "HandedOver";

/**
 * Terminal modes are final (REL-01): no command or recovery path ever revives them. Retrying the work
 * means a NEW task with explicit provenance (`retryOf`).
 *   Done       delivered (inspected) and finalized.
 *   Cancelled  stopped by the engineer; in-flight instructions abandoned; workspace retained.
 *   HandedOver the engineer took the worker conversation; the Supervisor never acts on it again.
 *   Failed     reserved: never entered automatically in M1; treated as final if present.
 */
export const TERMINAL_MODES: Mode[] = ["Done", "Failed", "Cancelled", "HandedOver"];

/** Why a task is Waiting, which decides what may resume it (replaces parsing of mode reasons). */
export type WaitKind = "questions" | "escalation" | "release" | "uncertain-dispatch" | "quota" | "agent-unreachable";

/**
 * Version of the derived state shape. Snapshots (task.json) written under another version are
 * ignored and the authoritative journal is replayed in full, so fields the reducer derives from
 * history (e.g. read-only worker usage, review outcomes) are also correct for older tasks.
 */
export const TASK_STATE_SCHEMA = "7";

/** The CLOSED set of evidence types (ME-04): anything else is refused by policy and fails the gate. */
export const EVIDENCE_TYPES = ["test", "diff", "command", "review"] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];
export const isEvidenceType = (t: unknown): t is EvidenceType => typeof t === "string" && (EVIDENCE_TYPES as readonly string[]).includes(t);

/** A model identifier as reported by the component that used it. `resolved` is the literal "unknown" when nothing was reported. */
export interface ModelObservation {
  role: "reasoner" | "worker";
  requested: string;
  resolved: string;
  /** Other model ids the same call reported using (e.g. a CLI's auxiliary model). */
  alsoUsed?: string[];
  source: "claude-cli stream" | "acp session response" | "acp config update";
  conversationId?: string;
}

export interface Criterion {
  id: string;
  text: string;
  evidenceType: EvidenceType;
  /** Requirements (R1, R2, ...) this criterion verifies (Phase 3 coverage). */
  requirementIds?: string[];
  /** Assigned by the Supervisor (never the Reasoner): changes only when the meaning may have changed. */
  revision?: number;
  /** A regression criterion ("existing behaviour X still works") may be shown by pre-existing tests. */
  regression?: boolean;
}

/** An approved requirement: the task itself (R1) or an engineer's change request (L13). */
/** An approved requirement: the task (R1), an engineer's change request (L13) or a material clarification answer (Phase 4). */
/** Phase 5B: `inherited` = an approved task-specific requirement carried over by a retry, with its provenance. */
export interface Requirement { id: string; text: string; source: "task" | "change-request" | "answer" | "inherited"; decisionId?: string; questionId?: string; inheritedFrom?: { taskId: string; ref: string }; at: string; status: "active" | "superseded" }

export type DecisionKind = "requirement" | "business" | "security" | "architecture" | "technical";

export interface Plan {
  version: number;
  approach: string;
  steps: string[];
  criteria: Criterion[];
  touchSet: string[];
  risks: string[];
  alternatives: { option: string; rejectedBecause: string }[];
  memoryCited: string[];
  /** ME-08: binding memory the plan explicitly does not apply, with reasons (persisted for the engineer). */
  memoryNotApplied?: { id: string; reason: string }[];
  /** Verified repository facts the plan relies on (ids from the facts discovered at `factsIdentity`). */
  facts?: string[];
  factsIdentity?: string;
  assumptions?: { id: string; text: string; basis: string }[];
  /** Affected paths: existing files to modify/delete, new files to create (never confused). */
  proposedChanges?: { path: string; action: "create" | "modify" | "delete"; reason: string }[];
  configReferences?: { file: string; key: string; status: "existing" | "new"; valueSource?: { kind: "existing" | "requirement" | "answer" | "assumption"; ref?: string } }[];
  /** Decisions the plan could not resolve. Material ones (business/security/architecture/requirement) block the plan. */
  unresolvedDecisions?: { id: string; question: string; kind: DecisionKind }[];
  /** Computed by the Supervisor against the last approved criteria. */
  criteriaChanges?: { id: string; change: "new" | "modified" | "wording" | "unchanged" | "removed"; fromRevision?: number; toRevision?: number }[];
  status: "draft" | "approved" | "rejected";
  approvedAt?: string;
  rejectionReason?: string;
}

/** `harness`: the X0 experiment authorization stand-in, only in disposable experiment homes; never the engineer. */
export interface Decision { id: string; text: string; rationale?: string; by: "user" | "policy" | "harness"; at: string }

export interface Question { id: string; text: string; whyNeeded?: string; kind?: DecisionKind; answer?: string; answeredAt?: string }

/** A durable blocking review finding (ME-09): open until corrective evidence or an engineer's decision closes it. */
export interface Finding {
  id: string;
  text: string;
  raisedBy: string;
  /** Candidate the finding was raised against. A review of THE SAME candidate can never close it. */
  candidateId: string;
  status: "open" | "resolved" | "dismissed";
  resolution?: { by: "review" | "engineer"; ref: string; candidateId?: string; reason: string; at: string };
}

/** Facts discovered at the baseline (full record in the task's evidence directory, digest-checked). */
export interface FactsRecord { identity: string; file: string; digest: string; factCount: number; metrics: { durationMs: number; filesListed: number; filesRead: number; bytesRead: number } }

/** A review in flight (REL-13): written before the reviewer is dispatched, cleared when its result is recorded. */
export interface PendingReview {
  id: string; candidateId: string; artifactSha: string; criteria: { id: string; revision: number }[]; requirements: string[];
  scope: "full" | "focused"; focus: string[]; snapshotPath: string; snapshotStateId: string; conversationId?: string; at: string;
}

export type DispatchState =
  | "PLANNED"      // journaled, nothing sent
  | "SUBMITTING"   // dispatch attempted (HTTP call may or may not have reached the server)
  | "PERSISTED"    // observed by the server (nonce found), not yet prompted
  | "PROMPTING"    // worker execution observed (inflight == message)
  | "COMPLETED"    // cursor advanced to message + finish observed
  | "FAILED"       // worker error before any tool activity for this message: safe to retry
  | "UNCERTAIN"    // execution may have partially happened; never auto-resent / auto-resumed
  | "SUPERSEDED"   // another message cancelled it (manual intervention)
  | "ABANDONED";   // human resolved an UNCERTAIN/SUPERSEDED intent without re-execution

export const ACTIVE_DISPATCH: DispatchState[] = ["PLANNED", "SUBMITTING", "PERSISTED", "PROMPTING"];

export interface DispatchIntent {
  id: string;
  nonce: string;
  conversationId: string;
  role: WorkerRole;
  kind: "create" | "message";
  text: string;
  state: DispatchState;
  messageId?: string;
  baselineStateId?: string;
  /** Workspace changes (vs the task baseline) when the instruction was issued: path -> "mode:blob". REL-07. */
  baselineFiles?: Record<string, string>;
  /**
   * Submission attempts (REL-08). An attempt is opened by the SUBMITTING write-ahead; its outcome is
   * "accepted" (server acknowledged), "rejected" (definitively not delivered: the server refused it with a
   * 4xx, or no connection was ever established) or "uncertain" (timeout, reset, 5xx, crash). A missing
   * outcome (crash during the POST) is uncertain.
   */
  submissions?: { attempt: number; at: string; outcome?: SubmissionOutcome; detail?: string }[];
  createdAt: string;
  updatedAt: string;
  result?: { finalText?: string; errorCode?: string; detail?: string; toolCalls?: number };
  note?: string;
}

export type WorkerRole = "implementer" | "reviewer" | "investigator";
export type SubmissionOutcome = "accepted" | "rejected" | "uncertain";

export interface WorkerRef {
  conversationId: string;
  role: WorkerRole;
  engine: "claude" | "fake";
  workerDir: string;
  proxyPort: number;
  readOnly: boolean;
  createdAt: string;
  /** unusable: the logical session cannot be safely continued (interrupt not honoured, or retired by a rerun). */
  status: "active" | "detached" | "closed" | "unusable";
}

export interface CommandEvidence { id: string; argv: string[]; exit: number | null; timedOut: boolean; durationMs: number; outputFile: string; outputTail: string }
export interface TestCaseResult { className: string; name: string; status: "passed" | "failed" | "error" | "skipped" }

/** Static + executed test analysis bound to the verified candidate (Phase 3). */
export interface TestAnalysis {
  adapter: string;
  /** Test methods found in the candidate (capped). */
  methods: { id: string; path: string; line: number; disabled: boolean; assertions: number }[];
  /** Per test id: new / changed / unchanged relative to the baseline commit. */
  changes: Record<string, "new" | "changed" | "unchanged">;
  deleted: string[];
  /** Executed (passed/failed/error) test ids; skipped ones are listed separately. */
  executed: number;
  skipped: string[];
  /** New or changed, enabled test methods that did not execute (exclusion or misconfiguration). */
  newNotExecuted: string[];
}

export interface VerificationEvidence {
  id: string;
  /** Present when the project has tests the adapter understands. */
  testAnalysis?: TestAnalysis;
  stateId: string;
  at: string;
  commands: CommandEvidence[];
  tests: TestCaseResult[];
  passed: boolean;
  changedFiles: string[];
  diffStat: string;
  refsEqualBaseline: boolean;
  /** The exact delivery candidate this evidence was produced on (workspace tasks). */
  candidate?: { candidateId: string; artifactSha: string; baseHead: string; patchFile: string; manifestFile: string };
  integrity: {
    scopeViolations: string[]; forbiddenChanges: string[]; testWeakening: string[];
    /** SEC-01/SEC-02: host-executed surfaces, nested repos, escaping symlinks, special files, unreadable or unscannable state. Absent on pre-Phase-1 evidence. */
    securityViolations?: string[];
    /** Changes the engineer must explicitly acknowledge at acceptance (build/execution definitions, new executables, ignored output). */
    sensitiveChanges?: string[];
  };
}

/**
 * passed / blocking: the reviewer ran and returned a verdict (review EVIDENCE).
 * Everything else means no review happened and is never evidence, and never a code finding.
 */
export type ReviewOutcome = "passed" | "blocking" | "infrastructure-failure" | "auth-failure" | "quota-exhausted" | "timeout" | "incomplete";

export interface ReviewEvidence {
  id: string; stateId: string; at: string; blocking: string[]; nonBlocking: string[]; purityOk: boolean; conversationId: string;
  /** Phase 3 binding: the artifact and the exact criteria revisions and requirements the reviewer was shown. */
  artifactSha?: string;
  criteria?: { id: string; revision: number }[];
  requirements?: string[];
  scope?: "full" | "focused";
  focus?: string[];
  /** Findings the reviewer explicitly confirmed fixed (honoured only on a different candidate than they were raised on). */
  resolved?: { id: string; why: string }[];
  /** Independent semantic assessment: do the named tests verify the criterion? */
  coverage?: Record<string, { tests: string[]; covers: boolean; why?: string }>;
  /** Recorded by restart recovery from the reviewer's durable reply (REL-13). */
  recovered?: boolean;
  /** Absent on reviews recorded before outcomes existed; derived by `reviewOutcome` (diagnostics.ts). */
  outcome?: ReviewOutcome;
  failure?: { code: string; cls: string; detail: string };
}

export interface DeliveryState {
  state: "approved" | "applying" | "applied" | "not-applied" | "uncertain";
  artifactSha: string;
  patchFile: string;
  /** Origin fingerprint expected after applying (= the exact candidate snapshot's). */
  expectedStateId: string;
  /** Origin fingerprint immediately before applying. */
  originBefore: string;
  at: string;
  detail?: string;
}

/** Structured completion-gate rejection fed back to the Reasoner (see verify.ts GateProblem). */
export interface GateRejection {
  stateId: string;
  at: string;
  signature: string;
  /** How many consecutive rejections had this exact signature at this state. */
  repeat: number;
  problems: {
    code: string; criterionId?: string; message: string; expectedEvidenceType?: string; receivedEvidenceTypes?: string[]; validRefs?: string[];
    requiresWorkerExecution: boolean; requiresVerification: boolean; requiresReview: boolean; correctableWithoutExecution: boolean;
  }[];
}

export interface Baseline {
  stateId: string; head: string; refs: string; at: string;
  /** Per test file: tests, assertions, disabled tests (evidence/tests.ts analysis). Absent on pre-Stage-0 baselines. */
  testStats?: Record<string, { tests: number; asserts: number; disabled: number }>;
  /** Pre-Stage-0 heuristic counts (kept only so older journals still parse; never compared). */
  testCounts?: Record<string, number>; assertCounts?: Record<string, number>;
  /** Filesystem inventory at approval (SEC-01 detection baseline); absent on baselines recorded before Phase 1. */
  tree?: { file: string; digest: string; entries: number; truncated: boolean };
}

export interface Observation { seq: number; kind: string; summary: string; at: string }

export interface TaskState {
  id: string;
  projectId: string;
  title: string;
  description: string;
  createdAt: string;
  mode: Mode;
  modeReason?: string;
  resumeMode?: Mode;
  plan?: Plan;
  planHistory: Plan[];
  decisions: Decision[];
  constraints: string[];
  questions: Question[];
  pendingApproval?: { kind: "plan" | "plan-revision" | "memory" | "waiver" | "uncertain-dispatch"; ref: string; detail?: string };
  workers: WorkerRef[];
  dispatches: Record<string, DispatchIntent>;
  dispatchOrder: string[];
  baseline?: Baseline;
  verifications: VerificationEvidence[];
  reviews: ReviewEvidence[];
  budgets: Budgets;
  used: { workerTurns: number; reasonerCalls: number; verificationRuns: number; consecutiveCorrections: number; startedAt: string; readOnlyWorkerRuns?: number; workerLaunches?: number };
  /** L14: durable time accounting derived from journal timestamps (core/budget.ts). */
  time?: TimeState;
  /** Set when a task created before Phase 3 was explicitly migrated (`agent-v task migrate`). */
  migratedAt?: string;
  observations: Observation[];
  memoryRetrieved: string[];
  memoryCaptured: string[];
  report?: string;
  acceptedAt?: string;
  /** Last checkout fingerprint the Supervisor accounted for (drift = intervention or stray process). */
  lastKnownStateId?: string;
  /** Non-Supervisor messages a human acknowledged via `resume`. */
  acknowledgedMessages: string[];
  intervention?: string[];
  lastGateRejection?: GateRejection;
  /** Set while mode is Waiting (derived from the mode reason for journals written before WaitKind existed). */
  wait?: WaitKind;
  /** Provenance: this task retries a finished/cancelled one (which is never revived). */
  retryOf?: string;
  /** Phase 5B: what this retry inherited from `retryOf` (recorded once; requirements and decisions, never evidence). */
  inheritance?: { from: string; at: string; requirementIds: string[]; decisionIds: string[] };
  /** An UNCERTAIN instruction the engineer explicitly approved to run again, as a NEW instruction on a new session. */
  pendingRerun?: { fromDispatch: string; text: string };
  /** Message dispatches whose completed turn has been accounted (budget, checkpoint). Recovery uses this, not observations. */
  accountedTurns: string[];
  /** Completed finalization steps after an inspected delivery (each idempotent). */
  finalized: string[];
  /** Supervisor-owned isolated workspace (revised D4). Absent only on tasks created before workspace isolation. */
  workspace?: WorkspaceRecord;
  workspaceRemoved?: boolean;
  /** Delivery of the approved artifact to the human checkout (write-ahead, inspected). */
  delivery?: DeliveryState;
  /** Worker failures before this time were acknowledged by the engineer (resume after escalation). */
  breakerResetAt?: string;
  /** Phase 3: approved requirements (R1 = the task; change requests add more). */
  requirements: Requirement[];
  facts?: FactsRecord;
  findings: Finding[];
  pendingReviews: Record<string, PendingReview>;
  /** Read-only investigation answers, bound to the candidate they were made at (ME-11). */
  investigations: { id: string; question: string; answer: string; candidateId?: string; at: string }[];
}

export function emptyTask(): TaskState {
  return {
    id: "", projectId: "", title: "", description: "", createdAt: "", mode: "Clarifying",
    planHistory: [], decisions: [], constraints: [], questions: [], workers: [], dispatches: {}, dispatchOrder: [],
    verifications: [], reviews: [], accountedTurns: [], finalized: [], requirements: [], findings: [], pendingReviews: {}, investigations: [],
    budgets: { maxWorkerTurns: 0, maxConsecutiveCorrections: 0, turnDeadlineMs: 0, taskWallClockMs: 0, maxReasonerCalls: 0, maxVerificationRuns: 0 },
    used: { workerTurns: 0, reasonerCalls: 0, verificationRuns: 0, consecutiveCorrections: 0, startedAt: "", readOnlyWorkerRuns: 0 },
    observations: [], memoryRetrieved: [], memoryCaptured: [], acknowledgedMessages: [],
  };
}

const MAX_OBSERVATIONS = 40;

// Event payload types (the journal's vocabulary).
export type TaskEvent =
  | { type: "task.created"; data: { id: string; projectId: string; title: string; description: string; constraints: string[]; budgets: Budgets; retryOf?: string } }
  | { type: "mode.changed"; data: { mode: Mode; reason: string; resumeMode?: Mode; wait?: WaitKind } }
  | { type: "questions.asked"; data: { questions: Question[] } }
  | { type: "question.answered"; data: { id: string; answer: string } }
  | { type: "plan.proposed"; data: { plan: Plan } }
  | { type: "plan.approved"; data: { version: number } }
  | { type: "plan.rejected"; data: { version: number; reason: string } }
  | { type: "decision.recorded"; data: Decision }
  | { type: "approval.requested"; data: NonNullable<TaskState["pendingApproval"]> }
  | { type: "approval.cleared"; data: Record<string, never> }
  | { type: "worker.created"; data: WorkerRef }
  | { type: "worker.status"; data: { conversationId: string; status: WorkerRef["status"] } }
  | { type: "dispatch.planned"; data: DispatchIntent }
  | { type: "dispatch.state"; data: { id: string; state: DispatchState; messageId?: string; result?: DispatchIntent["result"]; note?: string; at: string } }
  | { type: "baseline.recorded"; data: Baseline }
  | { type: "verification.recorded"; data: VerificationEvidence }
  | { type: "review.recorded"; data: ReviewEvidence }
  | { type: "budget.used"; data: { field: keyof TaskState["used"]; delta: number; reset?: boolean } }
  // Engineer-authorized budget increase for one task (never a decrease; never decided by the Reasoner).
  | { type: "budget.raised"; data: { field: keyof Budgets; from: number; to: number } }
  | { type: "observation"; data: { kind: string; summary: string } }
  | { type: "memory.retrieved"; data: { ids: string[] } }
  | { type: "memory.captured"; data: { ids: string[] } }
  | { type: "report.set"; data: { report: string } }
  | { type: "task.accepted"; data: Record<string, never> }
  | { type: "ownership.checkpoint"; data: { stateId: string } }
  | { type: "ownership.suspended"; data: { reasons: string[]; resumeMode: Mode } }
  | { type: "ownership.acknowledged"; data: { messageIds: string[]; stateId: string } }
  | { type: "gate.rejected"; data: Omit<GateRejection, "repeat"> }
  | { type: "escalation.resumed"; data: { reason: string } }
  | { type: "workspace.created"; data: WorkspaceRecord }
  | { type: "rerun.requested"; data: { fromDispatch: string; text: string } }
  | { type: "rerun.dispatched"; data: { fromDispatch: string; dispatchId: string; fromSession?: string; workspace?: { stateIdWhenIssued?: string; stateIdNow: string; changedSinceIssued: string[] | "unknown" } } }
  | { type: "dispatch.submission"; data: { id: string; outcome: SubmissionOutcome; detail?: string; at: string } }
  | { type: "turn.accounted"; data: { dispatchId: string } }
  | { type: "finalize.step"; data: { step: string; detail?: string } }
  | { type: "workspace.removed"; data: Record<string, never> }
  | { type: "delivery.state"; data: Omit<DeliveryState, "at"> & { at?: string } }
  | { type: "requirement.recorded"; data: Omit<Requirement, "at" | "status"> }
  | { type: "retry.inherited"; data: { from: string; requirementIds: string[]; decisionIds: string[] } }
  | { type: "run.started"; data: { pid: number; environment?: RunEnvironment } }
  | { type: "run.heartbeat"; data: Record<string, never> }
  /** Stage 2b: an actual model identifier reported by the Reasoner CLI or the worker adapter (provenance only; never drives a decision). */
  | { type: "model.observed"; data: ModelObservation }
  | { type: "evidence.accepted"; data: { candidateId: string; ledgerFile: string; records: number; reused: number } }
  | { type: "policy.rejected"; data: { action: string; code: string; reason: string; forceEscalate: boolean; consecutive: number } }
  | { type: "dispatch.retried"; data: { id: string; kind: "resubmission" | "rerun"; attempt: number; reason: string } }
  | { type: "run.ended"; data: Record<string, never> }
  | { type: "task.migrated"; data: { from: string; converted: string[] } }
  | { type: "facts.discovered"; data: FactsRecord }
  | { type: "review.started"; data: PendingReview }
  | { type: "review.worker"; data: { id: string; conversationId: string } }
  | { type: "finding.dismissed"; data: { id: string; reason: string; decisionId: string; disposition?: "false-positive" | "changed-requirement" | "preference" | "accepted-trade-off" | "risk-accepted" } }
  | { type: "investigation.recorded"; data: { id: string; question: string; answer: string; candidateId?: string } };

/** The plan the engineer last approved: the current plan if approved, else the newest approved one in history. */
export function lastApprovedPlan(s: TaskState): Plan | undefined {
  if (s.plan?.status === "approved") return s.plan;
  return [...(s.planHistory ?? [])].reverse().find((p) => p.status === "approved");
}

/** The reducer: event semantics (reduceEvent) plus durable time accounting from event timestamps (L14). */
export function reduce(s: TaskState, e: JournalEntry): TaskState {
  const n = reduceEvent(s, e);
  const time = advanceTime(s, n, e as unknown as { type: string; ts: string; data: unknown });
  return n === s ? { ...s, time } : { ...n, time };
}

/** Tasks created before Phase 3 have no requirement records; they must be migrated explicitly before driving. */
export const isLegacyTask = (s: TaskState): boolean => !!s.id && !(s.requirements ?? []).length && !s.migratedAt;

function reduceEvent(s: TaskState, e: JournalEntry): TaskState {
  const ev = e as unknown as TaskEvent & { seq: number; ts: string };
  const n: TaskState = { ...s };
  switch (ev.type) {
    case "task.created":
      return { ...emptyTask(), ...ev.data, createdAt: e.ts, mode: "Clarifying", used: { ...emptyTask().used, startedAt: e.ts } };
    case "task.migrated":
      n.migratedAt = e.ts;
      return n;
    case "mode.changed":
      n.mode = ev.data.mode;
      n.modeReason = ev.data.reason;
      n.resumeMode = ev.data.resumeMode;
      n.wait = ev.data.mode === "Waiting" ? ev.data.wait ?? legacyWaitKind(ev.data.reason) : undefined;
      return n;
    case "rerun.requested":
      n.pendingRerun = ev.data;
      return n;
    case "rerun.dispatched":
      n.pendingRerun = undefined;
      return n;
    case "turn.accounted":
      n.accountedTurns = [...(s.accountedTurns ?? []), ev.data.dispatchId];
      return n;
    case "finalize.step":
      n.finalized = [...new Set([...(s.finalized ?? []), ev.data.step])];
      return n;
    case "questions.asked":
      n.questions = [...s.questions, ...ev.data.questions];
      return n;
    case "question.answered":
      n.questions = s.questions.map((q) => (q.id === ev.data.id ? { ...q, answer: ev.data.answer, answeredAt: e.ts } : q));
      return n;
    case "plan.proposed":
      n.planHistory = s.plan ? [...s.planHistory, s.plan] : s.planHistory;
      n.plan = { ...ev.data.plan, status: "draft" };
      return n;
    case "plan.approved":
      if (s.plan && s.plan.version === ev.data.version) n.plan = { ...s.plan, status: "approved", approvedAt: e.ts };
      return n;
    case "plan.rejected":
      if (s.plan && s.plan.version === ev.data.version) n.plan = { ...s.plan, status: "rejected", rejectionReason: ev.data.reason };
      return n;
    case "decision.recorded":
      n.decisions = [...s.decisions, ev.data];
      return n;
    case "approval.requested":
      n.pendingApproval = ev.data;
      return n;
    case "approval.cleared":
      n.pendingApproval = undefined;
      return n;
    case "worker.created":
      n.workers = [...s.workers, ev.data];
      // Read-only workers (investigators, reviewers) count against their own budget, including failed starts.
      if (ev.data.role !== "implementer") n.used = { ...s.used, readOnlyWorkerRuns: (s.used.readOnlyWorkerRuns ?? 0) + 1 };
      // Every launched session counts (L14): replacing a session never resets the count.
      n.used = { ...n.used, workerLaunches: (s.used.workerLaunches ?? 0) + 1 };
      return n;
    case "worker.status":
      n.workers = s.workers.map((w) => (w.conversationId === ev.data.conversationId ? { ...w, status: ev.data.status } : w));
      return n;
    case "dispatch.planned":
      n.dispatches = { ...s.dispatches, [ev.data.id]: ev.data };
      n.dispatchOrder = [...s.dispatchOrder, ev.data.id];
      return n;
    case "dispatch.state": {
      const d = s.dispatches[ev.data.id];
      if (!d) return s;
      // The SUBMITTING write-ahead opens a submission attempt (REL-08).
      const submissions = ev.data.state === "SUBMITTING" ? [...(d.submissions ?? []), { attempt: (d.submissions?.length ?? 0) + 1, at: ev.data.at }] : d.submissions;
      n.dispatches = {
        ...s.dispatches,
        [d.id]: { ...d, state: ev.data.state, messageId: ev.data.messageId ?? d.messageId, result: ev.data.result ?? d.result, note: ev.data.note ?? d.note, updatedAt: ev.data.at, ...(submissions ? { submissions } : {}) },
      };
      return n;
    }
    case "dispatch.submission": {
      const d = s.dispatches[ev.data.id];
      if (!d?.submissions?.length) return s;
      const subs = d.submissions.slice();
      subs[subs.length - 1] = { ...subs[subs.length - 1], outcome: ev.data.outcome, detail: ev.data.detail };
      n.dispatches = { ...s.dispatches, [d.id]: { ...d, submissions: subs } };
      return n;
    }
    case "baseline.recorded":
      n.baseline = ev.data;
      return n;
    case "verification.recorded":
      n.verifications = [...s.verifications, ev.data].slice(-20);
      n.lastGateRejection = undefined; // new evidence: an earlier rejection no longer describes the state
      return n;
    case "review.recorded": {
      n.reviews = [...s.reviews, ev.data].slice(-10);
      n.lastGateRejection = undefined;
      const pending = { ...(s.pendingReviews ?? {}) };
      delete pending[ev.data.id];
      n.pendingReviews = pending;
      n.findings = applyReviewToFindings(s.findings ?? [], ev.data, e.ts);
      return n;
    }
    case "review.started":
      n.pendingReviews = { ...(s.pendingReviews ?? {}), [ev.data.id]: ev.data };
      return n;
    case "review.worker": {
      const r = s.pendingReviews?.[ev.data.id];
      if (r) n.pendingReviews = { ...s.pendingReviews, [r.id]: { ...r, conversationId: ev.data.conversationId } };
      return n;
    }
    case "finding.dismissed":
      n.findings = (s.findings ?? []).map((f) => (f.id === ev.data.id && f.status === "open" ? { ...f, status: "dismissed", resolution: { by: "engineer", ref: ev.data.decisionId, reason: ev.data.reason, at: e.ts } } : f));
      return n;
    case "requirement.recorded":
      n.requirements = [...(s.requirements ?? []), { ...ev.data, at: e.ts, status: "active" }];
      return n;
    case "retry.inherited":
      n.inheritance = { ...ev.data, at: e.ts };
      return n;
    case "facts.discovered":
      n.facts = ev.data;
      return n;
    case "investigation.recorded":
      n.investigations = [...(s.investigations ?? []), { ...ev.data, at: e.ts }].slice(-10);
      return n;
    case "budget.used":
      n.used = { ...s.used, [ev.data.field]: ev.data.reset ? 0 : (s.used[ev.data.field] as number) + ev.data.delta };
      return n;
    case "budget.raised":
      n.budgets = { ...s.budgets, [ev.data.field]: Math.max(s.budgets[ev.data.field] ?? 0, ev.data.to) };
      return n;
    case "observation":
      // Phase 4: observations are display only. Recovery never derives state from their text (legacy journals
      // that recorded accounting only as text are converted once, explicitly, by `agent-v task migrate`).
      n.observations = [...s.observations, { seq: e.seq, kind: ev.data.kind, summary: ev.data.summary, at: e.ts }].slice(-MAX_OBSERVATIONS);
      return n;
    case "memory.retrieved":
      n.memoryRetrieved = [...new Set([...s.memoryRetrieved, ...ev.data.ids])];
      return n;
    case "memory.captured":
      n.memoryCaptured = [...new Set([...s.memoryCaptured, ...ev.data.ids])];
      return n;
    case "report.set":
      n.report = ev.data.report;
      return n;
    case "task.accepted":
      n.acceptedAt = e.ts;
      return n;
    case "ownership.checkpoint":
      n.lastKnownStateId = ev.data.stateId;
      return n;
    case "ownership.suspended":
      n.intervention = ev.data.reasons;
      n.mode = "Suspended";
      n.modeReason = ev.data.reasons.join("; ");
      n.resumeMode = ev.data.resumeMode;
      return n;
    case "gate.rejected": {
      const prev = s.lastGateRejection;
      n.lastGateRejection = { ...ev.data, repeat: prev && prev.signature === ev.data.signature && prev.stateId === ev.data.stateId ? prev.repeat + 1 : 1 };
      return n;
    }
    case "escalation.resumed":
      n.breakerResetAt = e.ts;
      return n;
    case "workspace.created":
      n.workspace = ev.data;
      n.workspaceRemoved = false;
      return n;
    case "workspace.removed":
      n.workspaceRemoved = true;
      return n;
    case "delivery.state":
      n.delivery = { ...ev.data, at: ev.data.at ?? e.ts };
      return n;
    case "ownership.acknowledged":
      n.acknowledgedMessages = [...new Set([...s.acknowledgedMessages, ...ev.data.messageIds])];
      n.lastKnownStateId = ev.data.stateId;
      n.intervention = undefined;
      return n;
    default:
      return s;
  }
}


/**
 * Findings lifecycle (ME-09). A review's blocking items open findings (an identical open finding is not
 * duplicated). A finding is RESOLVED by a review only when that review (a) produced a verdict, (b) was made
 * on a DIFFERENT candidate than the finding (the code changed: corrective evidence exists) and (c) explicitly
 * names the finding as fixed. A generic pass never closes anything; re-reviewing the same candidate cannot.
 */
export function applyReviewToFindings(findings: Finding[], r: ReviewEvidence, at: string): Finding[] {
  // Legacy reviews (no outcome) are verdicts unless they carry the old "no result" marker (no review happened).
  const NO_RESULT = "review produced no parsable REVIEW_RESULT";
  const verdict = r.outcome ? r.outcome === "passed" || r.outcome === "blocking" : !(r.blocking.length === 1 && r.blocking[0] === NO_RESULT);
  if (!verdict) return findings;
  let out = findings.map((f) => {
    const res = r.resolved?.find((x) => x.id === f.id);
    if (f.status !== "open" || !res || r.stateId === f.candidateId) return f;
    return { ...f, status: "resolved" as const, resolution: { by: "review" as const, ref: r.id, candidateId: r.stateId, reason: res.why, at } };
  });
  if (r.outcome === "blocking" || (!r.outcome && r.blocking.length)) {
    for (const b of r.blocking) {
      if (out.some((f) => f.status === "open" && normalizeText(f.text) === normalizeText(b))) continue;
      out = [...out, { id: `BF-${out.length + 1}`, text: b, raisedBy: r.id, candidateId: r.stateId, status: "open" }];
    }
  }
  return out;
}

export const openFindings = (s: TaskState): Finding[] => (s.findings ?? []).filter((f) => f.status === "open");

/** Wait kind for journals written before WaitKind existed (their reasons had fixed prefixes). */
export function legacyWaitKind(reason: string | undefined): WaitKind {
  const r = reason ?? "";
  if (r.startsWith("questions for the engineer")) return "questions";
  if (r.startsWith("released")) return "release";
  if (r.startsWith("subscription quota")) return "quota";
  if (r.startsWith("Agent Server unreachable")) return "agent-unreachable";
  if (/^instruction \S+ is (UNCERTAIN|SUPERSEDED)/.test(r)) return "uncertain-dispatch";
  return "escalation";
}

export const activeDispatches = (s: TaskState): DispatchIntent[] =>
  s.dispatchOrder.map((id) => s.dispatches[id]).filter((d) => ACTIVE_DISPATCH.includes(d.state));

export const unresolvedDispatches = (s: TaskState): DispatchIntent[] =>
  s.dispatchOrder.map((id) => s.dispatches[id]).filter((d) => d.state === "UNCERTAIN" || d.state === "SUPERSEDED");

export const implementer = (s: TaskState): WorkerRef | undefined =>
  [...s.workers].reverse().find((w) => w.role === "implementer" && w.status === "active");
