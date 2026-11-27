// Cross-task results ledger (Stage 0): a READ-ONLY aggregation of engineering outcomes over every task
// journal in this Supervisor home. No new store: the journals are the record; the ledger is derived on
// demand and never written back, so it cannot influence tasks, memory or independent evaluations.
//
// It records what the Supervisor itself can observe. Independent evaluation results (held-out tests,
// human assessment) stay outside it by design: the learning system must not see or shape its benchmark.
import { listTaskIds, readJournal } from "./api/read-model.ts";
import { reduce, emptyTask, type Mode, type TaskState } from "./state.ts";
import { taskMetrics, type TaskMetrics } from "./metrics.ts";
import { sourceDigest, type RunEnvironment } from "./core/provenance.ts";
import { Journal, type JournalEntry } from "./journal.ts";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { supervisorHome } from "./config.ts";
import { CLASSES, readClassifications, statusBySubject, type ObservationClass, type SubjectStatus } from "./evidence/classification.ts";

export type Outcome = "done" | "failed" | "cancelled" | "handed-over" | "open";

export interface LedgerRow {
  taskId: string;
  projectId: string;
  title: string;
  retryOf?: string;
  createdAt: string;
  lastActivityAt?: string;
  /** Journal integrity; a corrupt journal yields an empty row rather than a guess. */
  integrity: "ok" | "torn-tail" | "corrupt";
  outcome: Outcome;
  mode: Mode;
  delivery?: { state: string; artifactSha: string };
  /** Distinct provenance of the runs that worked on this task (Stage 0 onwards). */
  provenance: {
    runs: number; runsWithoutProvenance: number;
    environments: (Pick<RunEnvironment, "sourceDigest" | "configDigest" | "reasonerCli" | "workerAdapter"> & { agentServer?: string })[];
    /** Stage 2b: model identifiers actually reported (`model.observed`), per role; empty when none was observable. */
    models: { reasoner: string[]; worker: string[] };
  };
  requirements: { total: number; task: number; changeRequests: number; answers: number; inherited: number };
  plans: { proposed: number; approved: number; rejected: number; finalCriteria: number };
  /** Every human act, split into the decisions a task always needs and the ones that signal a problem. */
  interventions: {
    expected: { planApprovals: number; answers: number; acceptances: number };
    /** X0: plan approvals by the experiment harness (disposable experiment homes): never a human intervention. */
    harnessApprovals?: number;
    unplanned: {
      planRejections: number; changeRequests: number; changeRequestsAfterReadyForReview: number; findingDismissals: number;
      budgetRaises: number; escalations: number; resumes: number; uncertainInstructions: number; ownershipSuspensions: number;
    };
    total: number;
  };
  reasoner: { calls: number; callsToReadyForReview?: number; errors: number; policyRejections: { total: number; byCode: Record<string, number>; structured: boolean } };
  workers: { launches: number; byRole: Record<string, number>; implementerTurns: number; retries: TaskMetrics["retries"] };
  verification: { runs: number; passed: number; failed: number };
  review: { reviews: number; byOutcome: Record<string, number>; blockingFindings: number; resolvedByReview: number; dismissedByEngineer: number; open: number };
  gate: { rejections: number; byCode: Record<string, number> };
  memory: { retrieved: number; captured: number };
  time?: TaskMetrics["time"];
  /**
   * Stage 2b: post-gate change requests with their classification (a separate journal; see evidence/classification.ts).
   * The signal `interventions.unplanned.changeRequestsAfterReadyForReview` is never changed by a classification.
   */
  postGateChangeRequests: PostGateRow[];
  /**
   * Stage 3: the task ran a project node. "done" only means the engineer accepted it on its own; whether the project
   * integrated it is a separate fact from the project journal (refused/reverted/uncertain = not integrated).
   */
  projectIntegration?: { projectId: string; nodeId: string; state: string; detail?: string };
}

export interface PostGateRow {
  requirementId: string;
  /** unclassified: nothing recorded; proposed: only an agent's proposal (not binding); confirmed: the engineer decided. */
  status: "unclassified" | "proposed" | "confirmed";
  proposed?: ObservationClass;
  confirmed?: ObservationClass;
  binding: boolean;
}

