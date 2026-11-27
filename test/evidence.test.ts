// Evidence gate feedback (L3), review outcomes (L11), the infrastructure circuit breaker (L10),
// escalation diagnosis (L12) and recovery of a task journaled by the previous Supervisor version.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type Criterion, type TaskState, type VerificationEvidence } from "../src/state.ts";
import { completionGate } from "../src/verify.ts";
import { breakerTrip, currentReview, diagnose, LEGACY_NO_RESULT, reviewOutcome } from "../src/diagnostics.ts";
import { validateAction, type PolicyContext } from "../src/policy.ts";
import { assembleContext } from "../src/context/assembler.ts";

const S = "5949ced561abec3f90848bcd6f559353ee65c4f4139b17af865a5521ac5f274e";
const OLD = "443abe3c44d8b0fdb60b77cdf04df6ef54ebdc7696be4e3fd041d8017e4b8a4f";
const FILES = ["src/main/java/com/example/fixture/VersionController.java", "src/main/java/com/example/fixture/VersionResponse.java", "src/test/java/com/example/fixture/VersionControllerTest.java"];
const STARTUP_TIMEOUT = "ACP startup timed out after 90s waiting for the ACP server to spawn, authenticate, and create/load a session";
const CRITERIA: Criterion[] = [
  { id: "AC1", text: "GET /api/version returns name and version", evidenceType: "test" },
  { id: "AC2", text: "Record DTO, thin controller, constructor injection", evidenceType: "diff" },
  { id: "AC3", text: "MockMvc test asserts status, content type and fields", evidenceType: "test" },
  { id: "AC4", text: "mvn -q -B test passes", evidenceType: "command" },
  { id: "AC5", text: "Changes limited to src/main/java and src/test/java", evidenceType: "diff" },
];

const verification = (stateId: string, id = "ev-new"): VerificationEvidence => ({
  id, stateId, at: "t", passed: true, changedFiles: FILES, diffStat: "", refsEqualBaseline: true,
  commands: [{ id: "verify1", argv: ["mvn"], exit: 0, timedOut: false, durationMs: 1, outputFile: "f", outputTail: "" }],
  tests: [{ className: "com.example.fixture.VersionControllerTest", name: "returnsNameAndVersion", status: "passed" }, { className: "com.example.fixture.GreetingControllerTest", name: "greeting", status: "passed" }],
  integrity: { scopeViolations: [], forbiddenChanges: [], testWeakening: [] },
});

let clock = Date.parse("2026-11-24T09:44:00Z");
const at = () => new Date((clock += 1000)).toISOString();

