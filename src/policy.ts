// Deterministic policy: decides whether a proposed action may execute.
// The Reasoner cannot bypass these checks; a rejection becomes an observation.
import type { Action, ActionType } from "./actions.ts";
import { activeDispatches, implementer, isEvidenceType, lastApprovedPlan, unresolvedDispatches, type Criterion, type Mode, type Plan, type TaskState } from "./state.ts";
import { materialCriteriaChange, reconcileCriteria, uncoveredRequirements } from "./evidence/criteria.ts";
import { matchesAny } from "./util/misc.ts";
import { DEFAULT_BUDGETS } from "./config.ts";
import { readOnlyBudget } from "./diagnostics.ts";
import { protectedTouchTargets } from "./security/surfaces.ts";

export const MODE_ACTIONS: Record<Mode, ActionType[]> = {
  Clarifying: ["INVESTIGATE", "ASK_USER", "PROPOSE_PLAN", "ESCALATE"],
  Executing: ["INVESTIGATE", "DELEGATE", "CONTINUE_SESSION", "RUN_VERIFICATION", "REQUEST_REVIEW", "REVISE_PLAN", "ASK_USER", "UPDATE_MEMORY", "ESCALATE", "COMPLETE"],
  AwaitingApproval: [],
  Waiting: [],
  Suspended: [],
  ReadyForReview: [],
  Done: [],
  Failed: [],
  Cancelled: [],
  HandedOver: [],
};

export interface PolicyContext {
  ownsRepoLock: boolean;
  enabledEngines: string[];
  /** Ids of active memory records with generality rule/default retrieved for this task. */
  bindingMemoryIds: string[];
  /** All memory ids shown to the Reasoner (citations must come from this set). */
  shownMemoryIds: string[];
  forbiddenPaths: string[];
  now: number;
  /**
   * Verified repository facts at the task baseline (Phase 3). When present, plans are checked against
   * them: no invented files, configuration keys or fact references.
   */
  repo?: { identity: string; files: string[]; configKeys: Record<string, string[]>; factIds: string[] };
}

/** The criteria the engineer last approved (the reference for revisions and materiality). */
export const lastApprovedCriteria = (s: TaskState): Criterion[] | undefined => lastApprovedPlan(s)?.criteria;
const isGlob = (p: string) => /[*?[\]{}]/.test(p);
const MATERIAL_DECISIONS = ["requirement", "business", "security", "architecture"];

/** ME-02: a plan may only rely on what the baseline actually contains, and must say what it creates. */
function groundingProblem(p: NonNullable<Action["plan"]>, s: TaskState, repo: NonNullable<PolicyContext["repo"]>): string | undefined {
  const files = new Set(repo.files);
  const unknownFacts = (p.facts ?? []).filter((f) => !repo.factIds.includes(f));
  if (unknownFacts.length) return `plan cites facts that were not discovered: ${unknownFacts.join(", ")} (facts are listed under REPOSITORY FACTS)`;
  const changes = p.proposedChanges ?? [];
  if (!changes.length) return "plan.proposedChanges must list the affected paths: existing files to modify or delete, new files to create";
  for (const c of changes) {
    if (c.path.startsWith("/") || c.path.includes("..") || isGlob(c.path)) return `proposed change path ${c.path} must be a concrete repository-relative path`;
    if (c.action === "create" && files.has(c.path)) return `${c.path} already exists at the baseline; propose it with action "modify"`;
    if (c.action !== "create" && !files.has(c.path)) return `${c.path} does not exist in the repository at baseline ${repo.identity.slice(0, 12)}; do not assume it exists (propose it with action "create" only if it must be added)`;
    if (!matchesAny(c.path, p.touchSet)) return `proposed change ${c.path} is outside the touchSet`;
  }
  const created = changes.filter((c) => c.action === "create").map((c) => c.path);
  for (const t of p.touchSet) {
    if (!isGlob(t)) {
      if (!files.has(t) && !created.includes(t)) return `touchSet entry ${t} does not exist at the baseline and is not proposed for creation`;
    } else if (![...repo.files, ...created].some((f) => matchesAny(f, [t]))) return `touchSet glob ${t} matches no existing file and no file proposed for creation`;
  }
  const answered = new Set(s.questions.filter((q) => q.answer !== undefined).map((q) => q.id));
  const assumptions = new Set((p.assumptions ?? []).map((a) => a.id));
  const reqs = new Set((s.requirements ?? []).map((r) => r.id));
  for (const c of p.configReferences ?? []) {
    const known = repo.configKeys[c.file];
    if (!files.has(c.file) && !created.includes(c.file)) return `configuration file ${c.file} does not exist at the baseline and is not proposed for creation`;
    if (c.status === "existing") {
      if (!known?.includes(c.key)) return `configuration key ${c.key} is not defined in ${c.file}${known ? ` (defined keys: ${known.join(", ") || "none"})` : ""}; mark it "new" and document where its value comes from`;
      continue;
    }
    if (known?.includes(c.key)) return `configuration key ${c.key} already exists in ${c.file}; mark it "existing"`;
    if (!changes.some((x) => x.path === c.file)) return `new configuration key ${c.key} requires ${c.file} in proposedChanges`;
    const v = c.valueSource;
    const ok = v && ((v.kind === "assumption" && !!v.ref && assumptions.has(v.ref)) || (v.kind === "answer" && !!v.ref && answered.has(v.ref)) || (v.kind === "requirement" && !!v.ref && reqs.has(v.ref)));
    if (!ok) return `new configuration key ${c.key} needs a documented value source: an answered question, a requirement, or an explicit plan assumption (never a silent default)`;
  }
  return undefined;
}