export interface Ledger {
  generatedAt: string;
  /** The source digest of the Supervisor that produced this report (not necessarily the one that ran the tasks). */
  supervisor: { sourceDigest: string };
  filter: { projectId?: string };
  tasks: LedgerRow[];
  totals: {
    tasks: number; byOutcome: Record<Outcome, number>; interventions: { expected: number; unplanned: number }; reasonerCalls: number; workerLaunches: number; gateRejections: number; policyRejections: number; blockingFindings: number;
    /** Post-gate change requests: how many are unclassified, only agent-proposed, or engineer-confirmed (by class). Escaped-defect signals are those not confirmed as a changed requirement or preference. */
    postGateChangeRequests: { total: number; unclassified: number; proposedOnly: number; confirmed: Record<ObservationClass, number>; escapedDefectSignals: number };
    /** Tasks accepted on their own whose artifact a project did not integrate: never counted as engineering success. */
    doneButNotIntegrated: number;
  };
}

const OUTCOME: Partial<Record<Mode, Outcome>> = { Done: "done", Failed: "failed", Cancelled: "cancelled", HandedOver: "handed-over" };
const bump = (m: Record<string, number>, k: string, by = 1) => { m[k] = (m[k] ?? 0) + by; };

/** One task's row, from its journal entries (pure apart from reading reasoning logs through taskMetrics). */
export function ledgerRow(taskId: string, entries: JournalEntry[], integrity: LedgerRow["integrity"], classified: Map<string, SubjectStatus> = new Map()): LedgerRow {
  const metrics = entries.length ? taskMetrics(taskId, entries) : undefined;
  const iv = { planApprovals: 0, answers: 0, acceptances: 0 };
  let harness = 0;
  const un = { planRejections: 0, changeRequests: 0, changeRequestsAfterReadyForReview: 0, findingDismissals: 0, budgetRaises: 0, escalations: 0, resumes: 0, uncertainInstructions: 0, ownershipSuspensions: 0 };
  const req = { total: 0, task: 0, changeRequests: 0, answers: 0, inherited: 0 };
  const plans = { proposed: 0, approved: 0, rejected: 0, finalCriteria: 0 };
  const policy = { total: 0, byCode: {} as Record<string, number>, structured: false };
  let legacyPolicy = 0;
  const roles: Record<string, number> = {};
  const verification = { runs: 0, passed: 0, failed: 0 };
  const reviewOutcomes: Record<string, number> = {};
  const envs = new Map<string, LedgerRow["provenance"]["environments"][number]>();
  const models = { reasoner: new Set<string>(), worker: new Set<string>() };
  const postGate: string[] = [];
  let runs = 0, runsWithoutProvenance = 0, reviews = 0, reasonerErrors = 0, reasonerCalls = 0, implementerTurns = 0, retrieved = 0, captured = 0;
  let s: TaskState = emptyTask();
  for (const e of entries) {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const before = s.mode;
    const next = reduce(s, e);
    switch (e.type) {
      case "run.started": {
        runs++;
        const env = d.environment as RunEnvironment | undefined;
        if (!env) { runsWithoutProvenance++; break; }
        envs.set(`${env.sourceDigest}/${env.configDigest}/${env.reasonerCli ?? ""}/${env.workerAdapter ?? ""}/${env.agentServer?.version ?? ""}`, { sourceDigest: env.sourceDigest, configDigest: env.configDigest, ...(env.reasonerCli ? { reasonerCli: env.reasonerCli } : {}), ...(env.workerAdapter ? { workerAdapter: env.workerAdapter } : {}), ...(env.agentServer ? { agentServer: env.agentServer.version } : {}) });
        break;
      }
      case "model.observed": {
        const set = d.role === "worker" ? models.worker : d.role === "reasoner" ? models.reasoner : undefined;
        if (set && typeof d.resolved === "string") set.add(d.resolved);
        break;
      }
      case "requirement.recorded": {
        req.total++;
        const src = String(d.source);
        if (src === "task") req.task++;
        else if (src === "answer") req.answers++;
        else if (src === "inherited") req.inherited++;
        else if (src === "change-request") {
          req.changeRequests++; un.changeRequests++;
          // The gate had already accepted the candidate: the engineer found it wrong or incomplete (an escaped defect signal).
          if (before === "ReadyForReview") { un.changeRequestsAfterReadyForReview++; postGate.push(String(d.id)); }
        }
        break;
      }
      case "plan.proposed": plans.proposed++; break;
      case "plan.approved": {
        plans.approved++;
        // The decision recorded with an approval says who approved; the harness never counts as the engineer.
        const by = entries.find((x) => x.seq > e.seq && x.type === "decision.recorded" && /Plan v\d+ approved/.test(String((x.data as { text?: string }).text)))?.data as { by?: string } | undefined;
        if (by?.by === "harness") harness++; else iv.planApprovals++;
        break;
      }
      case "plan.rejected": plans.rejected++; un.planRejections++; break;
      case "question.answered": iv.answers++; break;
      case "task.accepted": iv.acceptances++; break;
      case "finding.dismissed": un.findingDismissals++; break;
      case "budget.raised": un.budgetRaises++; break;
      case "escalation.resumed": un.resumes++; break;
      case "ownership.suspended": un.ownershipSuspensions++; break;
      case "approval.requested": if (d.kind === "uncertain-dispatch") un.uncertainInstructions++; break;
      // The reducer's own wait classification (it also reads escalations journaled before wait kinds existed).
      case "mode.changed": if (next.mode === "Waiting" && next.wait === "escalation") un.escalations++; break;
      case "policy.rejected": policy.structured = true; policy.total++; bump(policy.byCode, String(d.code)); break;
      case "observation":
        if (d.kind === "reasoner-error") reasonerErrors++;
        if (d.kind === "action" && String(d.summary).includes("→ REJECTED by policy:")) legacyPolicy++;
        break;
      case "budget.used":
        if (!d.reset && d.field === "reasonerCalls") reasonerCalls += Number(d.delta);
        if (!d.reset && d.field === "workerTurns") implementerTurns += Number(d.delta);
        break;
      case "worker.created": bump(roles, String(d.role)); break;
      case "verification.recorded": verification.runs++; if (d.passed) verification.passed++; else verification.failed++; break;
      case "review.recorded": reviews++; bump(reviewOutcomes, String(d.outcome)); break;
      case "memory.retrieved": retrieved += Array.isArray(d.ids) ? d.ids.length : 0; break;
      case "memory.captured": captured += Array.isArray(d.ids) ? d.ids.length : 0; break;
    }
    s = next;
  }
  // Journals written before Stage 0 carry policy rejections only as observation text: counted, but unclassified.
  if (!policy.structured && legacyPolicy) { policy.total = legacyPolicy; policy.byCode = { "UNCLASSIFIED (pre-Stage-0 journal)": legacyPolicy }; }
  plans.finalCriteria = s.plan?.criteria.length ?? 0;
  const findings = s.findings ?? [];
  const unplannedTotal = Object.values(un).reduce((a, b) => a + b, 0) - un.changeRequestsAfterReadyForReview; // a subset of changeRequests, not a separate act
  return {
    taskId, projectId: s.projectId, title: s.title, ...(s.retryOf ? { retryOf: s.retryOf } : {}), createdAt: s.createdAt,
    ...(entries.length ? { lastActivityAt: entries.at(-1)!.ts } : {}), integrity,
    outcome: OUTCOME[s.mode] ?? "open", mode: s.mode,
    ...(s.delivery ? { delivery: { state: s.delivery.state, artifactSha: s.delivery.artifactSha } } : {}),
    provenance: { runs, runsWithoutProvenance, environments: [...envs.values()], models: { reasoner: [...models.reasoner].sort(), worker: [...models.worker].sort() } },
    requirements: req, plans,
    interventions: { expected: iv, ...(harness ? { harnessApprovals: harness } : {}), unplanned: un, total: iv.planApprovals + iv.answers + iv.acceptances + unplannedTotal },
    reasoner: { calls: reasonerCalls, ...(metrics?.reasonerCallsToReadyForReview !== undefined ? { callsToReadyForReview: metrics.reasonerCallsToReadyForReview } : {}), errors: reasonerErrors, policyRejections: policy },
    workers: { launches: metrics?.workers.launches ?? 0, byRole: roles, implementerTurns, retries: metrics?.retries ?? { resubmissions: 0, reruns: 0 } },
    verification,
    review: {
      reviews, byOutcome: reviewOutcomes, blockingFindings: findings.length,
      resolvedByReview: findings.filter((f) => f.status === "resolved").length,
      dismissedByEngineer: findings.filter((f) => f.status === "dismissed").length,
      open: findings.filter((f) => f.status === "open").length,
    },
    gate: { rejections: entries.filter((e) => e.type === "gate.rejected").length, byCode: metrics?.gateRejections ?? {} },
    memory: { retrieved, captured },
    ...(metrics?.time ? { time: metrics.time } : {}),
    postGateChangeRequests: postGate.map((rid) => {
      const st = classified.get(`${taskId}/change-request/${rid}`);
      const proposed = st?.proposals.at(-1)?.class;
      return { requirementId: rid, status: st?.current ? "confirmed" : proposed ? "proposed" : "unclassified", ...(proposed ? { proposed } : {}), ...(st?.current ? { confirmed: st.current.class } : {}), binding: !!st?.binding };
    }),
  };
}