/** A task as the PREVIOUS Supervisor journaled it during the live incident (no review outcomes, no schema). */
function incidentJournal(dir = mkdtempSync(join(tmpdir(), "sv-incident-"))) {
  const j = new Journal<TaskState>(dir, reduce, emptyTask, 1000);
  j.append("task.created", { id: "t-live", projectId: "fixture", title: "Add a version endpoint", description: "d", constraints: [], budgets: { ...DEFAULT_BUDGETS, maxWorkerTurns: 4, maxReasonerCalls: 15, maxVerificationRuns: 4, maxReadOnlyWorkerRuns: undefined } });
  j.append("plan.proposed", { plan: { version: 2, approach: "record + thin controller", steps: [], criteria: CRITERIA, touchSet: ["src/main/java/**", "src/test/java/**"], risks: [], alternatives: [], memoryCited: [], status: "draft" } });
  j.append("plan.approved", { version: 2 });
  j.append("mode.changed", { mode: "Executing", reason: "plan approved" });
  const worker = (conv: string, role: "implementer" | "reviewer" | "investigator") =>
    j.append("worker.created", { conversationId: conv, role, engine: "claude", workerDir: `/w/${conv}`, proxyPort: 1, readOnly: role !== "implementer", createdAt: at(), status: "active" });
  const turn = (id: string, conv: string, role: "implementer" | "reviewer" | "investigator", end: { state: "COMPLETED" | "FAILED"; result: object }) => {
    j.append("dispatch.planned", { id, nonce: id, conversationId: conv, role, kind: "message", text: "t", state: "PLANNED", createdAt: at(), updatedAt: at() });
    j.append("dispatch.state", { id, state: end.state, result: end.result, at: at() });
  };
  worker("impl-1", "implementer");
  turn("d-impl-1", "impl-1", "implementer", { state: "COMPLETED", result: { toolCalls: 14, finalText: "done" } });
  turn("d-impl-2", "impl-1", "implementer", { state: "COMPLETED", result: { toolCalls: 12, finalText: "added Cache-Control" } });
  for (let i = 0; i < 2; i++) j.append("budget.used", { field: "workerTurns", delta: 1 });
  j.append("verification.recorded", verification(OLD, "ev-old"));
  j.append("verification.recorded", verification(S, "ev-cur"));
  for (let i = 0; i < 2; i++) j.append("budget.used", { field: "verificationRuns", delta: 1 });
  worker("rev-ok", "reviewer");
  turn("d-rev-ok", "rev-ok", "reviewer", { state: "COMPLETED", result: { toolCalls: 4, finalText: 'REVIEW_RESULT: {"blocking": [], "nonBlocking": ["a", "b"]}' } });
  j.append("review.recorded", { id: "rv-ok", stateId: S, at: at(), blocking: [], nonBlocking: ["a", "b"], purityOk: true, conversationId: "rev-ok" });
  for (const [conv, role] of [["inv-1", "investigator"], ["rev-f1", "reviewer"], ["inv-2", "investigator"], ["rev-f2", "reviewer"]] as const) {
    worker(conv, role);
    turn(`d-${conv}`, conv, role, { state: "FAILED", result: { toolCalls: 0, errorCode: "TimeoutError", detail: STARTUP_TIMEOUT } });
    if (role === "reviewer") j.append("review.recorded", { id: `rv-${conv}`, stateId: S, at: at(), blocking: [LEGACY_NO_RESULT], nonBlocking: [], purityOk: true, conversationId: conv });
  }
  for (let i = 0; i < 15; i++) j.append("budget.used", { field: "reasonerCalls", delta: 1 });
  j.append("ownership.checkpoint", { stateId: S });
  j.append("mode.changed", { mode: "Waiting", reason: "escalated: reasoner call budget exhausted (15/15)", resumeMode: "Executing" });
  return j;
}

const COMPLETE_AS_PROPOSED_LIVE = [ // the citations the live Reasoner actually used
  { id: "AC1", status: "met" as const, evidenceRefs: ["ev-cur", "com.example.fixture.VersionControllerTest.returnsNameAndVersion"] },
  { id: "AC2", status: "met" as const, evidenceRefs: ["ev-cur"] },
  { id: "AC3", status: "met" as const, evidenceRefs: ["com.example.fixture.VersionControllerTest.returnsNameAndVersion"] },
  { id: "AC4", status: "met" as const, evidenceRefs: ["ev-cur"] },
  { id: "AC5", status: "met" as const, evidenceRefs: ["ev-cur"] },
];

const gate = (task: TaskState, claims = COMPLETE_AS_PROPOSED_LIVE, requireReview = true) =>
  completionGate({ task, currentStateId: S, quiescent: true, quiescenceDetail: "", claims, requireReview });

/**
 * The incident's evidence with the Phase 3 bindings the current Supervisor records: static test analysis on the
 * verification, and a full-scope review bound to the criteria revisions with its per-criterion test coverage.
 * (The previous Supervisor recorded none of these; see the legacy recovery test: such evidence fails closed.)
 */
const NEW_TEST = "com.example.fixture.VersionControllerTest#returnsNameAndVersion";
const bound = (s: TaskState): TaskState => ({
  ...s,
  verifications: s.verifications.map((v) => ({ ...v, testAnalysis: {
    adapter: "java-junit", deleted: [], executed: 2, skipped: [], newNotExecuted: [],
    methods: [{ id: NEW_TEST, path: FILES[2], line: 20, disabled: false, assertions: 3 }, { id: "com.example.fixture.GreetingControllerTest#greeting", path: "src/test/java/com/example/fixture/GreetingControllerTest.java", line: 18, disabled: false, assertions: 2 }],
    changes: { [NEW_TEST]: "new", "com.example.fixture.GreetingControllerTest#greeting": "unchanged" },
  } })),
  reviews: s.reviews.map((r) => (r.id === "rv-ok" ? { ...r, scope: "full" as const, criteria: CRITERIA.map((c) => ({ id: c.id, revision: 1 })), coverage: { AC1: { tests: [NEW_TEST], covers: true }, AC3: { tests: [NEW_TEST], covers: true } } } : r)),
});

