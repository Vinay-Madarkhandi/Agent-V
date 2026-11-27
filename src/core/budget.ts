// Durable budget accounting (Phase 4, L14). Pure: everything is derived from journal events and their
// timestamps, so accounting survives crashes, restarts and resumption, and cannot be reset by replacing a
// worker session or resuming a task (counters live in the journal, not in a process).
//
// Time classes (they partition the task's lifetime):
//   active            a Supervisor process was running the task (between `run.started` and `run.ended`)
//   waitingHuman      the task waited for the engineer (approval, questions, escalation, release,
//                     uncertain instruction, suspension, ReadyForReview)
//   waitingExternal   the task waited for an external dependency (subscription quota, Agent Server)
//   offline           nothing ran although the task could have (no process, between runs)
//   worker            worker turn time (submission to terminal state); it overlaps active time
// Clock behaviour: timestamps come from the Supervisor's clock (injectable; wall clock by default). A run
// that ends without `run.ended` (crash, kill) is charged up to its last durable record plus one heartbeat
// interval (the bound on the unknown tail; Phase 5A). A clock that moves backwards contributes no negative
// time (intervals are clamped at 0); a clock jumping forward during a run is charged (unavoidable, documented).
//
// Budgets: `maxActiveMs` bounds active execution (exhaustion escalates; the engineer may raise it).
// `maxLifetimeMs` is an independent absolute boundary: exceeding it ends the task as Failed (final).
// Tasks created before Phase 4 (no maxActiveMs) keep their original `taskWallClockMs` semantics unchanged.
import type { TaskState } from "../state.ts";

export interface TimeState {
  createdTs: number;
  lastTs: number;
  activeMs: number;
  workerMs: number;
  waitingHumanMs: number;
  waitingExternalMs: number;
  modeSince: number;
  runStart?: number;
  runLast?: number;
  workerOpen: Record<string, number>;
}

/**
 * Phase 5A (D4): a running Supervisor journals `run.heartbeat` every HEARTBEAT_MS, so a crashed run's unknown tail
 * is at most one interval. A crashed run is charged up to its last record PLUS one interval (conservative: never
 * less than what may have run), bounded by when the next run began. Repeated crashes therefore always charge time.
 */
export const HEARTBEAT_MS = 60_000;

export const HUMAN_WAITS = ["AwaitingApproval", "Suspended", "ReadyForReview"];
const EXTERNAL_WAITS = ["quota", "agent-unreachable"];
export const waitClass = (s: Pick<TaskState, "mode" | "wait">): "human" | "external" | "none" =>
  s.mode === "Waiting" ? (s.wait && EXTERNAL_WAITS.includes(s.wait) ? "external" : "human") : HUMAN_WAITS.includes(s.mode) ? "human" : "none";

const TERMINAL_DISPATCH = ["COMPLETED", "FAILED", "UNCERTAIN", "SUPERSEDED", "ABANDONED"];
const pos = (n: number) => Math.max(0, n);

/** Reducer hook: advance the time state for one event (prev/next are the task states around it). */
export function advanceTime(prev: TaskState, next: TaskState, ev: { type: string; ts: string; data: unknown }): TimeState {
  const ts = Date.parse(ev.ts) || 0;
  if (ev.type === "task.created") return { createdTs: ts, lastTs: ts, activeMs: 0, workerMs: 0, waitingHumanMs: 0, waitingExternalMs: 0, modeSince: ts, workerOpen: {} };
  const t: TimeState = prev.time ? { ...prev.time, workerOpen: { ...prev.time.workerOpen } } : { createdTs: ts, lastTs: ts, activeMs: 0, workerMs: 0, waitingHumanMs: 0, waitingExternalMs: 0, modeSince: ts, workerOpen: {} };
  if (ev.type === "run.started") {
    if (t.runStart !== undefined) t.activeMs += Math.min(pos((t.runLast ?? t.runStart) - t.runStart) + HEARTBEAT_MS, pos(ts - t.runStart)); // crashed run: last record + one heartbeat interval
    t.runStart = ts; t.runLast = ts;
  } else if (ev.type === "run.ended") {
    if (t.runStart !== undefined) t.activeMs += pos(ts - t.runStart);
    t.runStart = undefined; t.runLast = undefined;
  } else if (t.runStart !== undefined) t.runLast = ts;
  if (prev.mode !== next.mode || prev.wait !== next.wait) {
    const c = waitClass(prev);
    if (c === "human") t.waitingHumanMs += pos(ts - t.modeSince);
    if (c === "external") t.waitingExternalMs += pos(ts - t.modeSince);
    t.modeSince = ts;
  }
  if (ev.type === "dispatch.state") {
    const d = ev.data as { id: string; state: string };
    if (d.state === "SUBMITTING") t.workerOpen[d.id] = ts;
    else if (TERMINAL_DISPATCH.includes(d.state) && t.workerOpen[d.id] !== undefined) { t.workerMs += pos(ts - t.workerOpen[d.id]); delete t.workerOpen[d.id]; }
  }
  t.lastTs = ts;
  return t;
}