export function resultsLedger(o: { projectId?: string; now?: () => Date } = {}): Ledger {
  const rows: LedgerRow[] = [];
  let classified: Map<string, SubjectStatus>;
  try { classified = statusBySubject(readClassifications()); } catch { classified = new Map(); } // an unreadable store is reported as unclassified, never guessed
  const integrations = projectIntegrations();
  for (const id of listTaskIds()) {
    const r = readJournal(id);
    const row = ledgerRow(id, r.entries, r.integrity.status, classified);
    const pi = integrations.get(id);
    if (pi) row.projectIntegration = pi;
    if (o.projectId && row.projectId !== o.projectId) continue;
    rows.push(row);
  }
  const byOutcome: Record<Outcome, number> = { done: 0, failed: 0, cancelled: 0, "handed-over": 0, open: 0 };
  for (const r of rows) byOutcome[r.outcome]++;
  const sum = (f: (r: LedgerRow) => number) => rows.reduce((n, r) => n + f(r), 0);
  return {
    generatedAt: (o.now?.() ?? new Date()).toISOString(), supervisor: { sourceDigest: sourceDigest() }, filter: o.projectId ? { projectId: o.projectId } : {},
    tasks: rows,
    totals: {
      tasks: rows.length, byOutcome,
      interventions: { expected: sum((r) => r.interventions.expected.planApprovals + r.interventions.expected.answers + r.interventions.expected.acceptances), unplanned: sum((r) => r.interventions.total) - sum((r) => r.interventions.expected.planApprovals + r.interventions.expected.answers + r.interventions.expected.acceptances) },
      reasonerCalls: sum((r) => r.reasoner.calls), workerLaunches: sum((r) => r.workers.launches), gateRejections: sum((r) => r.gate.rejections),
      policyRejections: sum((r) => r.reasoner.policyRejections.total), blockingFindings: sum((r) => r.review.blockingFindings),
      postGateChangeRequests: postGateTotals(rows),
      doneButNotIntegrated: rows.filter((r) => r.outcome === "done" && r.projectIntegration && r.projectIntegration.state !== "committed").length,
    },
  };
}

