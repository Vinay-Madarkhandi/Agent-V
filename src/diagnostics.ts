// Deterministic diagnostics over task state (pure, no I/O):
//  - classify worker failures by root cause (code + detail of the Agent Server error);
//  - derive review outcomes, keeping "no review happened" apart from "the review found defects";
//  - the infrastructure circuit breaker (repeated failures with the same root cause);
//  - escalation diagnosis: underlying cause, what is safe to resume, how to recover.
import type { DispatchIntent, ReviewEvidence, ReviewOutcome, TaskState } from "./state.ts";

export type FailureClass = "startup-timeout" | "timeout" | "auth" | "quota" | "provisioning" | "sandbox" | "session" | "infrastructure";

export interface FailureInfo {
  cls: FailureClass;
  /** Root-cause identity: two failures with the same signature are "the same problem". */
  signature: string;
  /** Could a retry plausibly succeed without anyone changing anything? */
  transient: boolean;
}

export function classifyFailure(code?: string, detail?: string): FailureInfo {
  const t = `${code ?? ""} ${detail ?? ""}`;
  const adapter = /ADAPTER_[A-Z_]+/.exec(t);
  if (adapter) return { cls: "provisioning", signature: adapter[0], transient: false };
  if (/SANDBOX_INIT_FAILED/.test(t)) return { cls: "sandbox", signature: "SANDBOX_INIT_FAILED", transient: false };
  // P5B-N8: the relay refused a replacement ACP session (the worker's own session could not be continued).
  if (/WORKER_SESSION_REPLACEMENT_REFUSED/.test(t)) return { cls: "session", signature: "WORKER_SESSION_REPLACEMENT_REFUSED", transient: false };
  // Checked before "auth": the startup-timeout detail mentions "authenticate".
  if (/ACPStartupTimeout|ACP startup timed out/i.test(t)) return { cls: "startup-timeout", signature: "ACPStartupTimeout", transient: true };
  const token = /CLAUDE_TOKEN_[A-Z_]+/.exec(t);
  if (token) return { cls: "auth", signature: token[0], transient: false };
  if (/unauthori[sz]ed|authentication (failed|error)|invalid (api key|token|bearer)|\b401\b|oauth token (has )?expired/i.test(t)) return { cls: "auth", signature: "auth", transient: false };
  if (/rate.?limit|\b429\b|quota|usage limit|limit reached/i.test(t)) return { cls: "quota", signature: "quota", transient: false };
  if (/timeout|timed out/i.test(t)) return { cls: "timeout", signature: code || "timeout", transient: true };
  return { cls: "infrastructure", signature: code || "error", transient: true };
}

export function reviewOutcomeFor(f: FailureInfo): ReviewOutcome {
  if (f.cls === "auth") return "auth-failure";
  if (f.cls === "quota") return "quota-exhausted";
  if (f.cls === "startup-timeout" || f.cls === "timeout") return "timeout";
  return "infrastructure-failure";
}

/** The marker the pre-outcome Supervisor recorded as a "blocking finding" when a review produced nothing. */
export const LEGACY_NO_RESULT = "review produced no parsable REVIEW_RESULT";

const reviewerDispatch = (s: TaskState, conversationId: string): DispatchIntent | undefined =>
  [...s.dispatchOrder].reverse().map((id) => s.dispatches[id]).find((d) => d.conversationId === conversationId && d.kind === "message");

/** Outcome of a review; derived from its dispatch for reviews recorded before outcomes existed. */
export function reviewOutcome(r: ReviewEvidence, s: TaskState): ReviewOutcome {
  if (r.outcome) return r.outcome;
  if (!r.blocking.length) return "passed";
  if (r.blocking.length === 1 && r.blocking[0] === LEGACY_NO_RESULT) {
    const d = reviewerDispatch(s, r.conversationId);
    if (d?.state === "FAILED") return reviewOutcomeFor(classifyFailure(d.result?.errorCode, d.result?.detail));
    return "incomplete";
  }
  return "blocking";
}

export const isReviewVerdict = (o: ReviewOutcome) => o === "passed" || o === "blocking";

/**
 * The review that counts for `stateId`: the LATEST review bound to exactly this checkout that
 * actually produced a verdict. Reviews that never ran are skipped (not evidence); a later genuine
 * blocking verdict is never overridden by an earlier pass; reviews of other states never count.
 */
export function currentReview(s: TaskState, stateId: string | undefined): (ReviewEvidence & { outcome: ReviewOutcome }) | undefined {
  if (!stateId) return undefined;
  for (const r of [...s.reviews].reverse()) {
    if (r.stateId !== stateId) continue;
    const outcome = reviewOutcome(r, s);
    if (isReviewVerdict(outcome)) return { ...r, outcome };
  }
  return undefined;
}

// ------------------------------------------------------------------ circuit breaker

/** Consecutive worker failures with the same root cause; at most this many before escalation. */
export const SAME_FAILURE_LIMIT = 2;

export interface FailureStreak { count: number; failure: FailureInfo; dispatches: string[]; roles: string[]; detail: string }

/** Most recent run of worker turns that failed before any tool activity with one root cause. */
export function failureStreak(s: TaskState): FailureStreak | undefined {
  const reset = s.breakerResetAt ? Date.parse(s.breakerResetAt) : 0;
  const msgs = s.dispatchOrder.map((id) => s.dispatches[id]).filter((d) => d.kind === "message" && Date.parse(d.createdAt) > reset);
  let streak: FailureStreak | undefined;
  for (const d of [...msgs].reverse()) {
    if (d.state !== "FAILED") break;
    const f = classifyFailure(d.result?.errorCode, d.result?.detail);
    if (streak && streak.failure.signature !== f.signature) break;
    streak ??= { count: 0, failure: f, dispatches: [], roles: [], detail: d.result?.detail ?? d.result?.errorCode ?? "" };
    streak.count++;
    streak.dispatches.unshift(d.id);
    streak.roles.unshift(d.role);
  }
  return streak;
}