export interface TimeAccounting { activeMs: number; workerMs: number; waitingHumanMs: number; waitingExternalMs: number; offlineMs: number; lifetimeMs: number }

/**
 * Accounting at `now`. `live`: the caller is the process running the task (its open run counts up to now);
 * otherwise an open run counts only up to its last durable record.
 */
export function timeAccounting(s: TaskState, now: number, o: { live?: boolean } = {}): TimeAccounting {
  const t = s.time;
  if (!t) return { activeMs: 0, workerMs: 0, waitingHumanMs: 0, waitingExternalMs: 0, offlineMs: 0, lifetimeMs: 0 };
  const open = t.runStart !== undefined ? pos((o.live ? now : t.runLast ?? t.runStart) - t.runStart) : 0;
  const c = waitClass(s);
  const sinceMode = pos(now - t.modeSince);
  const activeMs = t.activeMs + open;
  const waitingHumanMs = t.waitingHumanMs + (c === "human" ? sinceMode : 0);
  const waitingExternalMs = t.waitingExternalMs + (c === "external" ? sinceMode : 0);
  const lifetimeMs = pos(now - t.createdTs);
  return { activeMs, workerMs: t.workerMs, waitingHumanMs, waitingExternalMs, offlineMs: pos(lifetimeMs - activeMs - waitingHumanMs - waitingExternalMs), lifetimeMs };
}

const H = (ms: number) => `${(ms / 3600_000).toFixed(1)} h`;

/** Counter and active-time budgets (escalation; resumable after the engineer raises the budget). */
export function budgetExhaustion(s: TaskState, now: number): string | undefined {
  const b = s.budgets;
  const u = s.used;
  if (u.workerTurns >= b.maxWorkerTurns) return `worker turn budget exhausted (${u.workerTurns}/${b.maxWorkerTurns})`;
  if (u.consecutiveCorrections >= b.maxConsecutiveCorrections) return `no convergence: ${u.consecutiveCorrections} consecutive corrective turns (limit ${b.maxConsecutiveCorrections})`;
  if (u.reasonerCalls >= b.maxReasonerCalls) return `reasoner call budget exhausted (${u.reasonerCalls}/${b.maxReasonerCalls})`;
  if (u.verificationRuns >= b.maxVerificationRuns) return `verification budget exhausted (${u.verificationRuns}/${b.maxVerificationRuns})`;
  if (b.maxActiveMs !== undefined) {
    const t = timeAccounting(s, now, { live: true });
    if (t.activeMs > b.maxActiveMs) return `active execution budget exhausted (${H(t.activeMs)} of ${H(b.maxActiveMs)}; time waiting for you or for external services is not counted)`;
  } else if (b.taskWallClockMs !== undefined && u.startedAt && now - Date.parse(u.startedAt) > b.taskWallClockMs) {
    return "task wall-clock budget exhausted"; // tasks created before Phase 4: original semantics, unchanged
  }
  return undefined;
}

/** The absolute lifetime boundary (Phase 4): undefined while within it. */
export function lifetimeExceeded(s: TaskState, now: number): string | undefined {
  const max = s.budgets.maxLifetimeMs;
  if (max === undefined) return undefined;
  const t = timeAccounting(s, now);
  return t.lifetimeMs > max ? `absolute task lifetime of ${H(max)} exceeded (${H(t.lifetimeMs)} since creation)` : undefined;
}