describe("evidence gate feedback (L3)", () => {
  it("returns structured, actionable feedback for an invalid citation, and the next context pack carries it", () => {
    const j = incidentJournal();
    const g = gate(bound(j.state), COMPLETE_AS_PROPOSED_LIVE.map((c) => (c.id === "AC3" ? { ...c, evidenceRefs: ["ev-cur"] } : c)));
    expect(g.ok).toBe(false);
    expect(g.details).toEqual([expect.objectContaining({
      code: "EVIDENCE_TYPE_MISMATCH", criterionId: "AC3", expectedEvidenceType: "test", receivedEvidenceTypes: ["verification"],
      validRefs: ["com.example.fixture.VersionControllerTest.returnsNameAndVersion", "com.example.fixture.GreetingControllerTest.greeting"],
      correctableWithoutExecution: true, requiresWorkerExecution: false, requiresVerification: false, requiresReview: false,
    })]);
    j.append("gate.rejected", { stateId: S, at: "t", signature: "x", problems: g.details });
    const pack = assembleContext(bound(j.state), { memoryText: "", projectSummary: "p", allowed: ["COMPLETE"], now: Date.now() }).text;
    expect(pack).toContain("## LAST POLICY REJECTION");
    expect(pack).toMatch(/- AC\d+ EVIDENCE_TYPE_MISMATCH: /);   // per criterion, with its code (compact rendering, P5B-N7)
    expect(pack).toContain("com.example.fixture.VersionControllerTest#returnsNameAndVersion"); // citable Class#method
    expect(pack).toContain("review valid for this checkout: rv-ok (passed)");
  });

  it("associates command, diff and review evidence deterministically (the live citations now pass) without weakening anything", () => {
    const g = gate(bound(incidentJournal().state));
    expect(g.ok).toBe(true);
    expect(g.evidence.AC2).toEqual([...FILES, "rv-ok"]);
    expect(g.evidence.AC4).toEqual(["ev-cur", "verify1"]);
  });

  it("never treats a changed file path alone as proof of a [diff] criterion", () => {
    const j = incidentJournal();
    const noReview: TaskState = { ...j.state, reviews: [] };
    const g = gate(noReview, COMPLETE_AS_PROPOSED_LIVE.map((c) => (c.id === "AC2" ? { ...c, evidenceRefs: [FILES[0]] } : c)), false);
    expect(g.ok).toBe(false);
    expect(g.details.filter((d) => d.criterionId === "AC2")).toEqual([expect.objectContaining({ code: "SEMANTIC_EVIDENCE_MISSING", requiresReview: true, correctableWithoutExecution: false })]);
  });
});

describe("review outcomes (L11)", () => {
  it("classifies a reviewer that never started as a timeout, not a blocking finding, and keeps the valid review", () => {
    const s = incidentJournal().state;
    const outcomes = Object.fromEntries(s.reviews.map((r) => [r.id, reviewOutcome(r, s)]));
    expect(outcomes).toEqual({ "rv-ok": "passed", "rv-rev-f1": "timeout", "rv-rev-f2": "timeout" });
    expect(currentReview(s, S)?.id).toBe("rv-ok");
    expect(gate(s).details.map((d) => d.code)).not.toContain("REVIEW_BLOCKING");
  });

  it("does not override a genuine blocking verdict, and never reuses a review of another checkout", () => {
    const j = incidentJournal();
    j.append("review.recorded", { id: "rv-block", stateId: S, at: "t", blocking: ["Cache-Control header is not asserted"], nonBlocking: [], purityOk: true, conversationId: "x", outcome: "blocking" });
    j.append("review.recorded", { id: "rv-later-timeout", stateId: S, at: "t", blocking: [], nonBlocking: [], purityOk: true, conversationId: "y", outcome: "timeout", failure: { code: "ACPStartupTimeout", cls: "startup-timeout", detail: "" } });
    expect(currentReview(j.state, S)?.id).toBe("rv-block");
    expect(gate(j.state).details.map((d) => d.code)).toContain("FINDING_OPEN"); // Phase 3: the blocking verdict is a durable finding
    j.append("review.recorded", { id: "rv-later-pass", stateId: S, at: "t", blocking: [], nonBlocking: [], purityOk: true, conversationId: "z", outcome: "passed" });
    expect(gate(j.state).details.map((d) => d.code)).toContain("FINDING_OPEN"); // ME-09: a later pass of the same checkout does not override it
    const elsewhere: TaskState = { ...j.state, reviews: j.state.reviews.map((r) => ({ ...r, stateId: OLD })) };
    expect(currentReview(elsewhere, S)).toBeUndefined();
    expect(gate(elsewhere).details.map((d) => d.code)).toContain("REVIEW_MISSING");
  });
});