/** Material plan revision (needs the engineer): criteria or approach changes, scope, steps, memory, assumptions, affected paths. */
export function planMateriality(prev: Plan, p: NonNullable<Action["plan"]>, approvedCriteria: Criterion[] | undefined): boolean {
  const j = (x: unknown) => JSON.stringify(x ?? []);
  return materialCriteriaChange(reconcileCriteria(approvedCriteria, p.criteria).changes) ||
    p.approach !== prev.approach || j(p.steps) !== j(prev.steps) ||
    j([...p.touchSet].sort()) !== j([...prev.touchSet].sort()) ||
    j([...(p.memoryCited ?? [])].sort()) !== j([...(prev.memoryCited ?? [])].sort()) || j(p.memoryNotApplied) !== j(prev.memoryNotApplied) ||
    j(p.assumptions) !== j(prev.assumptions) || j(p.proposedChanges) !== j(prev.proposedChanges) || j(p.configReferences) !== j(prev.configReferences);
}

/** Stable categories of policy rejections (Stage 0): journaled as `policy.rejected` for measurement and learning. */
export const POLICY_CODES = [
  "MODE_NOT_ALLOWED", "BUDGET_EXHAUSTED", "DISPATCH_UNRESOLVED", "DISPATCH_ACTIVE", "REPO_LOCK_MISSING", "REQUIREMENT_UNCOVERED",
  "QUESTIONS_INVALID", "QUESTION_NOT_MATERIAL", "PLAN_INVALID", "PLAN_REQUIREMENTS", "PLAN_UNRESOLVED_DECISION", "PLAN_GROUNDING",
  "PLAN_SCOPE", "PLAN_MEMORY", "NO_APPROVED_PLAN", "ACTION_INCOMPLETE", "ENGINE_DISABLED", "SESSION_CONFLICT", "REVIEW_SCOPE",
  "COMPLETE_INCOMPLETE", "UNHANDLED_ACTION",
] as const;
export type PolicyCode = (typeof POLICY_CODES)[number];

export type Verdict =
  | { ok: true; requiresApproval?: "plan" | "plan-revision" }
  | { ok: false; code: PolicyCode; reason: string; forceEscalate?: boolean };

export { budgetExhaustion } from "./core/budget.ts";
import { budgetExhaustion } from "./core/budget.ts";


const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** A plan problem with its stable category (Stage 0: structured policy rejections). */
type PlanProblem = { code: PolicyCode; reason: string };
const plan = (code: PolicyCode, reason: string): PlanProblem => ({ code, reason });

