// Decision bindings (shared command layer, Phase 1).
//
// A human decision is only valid for the EXACT thing that was presented: a specific plan version and content,
// a specific open question, a specific verified delivery candidate. A binding captures that identity when the
// decision is presented; the command layer recomputes it under the task's kernel lock immediately before the
// existing Supervisor operation runs, and refuses on any difference. Pure functions over TaskState: no I/O.
import { sha256 } from "../util/misc.ts";
import { TransitionRefused } from "../lifecycle.ts";
import type { Plan, Question, TaskState } from "../state.ts";

/** A decision that no longer matches the task (stale view, replaced plan, answered question, changed candidate). */
export class StaleDecision extends TransitionRefused {
  readonly code = "STALE_DECISION";
}

/** Stable JSON: object keys sorted, so a digest depends only on content. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}
export const digestOf = (v: unknown): string => sha256(canonical(v));

/** Plan content as presented: everything except its decision status, plus the requirements and constraints it answers. */
function planContent(s: TaskState, p: Plan): unknown {
  const { status: _s, approvedAt: _a, rejectionReason: _r, ...content } = p as Plan & { approvedAt?: string; rejectionReason?: string };
  return {
    plan: content,
    requirements: (s.requirements ?? []).filter((r) => r.status === "active").map((r) => ({ id: r.id, text: r.text })),
    constraints: s.constraints,
  };
}

export interface PlanBinding { taskId: string; planVersion: number; planDigest: string }
export interface QuestionBinding { taskId: string; questionId: string; questionDigest: string }
export interface ArtifactBinding { taskId: string; artifactSha: string; candidateId: string; verificationId: string }

export function planBinding(s: TaskState): PlanBinding | undefined {
  if (!s.plan) return undefined;
  return { taskId: s.id, planVersion: s.plan.version, planDigest: digestOf(planContent(s, s.plan)) };
}

const questionContent = (q: Question) => ({ id: q.id, text: q.text, whyNeeded: q.whyNeeded ?? null, kind: q.kind ?? null });
export function questionBinding(s: TaskState, questionId: string): QuestionBinding | undefined {
  const q = s.questions.find((x) => x.id === questionId);
  return q ? { taskId: s.id, questionId: q.id, questionDigest: digestOf(questionContent(q)) } : undefined;
}

export function artifactBinding(s: TaskState): ArtifactBinding | undefined {
  const v = s.verifications.at(-1);
  if (!v?.candidate) return undefined;
  return { taskId: s.id, artifactSha: v.candidate.artifactSha, candidateId: v.candidate.candidateId, verificationId: v.id };
}

/**
 * Verify a plan decision against the current state (call under the task lock). A plan version is immutable and
 * versions only increase, so a binding to version N can never approve N+1; the digest additionally binds the
 * content, the active requirements and the constraints the human saw.
 */
export function checkPlanBinding(s: TaskState, b: Pick<PlanBinding, "taskId" | "planVersion"> & { planDigest?: string }): void {
  if (b.taskId !== s.id) throw new StaleDecision(`this decision is for task ${b.taskId}, not ${s.id}`);
  const cur = planBinding(s);
  if (!cur) throw new StaleDecision(`task ${s.id} has no plan`);
  if (cur.planVersion !== b.planVersion) throw new StaleDecision(`plan v${b.planVersion} is no longer the current plan (current: v${cur.planVersion}); review v${cur.planVersion} and decide on it explicitly`);
  if (b.planDigest !== undefined && cur.planDigest !== b.planDigest) throw new StaleDecision(`plan v${b.planVersion}, its requirements or its constraints changed since they were presented; review them again`);
}

export function checkQuestionBinding(s: TaskState, b: Pick<QuestionBinding, "taskId" | "questionId"> & { questionDigest?: string }): Question {
  if (b.taskId !== s.id) throw new StaleDecision(`this answer is for task ${b.taskId}, not ${s.id}`);
  const cur = questionBinding(s, b.questionId);
  if (!cur) throw new StaleDecision(`question ${b.questionId} does not exist on task ${s.id}`);
  if (b.questionDigest !== undefined && cur.questionDigest !== b.questionDigest) throw new StaleDecision(`question ${b.questionId} is not the question that was presented`);
  return s.questions.find((x) => x.id === b.questionId)!;
}

export function checkArtifactBinding(s: TaskState, b: ArtifactBinding): void {
  if (b.taskId !== s.id) throw new StaleDecision(`this acceptance is for task ${b.taskId}, not ${s.id}`);
  if (!/^[0-9a-f]{64}$/.test(b.artifactSha)) throw new StaleDecision("artifact acceptance requires the full 64-character SHA-256 of the presented artifact");
  const cur = artifactBinding(s);
  if (!cur) throw new StaleDecision(`task ${s.id} has no verified delivery candidate`);
  if (cur.verificationId !== b.verificationId || cur.candidateId !== b.candidateId || cur.artifactSha !== b.artifactSha) {
    throw new StaleDecision(`the verified candidate changed since it was presented (presented ${b.artifactSha.slice(0, 12)} from ${b.verificationId}; current ${cur.artifactSha.slice(0, 12)} from ${cur.verificationId}); review the current artifact`);
  }
}

/** Decisions the human can make now, each with the binding that must accompany the answer. */
export type PendingDecision =
  | { kind: "plan-approval"; approval: "plan" | "plan-revision"; binding: PlanBinding; plan: Plan }
  | { kind: "question"; binding: QuestionBinding; question: Question }
  | { kind: "artifact-acceptance"; binding: ArtifactBinding; passed: boolean; patchFile: string; manifestFile: string };

export function pendingDecisions(s: TaskState): PendingDecision[] {
  const out: PendingDecision[] = [];
  if (s.mode === "AwaitingApproval" && s.plan && s.plan.status === "draft") {
    const kind = s.pendingApproval?.kind === "plan-revision" ? "plan-revision" : "plan";
    out.push({ kind: "plan-approval", approval: kind, binding: planBinding(s)!, plan: s.plan });
  }
  if (s.mode === "Waiting" && s.wait === "questions") {
    for (const q of s.questions.filter((x) => x.answer === undefined)) out.push({ kind: "question", binding: questionBinding(s, q.id)!, question: q });
  }
  if (s.mode === "ReadyForReview") {
    const v = s.verifications.at(-1);
    const b = artifactBinding(s);
    if (v?.candidate && b) out.push({ kind: "artifact-acceptance", binding: b, passed: v.passed, patchFile: v.candidate.patchFile, manifestFile: v.candidate.manifestFile });
  }
  return out;
}

/**
 * Deterministic identities for replay protection. The same request id always yields the same decision id
 * (recorded in the journal by the existing operation) and the same task id, so a repeated or replayed
 * request is recognised as already applied instead of being applied twice.
 */
export const decisionIdFor = (requestId: string): string => `dec-r${sha256(`decision:${requestId}`).slice(0, 20)}`;
export const taskIdFor = (requestId: string): string => `t-r${sha256(`task:${requestId}`).slice(0, 13)}`;
