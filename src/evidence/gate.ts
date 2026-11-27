// Completion ENFORCEMENT (Phase 3). Pure and deterministic.
//
// Separation of concerns:
//   collection      verify.ts (jailed commands, test results, static test analysis) and the reviewer;
//   interpretation  the Reasoner proposes claims and cites evidence; the reviewer assesses semantics;
//   enforcement     this gate: structure, provenance, freshness, coverage and policy. The Reasoner can
//                   only SELECT evidence the Supervisor already holds; it cannot invent references,
//                   widen a criterion's evidence type, or bypass a missing requirement.
import type { Criterion, Finding, ReviewEvidence, ReviewOutcome, TaskState, TestAnalysis, TestCaseResult, VerificationEvidence } from "../state.ts";
import { isEvidenceType, openFindings, unresolvedDispatches } from "../state.ts";
import { currentReview, isReviewVerdict, reviewOutcome } from "../diagnostics.ts";
import { uncoveredRequirements } from "./criteria.ts";
import { javaAdapter, resolveTestRef } from "./tests.ts";

export interface GateInput {
  task: TaskState;
  currentStateId: string;
  quiescent: boolean;
  quiescenceDetail: string;
  claims: { id: string; status: "met" | "unmet" | "unknown"; evidenceRefs: string[] }[];
  requireReview: boolean;
}

export type GateCode =
  | "NO_APPROVED_PLAN" | "NOT_QUIESCENT" | "NO_VERIFICATION" | "VERIFICATION_STALE" | "VERIFICATION_FAILED" | "GIT_REFS_CHANGED"
  | "FORBIDDEN_CHANGE" | "SCOPE_VIOLATION" | "TEST_WEAKENING" | "NO_CHANGES" | "SECURITY_VIOLATION"
  | "REVIEW_MISSING" | "REVIEW_NOT_COMPLETED" | "REVIEW_IMPURE" | "REVIEW_BLOCKING"
  | "CLAIM_MISSING" | "CLAIM_UNKNOWN" | "CLAIM_UNMET"
  | "EVIDENCE_CONTRADICTS" | "EVIDENCE_TYPE_MISMATCH" | "EVIDENCE_UNRESOLVED" | "SCOPE_EVIDENCE_MISSING" | "SEMANTIC_EVIDENCE_MISSING" | "COMMAND_EVIDENCE_MISSING"
  // Phase 3
  | "COVERAGE_MISSING" | "UNRESOLVED_STATE" | "FINDING_OPEN" | "EVIDENCE_TYPE_UNSUPPORTED" | "EVIDENCE_REF_INVALID"
  | "TESTS_NOT_EXECUTED" | "TEST_NOT_EXECUTED" | "TEST_SKIPPED" | "TEST_DISABLED" | "TEST_NO_ASSERTIONS" | "TEST_SOURCE_UNKNOWN"
  | "TEST_NOT_NEW_OR_CHANGED" | "TEST_COVERAGE_UNCONFIRMED" | "REVIEW_SCOPE_MISMATCH";

/** Kind of thing a Reasoner evidence reference points at. */
export type RefKind = "test" | "changed-file" | "verification" | "command" | "review" | "observation" | "unknown";

/** One actionable reason the gate refused COMPLETE (fed back to the Reasoner verbatim). */
export interface GateProblem {
  code: GateCode;
  criterionId?: string;
  message: string;
  expectedEvidenceType?: Criterion["evidenceType"];
  receivedEvidenceTypes?: RefKind[];
  /** References the gate WOULD accept for this criterion at the current state. */
  validRefs?: string[];
  requiresWorkerExecution: boolean;
  requiresVerification: boolean;
  requiresReview: boolean;
  /** True when re-proposing COMPLETE with different references fixes it (no worker, verification or review). */
  correctableWithoutExecution: boolean;
  escalate?: boolean;
}

/**
 * One accepted piece of evidence for one criterion revision (the traceability ledger). Every field is
 * derived by the Supervisor from records it produced; nothing here is taken from the Reasoner.
 */
export interface EvidenceRecord {
  id: string;
  kind: "command-execution" | "test-execution" | "scope" | "review-verdict" | "review-coverage" | "regression-baseline";
  criterionId: string;
  criterionRevision: number;
  requirementIds: string[];
  candidateId: string;
  artifactSha?: string;
  method: string;
  result: string;
  provenance: string;
  scope: string;
  limitations: string[];
  valid: boolean;
}