function validatePlan(a: Action, s: TaskState, ctx: PolicyContext): PlanProblem | undefined {
  const p = a.plan;
  if (!p) return plan("PLAN_INVALID", "PROPOSE_PLAN/REVISE_PLAN requires a plan");
  if (!nonEmpty(p.approach)) return plan("PLAN_INVALID", "plan.approach is empty");
  if (!Array.isArray(p.criteria) || p.criteria.length === 0) return plan("PLAN_INVALID", "plan needs at least one acceptance criterion");
  const ids = p.criteria.map((c) => c.id);
  if (new Set(ids).size !== ids.length) return plan("PLAN_INVALID", "acceptance criterion ids must be unique");
  if (p.criteria.some((c) => !nonEmpty(c.id) || !nonEmpty(c.text))) return plan("PLAN_INVALID", "every criterion needs an id and text");
  const badType = p.criteria.filter((c) => !isEvidenceType(c.evidenceType));
  if (badType.length) return plan("PLAN_INVALID", `unsupported evidenceType on ${badType.map((c) => `${c.id} (${String(c.evidenceType)})`).join(", ")}; allowed: test, diff, command, review`);
  // Phase 3 coverage: every approved requirement is represented by at least one criterion.
  const reqIds = (s.requirements ?? []).filter((r) => r.status === "active").map((r) => r.id);
  const unknownReq = p.criteria.flatMap((c) => (c.requirementIds ?? []).filter((r) => !reqIds.includes(r)).map((r) => `${c.id}→${r}`));
  if (unknownReq.length) return plan("PLAN_REQUIREMENTS", `criteria cite unknown requirements: ${unknownReq.join(", ")}`);
  const uncovered = uncoveredRequirements(s.requirements, p.criteria as Criterion[]);
  if (uncovered.length) return plan("PLAN_REQUIREMENTS", `requirements not covered by any acceptance criterion: ${uncovered.map((r) => `${r.id} (${r.text.slice(0, 80)})`).join("; ")}; map each to a criterion via requirementIds`);
  const material = (p.unresolvedDecisions ?? []).filter((d) => MATERIAL_DECISIONS.includes(d.kind));
  if (material.length) return plan("PLAN_UNRESOLVED_DECISION", `the plan leaves material ${[...new Set(material.map((d) => d.kind))].join("/")} decisions unresolved (${material.map((d) => d.question).join("; ")}); ask the engineer (ASK_USER) instead of proposing a plan`);
  const technical = (p.unresolvedDecisions ?? []).filter((d) => !MATERIAL_DECISIONS.includes(d.kind));
  if (technical.length) return plan("PLAN_UNRESOLVED_DECISION", `technical decisions must be resolved from repository facts or conventions, or stated as plan assumptions: ${technical.map((d) => d.question).join("; ")}`);
  if ((p.assumptions ?? []).some((a) => !nonEmpty(a.id) || !nonEmpty(a.text) || !nonEmpty(a.basis))) return plan("PLAN_INVALID", "every assumption needs an id, text and basis");
  if (ctx.repo) { const g = groundingProblem(p, s, ctx.repo); if (g) return plan("PLAN_GROUNDING", g); }
  if (!Array.isArray(p.touchSet) || p.touchSet.length === 0) return plan("PLAN_SCOPE", "plan.touchSet must declare the files the worker may change");
  const hostExec = protectedTouchTargets(p.touchSet);
  if (hostExec.length) return plan("PLAN_SCOPE", `touchSet targets protected host-executed surfaces (never writable from the jail): ${hostExec.join(", ")}`);
  const bad = p.touchSet.filter((g) => g.startsWith("/") || g.includes("..") || matchesAny(g, ctx.forbiddenPaths) || /^\.git(\/|$)/.test(g) || g === "**" || g === "**/*");
  if (bad.length) return plan("PLAN_SCOPE", `touchSet entries not allowed: ${bad.join(", ")}`);
  const unknownCites = (p.memoryCited ?? []).filter((id) => !ctx.shownMemoryIds.includes(id));
  if (unknownCites.length) return plan("PLAN_MEMORY", `plan cites memory that was not provided: ${unknownCites.join(", ")}`);
  const accounted = new Set([...(p.memoryCited ?? []), ...(p.memoryNotApplied ?? []).map((m) => m.id)]);
  const ignored = ctx.bindingMemoryIds.filter((id) => !accounted.has(id));
  if (ignored.length) return plan("PLAN_MEMORY", `plan must apply or explicitly justify not applying binding memory: ${ignored.join(", ")}`);
  if ((p.memoryNotApplied ?? []).some((m) => !nonEmpty(m.reason))) return plan("PLAN_MEMORY", "memoryNotApplied entries need a reason");
  return undefined;
}