describe("bounded failure handling (L10)", () => {
  it("trips the circuit breaker on repeated failures with one root cause, and the engineer's resume resets it", () => {
    const j = incidentJournal();
    expect(breakerTrip(j.state)).toMatchObject({ count: 4, failure: { cls: "startup-timeout", signature: "ACPStartupTimeout" } });
    j.append("escalation.resumed", { reason: "fixed" });
    expect(breakerTrip(j.state)).toBeUndefined();
  });

  it("allows one transient failure, but stops at once on a non-transient cause", () => {
    const base = incidentJournal().state;
    const withFailures = (...results: object[]): TaskState => {
      const ids = results.map((_, i) => `f${i}`);
      const ds = Object.fromEntries(results.map((r, i) => [ids[i], { id: ids[i], nonce: ids[i], conversationId: `c${i}`, role: "reviewer" as const, kind: "message" as const, text: "", state: "FAILED" as const, result: r, createdAt: new Date(Date.now() + i).toISOString(), updatedAt: "" }]));
      return { ...base, dispatches: { ...base.dispatches, ...ds }, dispatchOrder: [...base.dispatchOrder, ...ids], breakerResetAt: new Date(Date.now() - 1000).toISOString() };
    };
    expect(breakerTrip(withFailures({ toolCalls: 0, errorCode: "ACPStartupTimeout", detail: STARTUP_TIMEOUT }))).toBeUndefined();
    expect(breakerTrip(withFailures({ toolCalls: 0, errorCode: "error", detail: "CLAUDE_TOKEN_MISSING: token file is empty" }))).toMatchObject({ count: 1, failure: { cls: "auth" } });
    expect(breakerTrip(withFailures({ toolCalls: 0, errorCode: "x", detail: "boom" }, { toolCalls: 0, errorCode: "ACPStartupTimeout", detail: STARTUP_TIMEOUT }))).toBeUndefined();
  });

  it("counts investigator and reviewer launches (including failed starts) against their own budget", () => {
    const s = incidentJournal().state;
    expect(s.used.readOnlyWorkerRuns).toBe(5);
    const ctx: PolicyContext = { ownsRepoLock: true, enabledEngines: ["claude"], bindingMemoryIds: [], shownMemoryIds: [], forbiddenPaths: [], now: Date.now() };
    const exec: TaskState = { ...s, mode: "Executing", used: { ...s.used, reasonerCalls: 0 }, budgets: { ...s.budgets, maxReadOnlyWorkerRuns: 5 } };
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r" }, exec, ctx)).toMatchObject({ ok: false, reason: expect.stringContaining("read-only worker budget exhausted (5/5)") });
    expect(validateAction({ type: "RUN_VERIFICATION", rationale: "r" }, exec, ctx)).toEqual({ ok: true });
  });
});