/** Deterministic breaker: escalate instead of asking the Reasoner to rediscover the same failure. */
export function breakerTrip(s: TaskState): FailureStreak | undefined {
  const st = failureStreak(s);
  if (!st) return undefined;
  return !st.failure.transient || st.count >= SAME_FAILURE_LIMIT ? st : undefined;
}

// ------------------------------------------------------------------ read-only worker budget

export function readOnlyBudget(s: TaskState, fallback: number): { used: number; max: number; exhausted: boolean } {
  const used = s.used.readOnlyWorkerRuns ?? 0;
  const max = s.budgets.maxReadOnlyWorkerRuns ?? fallback;
  return { used, max, exhausted: used >= max };
}

// ------------------------------------------------------------------ escalation diagnosis

const RECOVERY: Record<FailureClass, string> = {
  "startup-timeout": "Worker ACP startup timed out (spawn, authenticate, create/load session within the Agent Server's 90 s limit). Check `agent-v adapter verify` (re-provision with `agent-v adapter install` if it fails) and Agent Server health, then `agent-v resume <task>`.",
  timeout: "A worker operation timed out. Check Agent Server and network health, then `agent-v resume <task>`.",
  auth: "The worker could not authenticate. Re-create the worker token yourself (`claude setup-token`, stored with mode 0600), then `agent-v resume <task>`.",
  quota: "The subscription quota or rate limit was reached. Wait for the window to reset, then `agent-v resume <task>`.",
  provisioning: "The pre-provisioned ACP adapter is missing or failed verification. Run `agent-v adapter install`, then `agent-v resume <task>`.",
  sandbox: "The sandbox failed to initialise; workers are never started unconfined. Fix the sandbox provider, then `agent-v resume <task>`.",
  session: "The worker's ACP session could not be continued: the Agent Server tried to start a replacement session, which the Supervisor refused (it would have lost the session's context). Nothing ran in another session. Decide: retire this session and start a new implementer (a new worker launch), or cancel.",
  infrastructure: "A worker failed before doing anything. Inspect the Agent Server conversation and logs, then `agent-v resume <task>`.",
};

export interface Diagnosis { cause?: string; recovery: string[]; safeToResume: string[] }


/** `known`: a cause the caller already established (e.g. adapter verification before any worker existed). */
export function diagnose(s: TaskState, known?: { cause: string; cls: FailureClass }): Diagnosis {
  const recovery: string[] = known ? [RECOVERY[known.cls]] : [];
  const causes: string[] = known ? [known.cause] : [];
  const st = failureStreak(s);
  if (st) {
    causes.push(`${st.count} consecutive worker turn(s) (${[...new Set(st.roles)].join(", ")}) failed before any tool activity with the same root cause: ${st.failure.cls} (${st.failure.signature}): ${st.detail.slice(0, 200)}`);
    recovery.push(RECOVERY[st.failure.cls]);
  }
  const g = s.lastGateRejection;
  if (g) causes.push(`the completion gate rejected COMPLETE ${g.repeat} time(s) in a row at ${g.stateId.slice(0, 12)}: ${g.problems.map((p) => `${p.code}${p.criterionId ? `(${p.criterionId})` : ""}`).join(", ")}`);
  const b = s.budgets;
  const u = s.used;
  if (u.reasonerCalls >= b.maxReasonerCalls) recovery.push("Reasoner budget: if you want the Supervisor to continue, raise it with `agent-v budget <task> maxReasonerCalls <n> \"reason\"`, then `agent-v resume <task>`.");

  const safe: string[] = [];
  const here = s.lastKnownStateId;
  const v = s.verifications.at(-1);
  if (v && here && v.stateId === here) safe.push(`Verification ${v.id} (${v.passed ? "passed" : "FAILED"}) is bound to the current checkout ${here.slice(0, 12)}; it is reused, not re-run.`);
  else if (v) safe.push(`Verification ${v.id} is for ${v.stateId.slice(0, 12)}, not the current checkout; the Supervisor re-verifies before completing.`);
  const cr = currentReview(s, here);
  if (cr) safe.push(`Review ${cr.id} (${cr.outcome}) is valid for the current checkout.`);
  const notEvidence = s.reviews.filter((r) => !isReviewVerdict(reviewOutcome(r, s))).map((r) => `${r.id} (${reviewOutcome(r, s)})`);
  if (notEvidence.length) safe.push(`Reviews that never ran are not evidence and are ignored: ${notEvidence.join(", ")}.`);
  const unresolved = s.dispatchOrder.map((id) => s.dispatches[id]).filter((d) => d.state === "UNCERTAIN" || d.state === "SUPERSEDED");
  safe.push(unresolved.length ? `UNCERTAIN/SUPERSEDED instructions need your decision first: ${unresolved.map((d) => d.id).join(", ")}.` : "No instruction is UNCERTAIN or SUPERSEDED: nothing will be resent.");
  const impl = [...s.workers].reverse().find((w) => w.role === "implementer" && w.status === "active");
  if (impl) safe.push(`Implementer session ${impl.conversationId} is intact; continuing it does not create a new conversation.`);
  return { cause: causes.join("; ") || undefined, recovery, safeToResume: safe };
}