export function validateAction(a: Action, s: TaskState, ctx: PolicyContext): Verdict {
  const allowed = MODE_ACTIONS[s.mode] ?? [];
  if (!allowed.includes(a.type)) return { ok: false, code: "MODE_NOT_ALLOWED", reason: `${a.type} is not allowed in mode ${s.mode}` };

  // I4: budgets are checked before every action; only ESCALATE survives exhaustion.
  const exhausted = budgetExhaustion(s, ctx.now);
  if (exhausted && a.type !== "ESCALATE") return { ok: false, code: "BUDGET_EXHAUSTED", reason: exhausted, forceEscalate: true };

  // L14: every launched worker session counts; replacing sessions never resets it.
  if (["DELEGATE", "REQUEST_REVIEW", "INVESTIGATE"].includes(a.type) && s.budgets.maxWorkerLaunches !== undefined && (s.used.workerLaunches ?? 0) >= s.budgets.maxWorkerLaunches) {
    return { ok: false, code: "BUDGET_EXHAUSTED", reason: `worker launch budget exhausted (${s.used.workerLaunches}/${s.budgets.maxWorkerLaunches})`, forceEscalate: true };
  }
  // Read-only workers (investigators, reviewers) have their own budget; existing evidence stays usable.
  if (a.type === "INVESTIGATE" || a.type === "REQUEST_REVIEW") {
    const ro = readOnlyBudget(s, DEFAULT_BUDGETS.maxReadOnlyWorkerRuns!);
    if (ro.exhausted) return { ok: false, code: "BUDGET_EXHAUSTED", reason: `read-only worker budget exhausted (${ro.used}/${ro.max}); use the existing evidence (see EVIDENCE CATALOG) or ESCALATE` };
  }

  const touchesWorker = ["DELEGATE", "CONTINUE_SESSION", "REQUEST_REVIEW", "INVESTIGATE", "RUN_VERIFICATION", "COMPLETE"].includes(a.type);
  if (touchesWorker) {
    // I2: never act on the worker while a dispatch is in flight or unresolved.
    const unresolved = unresolvedDispatches(s);
    if (unresolved.length) return { ok: false, code: "DISPATCH_UNRESOLVED", reason: `dispatch ${unresolved[0].id} is ${unresolved[0].state}; a human must resolve it first`, forceEscalate: true };
    const active = activeDispatches(s);
    if (active.length) return { ok: false, code: "DISPATCH_ACTIVE", reason: `dispatch ${active[0].id} is still ${active[0].state}` };
    // I3: exclusive repo ownership for anything that may modify the checkout. INVESTIGATE runs in a
    // read-only jail and therefore does not need the implementation lock.
    if (!ctx.ownsRepoLock && a.type !== "INVESTIGATE") return { ok: false, code: "REPO_LOCK_MISSING", reason: "Supervisor does not hold the repository lock" };
    // L13: an approved change request must be reconciled with the acceptance criteria before any further work.
    const uncovered = s.plan?.status === "approved" ? uncoveredRequirements(s.requirements, s.plan.criteria) : [];
    if (uncovered.length && a.type !== "INVESTIGATE") return { ok: false, code: "REQUIREMENT_UNCOVERED", reason: `requirement ${uncovered.map((r) => r.id).join(", ")} (${uncovered[0].text.slice(0, 100)}) is not represented by any acceptance criterion; REVISE_PLAN to add or modify criteria first` };
  }

  switch (a.type) {
    case "ASK_USER": {
      if (!a.questions?.length || a.questions.some((q) => !nonEmpty(q.text))) return { ok: false, code: "QUESTIONS_INVALID", reason: "ASK_USER needs at least one non-empty question" };
      if (a.questions.length > 5) return { ok: false, code: "QUESTIONS_INVALID", reason: "at most 5 questions at a time" };
      // Clarification policy: the engineer is asked only decisions that are theirs to make.
      const notMaterial = a.questions.filter((q) => !MATERIAL_DECISIONS.includes(q.kind ?? ""));
      if (notMaterial.length) return { ok: false, code: "QUESTION_NOT_MATERIAL", reason: `do not ask the engineer technical or repository questions (${notMaterial.map((q) => q.text.slice(0, 80)).join("; ")}): resolve them from REPOSITORY FACTS or conventions, or state an assumption in the plan. Ask only requirement, business, security or architecture decisions (set question.kind)` };
      return { ok: true };
    }
    case "PROPOSE_PLAN": {
      const err = validatePlan(a, s, ctx);
      return err ? { ok: false, ...err } : { ok: true, requiresApproval: "plan" }; // D3: always
    }
    case "REVISE_PLAN": {
      if (!s.plan) return { ok: false, code: "PLAN_INVALID", reason: "no plan to revise" };
      const err = validatePlan(a, s, ctx);
      if (err) return { ok: false, ...err };
      return { ok: true, requiresApproval: planMateriality(s.plan, a.plan!, lastApprovedCriteria(s)) ? "plan-revision" : undefined };
    }
    case "DELEGATE":
    case "CONTINUE_SESSION": {
      // I1: approved plan required.
      if (s.plan?.status !== "approved") return { ok: false, code: "NO_APPROVED_PLAN", reason: "no approved plan" };
      if (!nonEmpty(a.instruction)) return { ok: false, code: "ACTION_INCOMPLETE", reason: `${a.type} needs an instruction` };
      if (a.type === "DELEGATE") {
        const engine = a.engine ?? "claude";
        if (!ctx.enabledEngines.includes(engine)) return { ok: false, code: "ENGINE_DISABLED", reason: `engine ${engine} is not enabled` };
        const role = a.role ?? "implementer";
        if (role === "implementer" && implementer(s)) return { ok: false, code: "SESSION_CONFLICT", reason: "an implementer session already exists; use CONTINUE_SESSION (one logical session per task)" };
        if (role === "reviewer") return { ok: false, code: "SESSION_CONFLICT", reason: "use REQUEST_REVIEW for reviews" };
      } else if (!implementer(s)) return { ok: false, code: "SESSION_CONFLICT", reason: "no implementer session to continue; use DELEGATE" };
      return { ok: true };
    }
    case "REQUEST_REVIEW":
    case "RUN_VERIFICATION":
      if (s.plan?.status !== "approved") return { ok: false, code: "NO_APPROVED_PLAN", reason: "no approved plan" };
      if (a.type === "REQUEST_REVIEW" && !implementer(s)) return { ok: false, code: "SESSION_CONFLICT", reason: "nothing to review yet" };
      if (a.type === "REQUEST_REVIEW") {
        // P5B-N5: the scope is requested explicitly, never inferred from the presence of focus items.
        if (a.reviewScope !== "full" && a.reviewScope !== "focused") return { ok: false, code: "REVIEW_SCOPE", reason: 'REQUEST_REVIEW needs reviewScope: "full" (every requirement and criterion; evidence for [diff]/[review] and [test] coverage) or "focused" (reviewFocus only; never evidence)' };
        if (a.reviewScope === "focused" && !(a.reviewFocus ?? []).some(nonEmpty)) return { ok: false, code: "REVIEW_SCOPE", reason: 'a focused review needs reviewFocus items saying what to check' };
        const g = s.lastGateRejection;
        const needsFull = g && g.stateId === s.lastKnownStateId && g.problems.some((p) => ["REVIEW_SCOPE_MISMATCH", "SEMANTIC_EVIDENCE_MISSING", "REVIEW_MISSING", "TEST_COVERAGE_UNCONFIRMED"].includes(p.code));
        if (a.reviewScope === "focused" && needsFull) return { ok: false, code: "REVIEW_SCOPE", reason: `the completion gate requires full-scope review evidence for this candidate (${g!.problems.filter((p) => p.requiresReview).map((p) => `${p.criterionId ?? "-"}:${p.code}`).join(", ")}); a focused review cannot provide it. Request REVIEW with reviewScope "full" (focus items may be added as extra checks; they do not narrow it)` };
      }
      return { ok: true };
    case "INVESTIGATE":
      if (!nonEmpty(a.investigateQuestion)) return { ok: false, code: "ACTION_INCOMPLETE", reason: "INVESTIGATE needs investigateQuestion" };
      return { ok: true };
    case "UPDATE_MEMORY": {
      const m = a.memory;
      if (!m || !nonEmpty(m.title) || !nonEmpty(m.statement) || !nonEmpty(m.appliesWhen)) return { ok: false, code: "ACTION_INCOMPLETE", reason: "UPDATE_MEMORY needs title, statement and appliesWhen" };
      return { ok: true }; // stored as a non-authoritative candidate by the executor
    }
    case "ESCALATE":
      if (!nonEmpty(a.escalation?.reason)) return { ok: false, code: "ACTION_INCOMPLETE", reason: "ESCALATE needs a reason" };
      return { ok: true };
    case "COMPLETE": {
      if (s.plan?.status !== "approved") return { ok: false, code: "NO_APPROVED_PLAN", reason: "no approved plan" };
      const ids = s.plan.criteria.map((c) => c.id);
      const given = new Set((a.criteria ?? []).map((c) => c.id));
      const missing = ids.filter((id) => !given.has(id));
      if (missing.length) return { ok: false, code: "COMPLETE_INCOMPLETE", reason: `COMPLETE must report every criterion; missing ${missing.join(", ")}` };
      return { ok: true }; // the evidence gate decides
    }
  }
  return { ok: false, code: "UNHANDLED_ACTION", reason: "unhandled action" };
}