describe("P5B-N5: review scope is requested explicitly", () => {
  const ctx: PolicyContext = { ownsRepoLock: true, enabledEngines: ["claude"], bindingMemoryIds: [], shownMemoryIds: [], forbiddenPaths: [], now: Date.now() };
  const exec = (over: Partial<TaskState> = {}): TaskState => ({
    ...emptyTask(), id: "t", projectId: "p", title: "t", description: "d", mode: "Executing", budgets: { ...DEFAULT_BUDGETS },
    plan: { version: 1, approach: "a", steps: [], criteria: [{ id: "AC6", text: "design", evidenceType: "diff", revision: 1 }], touchSet: ["src/**"], risks: [], alternatives: [], memoryCited: [], status: "approved" },
    workers: [{ conversationId: "c", role: "implementer", engine: "claude", workerDir: "/w/w-c", proxyPort: 1, readOnly: false, createdAt: "t", status: "active" }],
    lastKnownStateId: "S1", ...over,
  } as TaskState);
  const scopeRejected: TaskState["lastGateRejection"] = { stateId: "S1", at: "t", signature: "REVIEW_SCOPE_MISMATCH:AC6", repeat: 1, problems: [{ code: "REVIEW_SCOPE_MISMATCH", criterionId: "AC6", message: "m", requiresWorkerExecution: false, requiresVerification: false, requiresReview: true, correctableWithoutExecution: false }] };

  it("a review request must state its scope; a focused one must say what to focus on", () => {
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewFocus: ["Full-scope review of the whole diff"] }, exec(), ctx)).toMatchObject({ ok: false, reason: expect.stringContaining("reviewScope") });
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewScope: "focused" }, exec(), ctx)).toMatchObject({ ok: false, reason: expect.stringContaining("reviewFocus") });
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewScope: "full", reviewFocus: ["AC6 design"] }, exec(), ctx)).toEqual({ ok: true });
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewScope: "focused", reviewFocus: ["naming"] }, exec(), ctx)).toEqual({ ok: true });
  });

  it("while the gate requires full-scope review evidence for this candidate, a focused review is refused with guidance", () => {
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewScope: "focused", reviewFocus: ["AC6"] }, exec({ lastGateRejection: scopeRejected }), ctx)).toMatchObject({ ok: false, reason: expect.stringContaining('reviewScope "full"') });
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewScope: "full", reviewFocus: ["AC6"] }, exec({ lastGateRejection: scopeRejected }), ctx)).toEqual({ ok: true });
    // A rejection of an earlier candidate does not constrain a review of a new one.
    expect(validateAction({ type: "REQUEST_REVIEW", rationale: "r", reviewScope: "focused", reviewFocus: ["AC6"] }, exec({ lastGateRejection: { ...scopeRejected, stateId: "S0" } }), ctx)).toEqual({ ok: true });
  });
});

describe("recovery of a task journaled by the previous Supervisor version", () => {
  it("replays an old-schema snapshot from the journal, preserving counters, sessions and valid evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "sv-recover-"));
    const old = incidentJournal(dir);
    const { readOnlyWorkerRuns: _derived, ...oldUsed } = old.state.used;
    writeFileSync(join(dir, "task.json"), JSON.stringify({ lastSeq: old.lastSeq, state: { ...old.state, used: oldUsed } })); // pre-schema snapshot
    const j = new Journal<TaskState>(dir, reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    const r = j.load();
    expect(r.fromSnapshot).toBe(false);
    expect(j.state.used).toMatchObject({ reasonerCalls: 15, workerTurns: 2, verificationRuns: 2, readOnlyWorkerRuns: 5 });
    expect(j.state.workers.filter((w) => w.role === "implementer").map((w) => w.conversationId)).toEqual(["impl-1"]);
    // Phase 3: evidence recorded without test analysis or criteria-bound reviews is not reused (conservative invalidation).
    expect(gate(j.state).details.map((d) => `${d.criterionId}:${d.code}`)).toEqual(["AC1:TEST_SOURCE_UNKNOWN", "AC2:REVIEW_SCOPE_MISMATCH", "AC3:TEST_SOURCE_UNKNOWN", "AC5:REVIEW_SCOPE_MISMATCH"]);
    expect(gate(bound(j.state)).ok).toBe(true); // the same evidence with its bindings is valid after replay

    const dx = diagnose(j.state);
    expect(dx.cause).toContain("4 consecutive worker turn(s)");
    expect(dx.cause).toContain("startup-timeout (ACPStartupTimeout)");
    expect(dx.safeToResume).toEqual(expect.arrayContaining([
      expect.stringContaining("Verification ev-cur (passed) is bound to the current checkout"),
      expect.stringContaining("Review rv-ok (passed) is valid for the current checkout"),
      "No instruction is UNCERTAIN or SUPERSEDED: nothing will be resent.",
      expect.stringContaining("Implementer session impl-1 is intact"),
    ]));
    expect(dx.recovery.join(" ")).toContain("agent-v adapter verify");

    j.snapshot();
    expect(new Journal<TaskState>(dir, reduce, emptyTask, 20, TASK_STATE_SCHEMA).load()).toMatchObject({ fromSnapshot: true, replayed: 0 });
  });
});