/** Deterministic evidence available for the current checkout (what the gate can associate by itself). */
export interface EvidenceCatalog {
  stateId: string;
  verification?: { id: string; passed: boolean; current: boolean };
  passingTests: string[];
  failingTests: string[];
  commands: { id: string; exit: number | null }[];
  changedFiles: string[];
  scopeOk: boolean;
  review?: { id: string; outcome: ReviewOutcome };
  reviewsNotEvidence: { id: string; outcome: ReviewOutcome }[];
  openFindings: Finding[];
}

const resultId = (t: TestCaseResult) => javaAdapter.resultId(t);
const dotted = (t: TestCaseResult) => `${t.className}.${t.name}`;

export function evidenceCatalog(task: TaskState, stateId: string): EvidenceCatalog {
  const v = task.verifications.at(-1);
  const current = !!v && v.stateId === stateId;
  const cr = currentReview(task, stateId);
  return {
    stateId,
    verification: v ? { id: v.id, passed: v.passed, current } : undefined,
    passingTests: current ? v!.tests.filter((t) => t.status === "passed").map(dotted) : [],
    failingTests: current ? v!.tests.filter((t) => t.status === "failed" || t.status === "error").map(dotted) : [],
    commands: current ? v!.commands.map((c) => ({ id: c.id, exit: c.exit })) : [],
    changedFiles: current ? v!.changedFiles : [],
    scopeOk: current && !v!.integrity.scopeViolations.length && !v!.integrity.forbiddenChanges.length,
    review: cr ? { id: cr.id, outcome: cr.outcome } : undefined,
    reviewsNotEvidence: task.reviews.filter((r) => r.stateId === stateId && !isReviewVerdict(reviewOutcome(r, task))).map((r) => ({ id: r.id, outcome: reviewOutcome(r, task) })),
    openFindings: openFindings(task),
  };
}

/** Exact test identities executed in `v` (no suffix or bare-name matching: L15). */
const executedIds = (v: VerificationEvidence) => new Map(v.tests.map((t) => [resultId(t), t]));

export function classifyRef(ref: string, task: TaskState, v: VerificationEvidence | undefined): RefKind {
  const r = ref.trim();
  if (v) {
    const known = new Set([...executedIds(v).keys(), ...(v.testAnalysis?.methods.map((m) => m.id) ?? [])]);
    if (resolveTestRef(r, known)) return "test";
    if (v.changedFiles.includes(r)) return "changed-file";
    if (v.commands.some((c) => c.id === r)) return "command";
  }
  if (task.verifications.some((x) => x.id === r)) return "verification";
  if (task.reviews.some((x) => x.id === r)) return "review";
  if (/^#\d+$/.test(r) && task.observations.some((o) => `#${o.seq}` === r)) return "observation";
  return "unknown";
}

const problem = (p: Partial<GateProblem> & Pick<GateProblem, "code" | "message">): GateProblem =>
  ({ requiresWorkerExecution: false, requiresVerification: false, requiresReview: false, correctableWithoutExecution: false, ...p });

/**
 * The review that is valid evidence for criterion `c` at `stateId` (L16): a passed, pure, FULL-scope review of
 * exactly this candidate and artifact that was shown this criterion at its current revision. Failed or
 * incomplete reviews are skipped (they never invalidate an earlier valid review).
 */
/** P5B-N5: how to obtain the missing evidence (a focused review never provides it; legacy reviews without a scope are not full). */
const FULL_REVIEW_HINT = 'Request REQUEST_REVIEW with reviewScope "full" for this candidate (reviewFocus items may be added as extra checks; they do not narrow a full review)';

/**
 * Phase 5B (AC7): changes that can alter what an EXISTING test runs against, so its unchanged source no longer means
 * the existing check still holds: build and dependency manifests, build-tool wrappers and configuration, test
 * resources, and test-source files that define no test method (helpers, test configuration, fixtures). General
 * (not project- or test-specific); conservative: anything listed here sends the criterion back to the reviewer.
 */
export function testEnvironmentChanges(changedFiles: string[], ta: TestAnalysis | undefined): string[] {
  const testFiles = new Set((ta?.methods ?? []).map((m) => m.path));
  const build = /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|gradlew(\.bat)?|mvnw(\.cmd)?|junit-platform\.properties|package\.json|package-lock\.json|pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini|conftest\.py)$/;
  const buildDir = /(^|\/)(\.mvn|gradle|\.gradle)\//;
  const testResource = /(^|\/)src\/test(Fixtures)?\/resources\//;
  const testSource = /(^|\/)src\/test(Fixtures)?\//;
  return changedFiles.filter((f) => build.test(f) || buildDir.test(f) || testResource.test(f) || (testSource.test(f) && !testFiles.has(f)));
}