/** taskId → its last integration record in any project journal (read-only; no project, no entry). */
function projectIntegrations(): Map<string, NonNullable<LedgerRow["projectIntegration"]>> {
  const out = new Map<string, NonNullable<LedgerRow["projectIntegration"]>>();
  const root = join(supervisorHome(), "projects");
  if (!existsSync(root)) return out;
  for (const p of readdirSync(root)) {
    let entries: JournalEntry[];
    try { entries = Journal.readEntries(join(root, p, "journal.jsonl"), { repair: false }).entries; } catch { continue; }
    for (const e of entries) {
      const d = e.data as { nodeId?: string; taskId?: string; state?: string; detail?: string };
      if (e.type === "node.integration" && d.taskId && d.nodeId) out.set(d.taskId, { projectId: p, nodeId: d.nodeId, state: d.state ?? "?", ...(d.detail ? { detail: d.detail.slice(0, 200) } : {}) });
    }
  }
  return out;
}

function postGateTotals(rows: LedgerRow[]): Ledger["totals"]["postGateChangeRequests"] {
  const all = rows.flatMap((r) => r.postGateChangeRequests);
  const confirmed = Object.fromEntries(CLASSES.map((c) => [c, 0])) as Record<ObservationClass, number>;
  for (const p of all) if (p.confirmed) confirmed[p.confirmed]++;
  return {
    total: all.length,
    unclassified: all.filter((p) => p.status === "unclassified").length,
    proposedOnly: all.filter((p) => p.status === "proposed").length,
    confirmed,
    // Only the engineer's decision removes a signal; a proposal never does.
    escapedDefectSignals: all.filter((p) => !(p.confirmed === "changed-requirement" || p.confirmed === "changed-preference")).length,
  };
}