export function validReviewFor(task: TaskState, stateId: string, artifactSha: string | undefined, c: Criterion): ReviewEvidence | undefined {
  for (const r of [...task.reviews].reverse()) {
    if (r.stateId !== stateId) continue;
    const o = reviewOutcome(r, task);
    if (!isReviewVerdict(o)) continue;
    if (o !== "passed" || !r.purityOk || r.scope !== "full") return undefined;
    if (artifactSha && r.artifactSha !== artifactSha) return undefined;
    return r.criteria?.some((x) => x.id === c.id && x.revision === (c.revision ?? 1)) ? r : undefined;
  }
  return undefined;
}

/**
 * The completion gate. ReadyForReview only when: every approved requirement is represented; every
 * criterion has sufficient, relevant and current evidence; verification passed with the required tests
 * executed; no blocking finding is open; the reviewed candidate is the delivery artifact; nothing is
 * awaiting the engineer or uncertain; security and scope checks pass.
 */
export function completionGate(g: GateInput): { ok: boolean; problems: string[]; details: GateProblem[]; escalate: boolean; evidence: Record<string, string[]>; ledger: EvidenceRecord[]; catalog: EvidenceCatalog } {
  const details: GateProblem[] = [];
  const evidence: Record<string, string[]> = {};
  const ledger: EvidenceRecord[] = [];
  const catalog = evidenceCatalog(g.task, g.currentStateId);
  const done = () => ({ ok: details.length === 0, problems: details.map((d) => `${d.criterionId ? `${d.criterionId}: ` : ""}[${d.code}] ${d.message}`), details, escalate: details.some((d) => d.escalate), evidence, ledger: details.length ? [] : ledger, catalog });
  const plan = g.task.plan;
  if (!plan || plan.status !== "approved") { details.push(problem({ code: "NO_APPROVED_PLAN", message: "no approved plan" })); return done(); }
  const s = g.task;
  // Nothing may be awaiting the engineer or uncertain.
  const unresolved = [
    s.pendingApproval ? `approval pending (${s.pendingApproval.kind} ${s.pendingApproval.ref})` : "",
    ...unresolvedDispatches(s).map((d) => `instruction ${d.id} is ${d.state}`),
    s.pendingRerun ? `approved recovery of ${s.pendingRerun.fromDispatch} not yet run` : "",
    ...s.questions.filter((q) => q.answer === undefined).map((q) => `question ${q.id} unanswered`),
    ...Object.keys(s.pendingReviews ?? {}).map((id) => `review ${id} in flight`),
  ].filter(Boolean);
  if (unresolved.length) details.push(problem({ code: "UNRESOLVED_STATE", message: unresolved.join("; "), escalate: true }));
  const uncovered = uncoveredRequirements(s.requirements, plan.criteria);
  if (uncovered.length) details.push(problem({ code: "COVERAGE_MISSING", message: `approved requirements without an acceptance criterion: ${uncovered.map((r) => `${r.id} (${r.text.slice(0, 100)})`).join("; ")}`, escalate: false }));
  if (!g.quiescent) details.push(problem({ code: "NOT_QUIESCENT", message: `worker processes may still modify the checkout: ${g.quiescenceDetail}`, escalate: true }));
  const v = s.verifications.at(-1);
  const vCurrent = !!v && v.stateId === g.currentStateId;
  if (!v) details.push(problem({ code: "NO_VERIFICATION", message: "no verification evidence", requiresVerification: true }));
  else {
    if (!vCurrent) details.push(problem({ code: "VERIFICATION_STALE", message: `verification ${v.id} is stale: verified ${v.stateId.slice(0, 12)}, current ${g.currentStateId.slice(0, 12)}`, requiresVerification: true }));
    if (!v.passed) details.push(problem({ code: "VERIFICATION_FAILED", message: `verification ${v.id} did not pass`, requiresWorkerExecution: true }));
    const ta = v.testAnalysis;
    if (ta && ta.methods.length && ta.executed === 0) details.push(problem({ code: "TESTS_NOT_EXECUTED", message: `the build ran no tests although the candidate has ${ta.methods.length} test method(s); a zero exit code alone is not test evidence`, requiresWorkerExecution: true }));
    if (ta?.newNotExecuted.length) details.push(problem({ code: "TESTS_NOT_EXECUTED", message: `new or changed tests did not execute: ${ta.newNotExecuted.slice(0, 10).join(", ")}`, requiresWorkerExecution: true }));
    if (!v.refsEqualBaseline) details.push(problem({ code: "GIT_REFS_CHANGED", message: "git refs/stash/remotes changed since the baseline (unauthorized git mutation)", escalate: true }));
    if (v.integrity.securityViolations?.length) details.push(problem({ code: "SECURITY_VIOLATION", message: `host-execution surface or unsafe filesystem content: ${v.integrity.securityViolations.join("; ")}`, escalate: true }));
    if (v.integrity.forbiddenChanges.length) details.push(problem({ code: "FORBIDDEN_CHANGE", message: `forbidden paths changed: ${v.integrity.forbiddenChanges.join(", ")}`, requiresWorkerExecution: true }));
    if (v.integrity.scopeViolations.length) details.push(problem({ code: "SCOPE_VIOLATION", message: `changes outside the approved touchSet: ${v.integrity.scopeViolations.join(", ")}`, requiresWorkerExecution: true }));
    if (v.integrity.testWeakening.length) details.push(problem({ code: "TEST_WEAKENING", message: `possible test weakening: ${v.integrity.testWeakening.join("; ")}`, escalate: true }));
    if (!v.changedFiles.length) details.push(problem({ code: "NO_CHANGES", message: "no repository changes to deliver", requiresWorkerExecution: true }));
  }
  const impure = s.reviews.find((r) => r.stateId === g.currentStateId && !r.purityOk);
  if (impure) details.push(problem({ code: "REVIEW_IMPURE", message: `review ${impure.id} modified the repository or left processes running`, escalate: true }));
  // ME-09: blocking findings are durable; a later generic pass never closes them.
  const open = openFindings(s);
  if (open.length) details.push(problem({ code: "FINDING_OPEN", message: `unresolved blocking findings: ${open.map((f) => `${f.id} ${f.text.slice(0, 120)}`).join("; ")} (closed only by a review of changed code that confirms the fix, or by the engineer)`, requiresWorkerExecution: true, requiresReview: true }));
  const cr = catalog.review;
  if (g.requireReview && !cr) {
    const failed = catalog.reviewsNotEvidence;
    details.push(failed.length
      ? problem({ code: "REVIEW_NOT_COMPLETED", message: `no completed review of the current checkout; reviews that did not run: ${failed.map((r) => `${r.id} (${r.outcome})`).join(", ")}`, requiresReview: true })
      : problem({ code: "REVIEW_MISSING", message: `no independent review of the current checkout. ${FULL_REVIEW_HINT}`, requiresReview: true }));
  }
  const artifactSha = v?.candidate?.artifactSha;
  const base = (c: Criterion) => ({ criterionId: c.id, criterionRevision: c.revision ?? 1, requirementIds: c.requirementIds ?? [], candidateId: g.currentStateId, artifactSha });

  for (const c of plan.criteria) {
    const claim = g.claims.find((x) => x.id === c.id);
    const pb = { criterionId: c.id, expectedEvidenceType: c.evidenceType };
    if (!isEvidenceType(c.evidenceType)) { details.push(problem({ ...pb, code: "EVIDENCE_TYPE_UNSUPPORTED", message: `evidence type ${String(c.evidenceType)} is not supported; the gate cannot establish this criterion`, escalate: true })); continue; }
    const review = vCurrent ? validReviewFor(s, g.currentStateId, artifactSha, c) : undefined;
    const reviewProblem = (needFor: string) => {
      const any = cr?.outcome === "passed" ? s.reviews.find((r) => r.id === cr.id) : undefined;
      return any
        ? problem({ ...pb, code: "REVIEW_SCOPE_MISMATCH", message: `review ${any.id} is not evidence for ${c.id} revision ${c.revision ?? 1} (${any.scope !== "full" ? "it was not a full-scope review" : artifactSha && any.artifactSha !== artifactSha ? "it reviewed a different artifact" : "it was not shown this criterion revision"}); ${needFor}. ${FULL_REVIEW_HINT}`, requiresReview: true })
        : problem({ ...pb, code: "SEMANTIC_EVIDENCE_MISSING", message: `no passed review of the current candidate covering ${c.id}; ${needFor}. ${FULL_REVIEW_HINT}`, requiresReview: true });
    };
    if (!claim) { details.push(problem({ ...pb, code: "CLAIM_MISSING", message: "no claim for this criterion", correctableWithoutExecution: true })); continue; }
    if (claim.status === "unknown") { details.push(problem({ ...pb, code: "CLAIM_UNKNOWN", message: "correctness could not be established", escalate: true })); continue; }
    if (claim.status === "unmet") { details.push(problem({ ...pb, code: "CLAIM_UNMET", message: "reported unmet", requiresWorkerExecution: true })); continue; }
    if (!v || !vCurrent) continue; // reported above; nothing at this state can be associated
    // The Reasoner may only select evidence that exists (no invented references).
    const invalid = claim.evidenceRefs.filter((r) => classifyRef(r, s, v) === "unknown");
    if (invalid.length) { details.push(problem({ ...pb, code: "EVIDENCE_REF_INVALID", message: `references that do not identify any evidence the Supervisor holds: ${invalid.join(", ")}`, correctableWithoutExecution: true })); continue; }
    const received = [...new Set(claim.evidenceRefs.map((r) => classifyRef(r, s, v)))];
    switch (c.evidenceType) {
      case "test": {
        const ta = v.testAnalysis;
        const executed = executedIds(v);
        const methods = new Map((ta?.methods ?? []).map((m) => [m.id, m]));
        const known = new Set([...executed.keys(), ...methods.keys()]);
        const cited = claim.evidenceRefs.map((r) => ({ ref: r, id: resolveTestRef(r, known) })).filter((x) => x.id);
        if (!cited.length) {
          details.push(problem({ ...pb, code: received.some((k) => k !== "test") ? "EVIDENCE_TYPE_MISMATCH" : "EVIDENCE_UNRESOLVED", message: `a [test] criterion needs the exact identity (Class#method) of an executed test; received ${received.join(", ") || "none"}`, receivedEvidenceTypes: received, validRefs: catalog.passingTests.slice(0, 30), correctableWithoutExecution: catalog.passingTests.length > 0, requiresWorkerExecution: catalog.passingTests.length === 0 }));
          break;
        }
        const failures: GateProblem[] = [];
        const accepted: string[] = [];
        for (const { ref, id } of cited) {
          const r = executed.get(id!);
          const m = methods.get(id!);
          if (!r) { failures.push(problem({ ...pb, code: "TEST_NOT_EXECUTED", message: `${ref} exists but did not execute in verification ${v.id}`, requiresWorkerExecution: true })); continue; }
          if (r.status === "failed" || r.status === "error") { failures.push(problem({ ...pb, code: "EVIDENCE_CONTRADICTS", message: `cited test failed: ${ref}`, receivedEvidenceTypes: received, requiresWorkerExecution: true })); continue; }
          if (r.status === "skipped") { failures.push(problem({ ...pb, code: "TEST_SKIPPED", message: `${ref} was skipped: a skipped test proves nothing`, requiresWorkerExecution: true })); continue; }
          if (!m) { failures.push(problem({ ...pb, code: "TEST_SOURCE_UNKNOWN", message: `${ref} executed but its source could not be analysed (no test adapter for it); its checks cannot be established`, escalate: true })); continue; }
          if (m.disabled) { failures.push(problem({ ...pb, code: "TEST_DISABLED", message: `${ref} is disabled in source`, requiresWorkerExecution: true })); continue; }
          if (m.assertions === 0) { failures.push(problem({ ...pb, code: "TEST_NO_ASSERTIONS", message: `${ref} (${m.path}:${m.line}) contains no assertion or equivalent check`, requiresWorkerExecution: true })); continue; }
          accepted.push(id!);
        }
        if (!accepted.length) { details.push(...failures); break; }
        const fresh = accepted.filter((id) => ta?.changes[id] === "new" || ta?.changes[id] === "changed");
        if (!c.regression && !fresh.length) {
          details.push(problem({ ...pb, code: "TEST_NOT_NEW_OR_CHANGED", message: `the cited tests (${accepted.join(", ")}) existed unchanged before this task; a new behaviour needs a new or changed test (mark the criterion as regression only if it states that existing behaviour is preserved)`, requiresWorkerExecution: true }));
          break;
        }
        const limitations = ["static analysis establishes identity, execution, enabled state and the presence of checks, not that the checks verify this criterion"];
        // Phase 5B (AC7): an explicitly execution-oriented REGRESSION criterion ("existing behaviour is preserved")
        // cited with PRE-EXISTING tests whose source is unchanged since the baseline. What those tests check was
        // established before this task; what must be shown now is that they still execute and pass, unchanged, on
        // exactly this candidate, and that nothing changed what they run against. That is deterministic, given:
        // trusted verification of this candidate passed with no test weakening, every cited test executed and
        // passed with checks in source, no build/test-environment change, and a passed FULL-scope review of exactly
        // this candidate and artifact (whole-diff assessment). A reviewer who says the tests do NOT cover the
        // criterion is never overridden. New or changed tests, and non-regression criteria, keep the semantic check.
        const cov = review?.coverage?.[c.id];
        const preexisting = !!c.regression && accepted.every((id) => ta?.changes[id] === "unchanged");
        const envChanges = preexisting ? testEnvironmentChanges(v.changedFiles, ta) : [];
        if (g.requireReview && preexisting && review && v.passed && !v.integrity.testWeakening.length && !envChanges.length && !(cov && !cov.covers)) {
          for (const id of accepted) ledger.push({ id: `test:${v.id}:${id}`, kind: "test-execution", ...base(c), method: `executed test (${ta?.adapter ?? "?"}) + static source analysis`, result: `passed; ${methods.get(id)!.assertions} check(s); unchanged since baseline`, provenance: `verification ${v.id}; ${methods.get(id)!.path}:${methods.get(id)!.line}`, scope: id, limitations, valid: true });
          ledger.push({ id: `regression:${v.id}:${c.id}`, kind: "regression-baseline", ...base(c), method: "pre-existing tests, unchanged since the baseline, executed and passing in trusted verification of exactly this candidate; no build or test-environment change; no test weakening", result: `preserved: ${accepted.join(", ")}`, provenance: `verification ${v.id}; review ${review.id} (full scope, passed)`, scope: `criterion ${c.id} r${c.revision ?? 1}`, limitations: ["shows that the existing checks still pass unchanged, not that they are complete", "changes outside the build and test environment that could affect these tests (for example production configuration they load) are assessed by the full-scope review, not deterministically"], valid: true });
          evidence[c.id] = [...accepted, review.id];
          break;
        }
        if (g.requireReview) {
          const confirmed = cov?.covers ? accepted.filter((id) => cov.tests.some((t) => resolveTestRef(t, new Set([id])) === id)) : [];
          if (!review || !confirmed.length) {
            details.push(review
              ? problem({ ...pb, code: "TEST_COVERAGE_UNCONFIRMED", message: `review ${review.id} did not confirm that ${accepted.join(", ")} verify ${c.id}${cov && !cov.covers ? `: ${cov.why ?? "reviewer says they do not"}` : ""}`, requiresReview: true, requiresWorkerExecution: !!cov && !cov.covers })
              : reviewProblem("a reviewer must confirm that the cited tests verify it"));
            break;
          }
          for (const id of confirmed) ledger.push({ id: `test:${v.id}:${id}`, kind: "test-execution", ...base(c), method: `executed test (${ta?.adapter ?? "?"}) + static source analysis`, result: `passed; ${methods.get(id)!.assertions} check(s); ${ta?.changes[id] ?? "?"} since baseline`, provenance: `verification ${v.id}; ${methods.get(id)!.path}:${methods.get(id)!.line}`, scope: id, limitations, valid: true });
          ledger.push({ id: `coverage:${review.id}:${c.id}`, kind: "review-coverage", ...base(c), method: "independent reviewer (model) semantic assessment", result: `covers: ${confirmed.join(", ")}${cov!.why ? ` (${cov!.why})` : ""}`, provenance: `review ${review.id}`, scope: `criterion ${c.id} r${c.revision ?? 1}`, limitations: ["a model's judgement over untrusted repository text; not a proof"], valid: true });
          evidence[c.id] = [...confirmed, review.id];
        } else {
          for (const id of accepted) ledger.push({ id: `test:${v.id}:${id}`, kind: "test-execution", ...base(c), method: `executed test (${ta?.adapter ?? "?"}) + static source analysis`, result: `passed; ${methods.get(id)!.assertions} check(s)`, provenance: `verification ${v.id}`, scope: id, limitations: [...limitations, "semantic coverage NOT independently assessed (review disabled for this project)"], valid: true });
          evidence[c.id] = accepted;
        }
        break;
      }
      case "command": {
        const failed = v.commands.filter((x) => x.exit !== 0);
        if (failed.length) { details.push(problem({ ...pb, code: "EVIDENCE_CONTRADICTS", message: `verification commands failed: ${failed.map((x) => `${x.id} exit=${x.exit}`).join(", ")}`, receivedEvidenceTypes: received, requiresWorkerExecution: true })); break; }
        if (v.passed && v.commands.length) {
          evidence[c.id] = [v.id, ...v.commands.map((x) => x.id)];
          for (const x of v.commands) ledger.push({ id: `command:${v.id}:${x.id}`, kind: "command-execution", ...base(c), method: "jailed command on the materialized candidate", result: `exit ${x.exit} in ${x.durationMs} ms`, provenance: `verification ${v.id}; log ${x.outputFile}`, scope: x.argv.join(" "), limitations: [], valid: true });
        } else details.push(problem({ ...pb, code: "COMMAND_EVIDENCE_MISSING", message: "no passing verification command at the current checkout", requiresVerification: true }));
        break;
      }
      case "diff": {
        const scope = catalog.scopeOk && v.changedFiles.length ? v.changedFiles : [];
        if (!scope.length) details.push(problem({ ...pb, code: "SCOPE_EVIDENCE_MISSING", message: "no in-scope changes at the current checkout", requiresWorkerExecution: true }));
        if (!review) details.push(g.requireReview || cr ? reviewProblem("a [diff] criterion needs a passed review of exactly this candidate in addition to in-scope changes") : problem({ ...pb, code: "SEMANTIC_EVIDENCE_MISSING", message: "a [diff] criterion needs a passed review of exactly this candidate; a changed path alone does not establish what the change does", receivedEvidenceTypes: received, validRefs: scope, requiresReview: true }));
        if (scope.length && review) {
          evidence[c.id] = [...scope, review.id];
          ledger.push({ id: `scope:${v.id}`, kind: "scope", ...base(c), method: "changed-file manifest of the candidate vs the approved touchSet", result: `${scope.length} in-scope file(s)`, provenance: `verification ${v.id}`, scope: scope.join(", "), limitations: [], valid: true });
          ledger.push({ id: `review:${review.id}:${c.id}`, kind: "review-verdict", ...base(c), method: "independent reviewer (model), full scope", result: "passed", provenance: `review ${review.id}`, scope: `criterion ${c.id} r${c.revision ?? 1}`, limitations: ["a model's judgement over untrusted repository text; not a proof"], valid: true });
        }
        break;
      }
      case "review":
        if (review) {
          evidence[c.id] = [review.id];
          ledger.push({ id: `review:${review.id}:${c.id}`, kind: "review-verdict", ...base(c), method: "independent reviewer (model), full scope", result: "passed", provenance: `review ${review.id}`, scope: `criterion ${c.id} r${c.revision ?? 1}`, limitations: ["a model's judgement over untrusted repository text; not a proof"], valid: true });
        } else details.push(reviewProblem("this criterion is established only by a review"));
        break;
      default:
        details.push(problem({ ...pb, code: "EVIDENCE_TYPE_UNSUPPORTED", message: `evidence type ${String(c.evidenceType)} is not supported`, escalate: true }));
    }
  }
  return done();
}

/** Stable identity of a rejection: same codes for the same criteria = the same problem. */
export function gateSignature(details: GateProblem[]): string {
  return details.map((d) => `${d.code}:${d.criterionId ?? "-"}`).sort().join("|");
}
