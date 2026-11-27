// Phase 3: evidence integrity (ME-03, ME-04, ME-09, ME-10, L15, L16). Adversarial false-completion
// cases against the deterministic gate, static test analysis, and verification that refuses "exit 0"
// as test evidence. Deterministic; no model, no worker.
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DEFAULT_BUDGETS, type ProjectConfig } from "../src/config.ts";
import { applyReviewToFindings, emptyTask, type Criterion, type Finding, type ReviewEvidence, type TaskState, type TestAnalysis, type VerificationEvidence } from "../src/state.ts";
import { baselineFor, completionGate, integrity, testWeakeningOf } from "../src/verify.ts";
import { verify, type VerifyRunner } from "../src/verify.ts";
import { parseJavaTests, resolveTestRef } from "../src/evidence/tests.ts";
import { parseReviewResult } from "../src/evidence/review.ts";

const CAND = "c".repeat(64);
const OTHER = "d".repeat(64);
const ART = "a".repeat(64);
const NEW_TEST = "com.example.InfoControllerTest#returnsNameAndDescription";
const OLD_TEST = "com.example.GreetingControllerTest#greetingReturnsHello";

const criteria: Criterion[] = [
  { id: "AC1", text: "GET /api/info returns name and description", evidenceType: "test", requirementIds: ["R1"], revision: 1 },
  { id: "AC2", text: "mvn test passes", evidenceType: "command", requirementIds: ["R1"], revision: 1 },
  { id: "AC3", text: "thin controller, record DTO", evidenceType: "diff", requirementIds: ["R1"], revision: 1 },
];
const analysis = (over: Partial<TestAnalysis> = {}): TestAnalysis => ({
  adapter: "java-junit",
  methods: [
    { id: NEW_TEST, path: "src/test/java/com/example/InfoControllerTest.java", line: 20, disabled: false, assertions: 3 },
    { id: OLD_TEST, path: "src/test/java/com/example/GreetingControllerTest.java", line: 18, disabled: false, assertions: 2 },
  ],
  changes: { [NEW_TEST]: "new", [OLD_TEST]: "unchanged" }, deleted: [], executed: 2, skipped: [], newNotExecuted: [], ...over,
});
const verification = (over: Partial<VerificationEvidence> = {}): VerificationEvidence => ({
  id: "ev-1", stateId: CAND, at: "2026-11-24T10:00:00Z", passed: true, refsEqualBaseline: true, diffStat: "",
  changedFiles: ["src/main/java/com/example/InfoController.java", "src/test/java/com/example/InfoControllerTest.java"],
  commands: [{ id: "mvn", argv: ["mvn", "test"], exit: 0, timedOut: false, durationMs: 1, outputFile: "f", outputTail: "" }],
  tests: [{ className: "com.example.InfoControllerTest", name: "returnsNameAndDescription", status: "passed" }, { className: "com.example.GreetingControllerTest", name: "greetingReturnsHello", status: "passed" }],
  integrity: { scopeViolations: [], forbiddenChanges: [], testWeakening: [] },
  candidate: { candidateId: CAND, artifactSha: ART, baseHead: "b", patchFile: "p", manifestFile: "m" },
  testAnalysis: analysis(), ...over,
});
const review = (over: Partial<ReviewEvidence> = {}): ReviewEvidence => ({
  id: "rv-1", stateId: CAND, at: "2026-11-24T10:01:00Z", blocking: [], nonBlocking: [], purityOk: true, conversationId: "c", outcome: "passed",
  artifactSha: ART, criteria: criteria.map((c) => ({ id: c.id, revision: c.revision! })), requirements: ["R1"], scope: "full",
  coverage: { AC1: { tests: [NEW_TEST], covers: true, why: "asserts both fields" } }, ...over,
});
function task(over: Partial<TaskState> = {}): TaskState {
  return {
    ...emptyTask(), id: "t", projectId: "p", title: "info", description: "d", mode: "Executing", budgets: { ...DEFAULT_BUDGETS },
    requirements: [{ id: "R1", text: "info endpoint", source: "task", at: "t", status: "active" }],
    plan: { version: 1, approach: "a", steps: [], criteria, touchSet: ["src/**"], risks: [], alternatives: [], memoryCited: [], status: "approved", approvedAt: "2026-11-24T09:00:00Z" },
    verifications: [verification()], reviews: [review()], ...over,
  };
}
const CLAIMS = [
  { id: "AC1", status: "met" as const, evidenceRefs: [NEW_TEST] },
  { id: "AC2", status: "met" as const, evidenceRefs: [] },
  { id: "AC3", status: "met" as const, evidenceRefs: [] },
];
const gate = (t: TaskState, claims = CLAIMS, requireReview = true) => completionGate({ task: t, currentStateId: CAND, quiescent: true, quiescenceDetail: "", claims, requireReview });
const codes = (t: TaskState, claims = CLAIMS, requireReview = true) => gate(t, claims, requireReview).details.map((d) => `${d.criterionId ?? "-"}:${d.code}`);

describe("the completion gate: complete, traceable evidence", () => {
  it("accepts fully supported criteria and returns a ledger bound to criterion revision, candidate and artifact, with limitations", () => {
    const g = gate(task());
    expect(g.details).toEqual([]);
    expect(g.ledger.map((e) => `${e.criterionId}r${e.criterionRevision}:${e.kind}`)).toEqual(["AC1r1:test-execution", "AC1r1:review-coverage", "AC2r1:command-execution", "AC3r1:scope", "AC3r1:review-verdict"]);
    expect(g.ledger.every((e) => e.candidateId === CAND && e.artifactSha === ART && e.requirementIds.includes("R1"))).toBe(true);
    expect(g.ledger.find((e) => e.kind === "review-coverage")!.limitations).toEqual([expect.stringContaining("not a proof")]);
  });
});

describe("adversarial false completion is refused", () => {
  it("an unknown evidence type fails closed (ME-04)", () => {
    const t = task({ plan: { ...task().plan!, criteria: [...criteria, { id: "AC9", text: "manually checked", evidenceType: "manual" as Criterion["evidenceType"], requirementIds: ["R1"], revision: 1 }] } });
    expect(codes(t, [...CLAIMS, { id: "AC9", status: "met", evidenceRefs: [] }])).toEqual(["AC9:EVIDENCE_TYPE_UNSUPPORTED"]);
  });

  it("an invented evidence reference is refused, even next to a valid one", () => {
    expect(codes(task(), [{ ...CLAIMS[0], evidenceRefs: [NEW_TEST, "ev-made-up"] }, CLAIMS[1], CLAIMS[2]])).toEqual(["AC1:EVIDENCE_REF_INVALID"]);
  });

  it("test names resolve exactly: a bare method name or a suffix never matches another class's test (L15)", () => {
    expect(resolveTestRef("returnsNameAndDescription", new Set([NEW_TEST]))).toBeUndefined();
    expect(resolveTestRef("InfoControllerTest.returnsNameAndDescription", new Set([NEW_TEST]))).toBeUndefined();
    expect(resolveTestRef("com.example.InfoControllerTest.returnsNameAndDescription", new Set([NEW_TEST]))).toBe(NEW_TEST);
    expect(codes(task(), [{ ...CLAIMS[0], evidenceRefs: ["returnsNameAndDescription"] }, CLAIMS[1], CLAIMS[2]])).toEqual(["AC1:EVIDENCE_REF_INVALID"]);
  });

  it("an unrelated pre-existing passing test does not satisfy a new-behaviour criterion (ME-03)", () => {
    const t = task({ reviews: [review({ coverage: { AC1: { tests: [OLD_TEST], covers: true } } })] });
    expect(codes(t, [{ ...CLAIMS[0], evidenceRefs: [`com.example.GreetingControllerTest.greetingReturnsHello`] }, CLAIMS[1], CLAIMS[2]])).toEqual(["AC1:TEST_NOT_NEW_OR_CHANGED"]);
  });

  it("a build that ran zero tests is not test evidence (ME-10), and an excluded new test blocks completion", () => {
    expect(codes(task({ verifications: [verification({ tests: [], testAnalysis: analysis({ executed: 0 }) })] }))).toEqual(expect.arrayContaining(["-:TESTS_NOT_EXECUTED"]));
    expect(codes(task({ verifications: [verification({ testAnalysis: analysis({ newNotExecuted: [NEW_TEST] }) })] }))).toEqual(["-:TESTS_NOT_EXECUTED"]);
  });

  it("skipped, disabled and assertion-free tests are refused", () => {
    const skipped = task({ verifications: [verification({ tests: [{ className: "com.example.InfoControllerTest", name: "returnsNameAndDescription", status: "skipped" }, verification().tests[1]] })] });
    expect(codes(skipped)).toEqual(["AC1:TEST_SKIPPED"]);
    const disabled = task({ verifications: [verification({ testAnalysis: analysis({ methods: analysis().methods.map((m) => (m.id === NEW_TEST ? { ...m, disabled: true } : m)) }) })] });
    expect(codes(disabled)).toEqual(["AC1:TEST_DISABLED"]);
    const empty = task({ verifications: [verification({ testAnalysis: analysis({ methods: analysis().methods.map((m) => (m.id === NEW_TEST ? { ...m, assertions: 0 } : m)) }) })] });
    expect(codes(empty)).toEqual(["AC1:TEST_NO_ASSERTIONS"]);
  });

  it("a test the reviewer says does not check the behaviour is refused (semantic assessment)", () => {
    const t = task({ reviews: [review({ coverage: { AC1: { tests: [NEW_TEST], covers: false, why: "only checks the status code" } } })] });
    expect(gate(t).details).toEqual([expect.objectContaining({ criterionId: "AC1", code: "TEST_COVERAGE_UNCONFIRMED", message: expect.stringContaining("only checks the status code") })]);
  });

  it("stale candidate evidence is refused", () => {
    expect(codes(task({ verifications: [verification({ stateId: OTHER })] }))).toContain("-:VERIFICATION_STALE");
  });

  it("an approved requirement without a criterion blocks completion", () => {
    const t = task({ requirements: [...task().requirements, { id: "R2", text: "Cache-Control: no-store", source: "change-request", at: "t", status: "active" }] });
    expect(codes(t)).toEqual(["-:COVERAGE_MISSING"]);
  });

  it("anything awaiting the engineer or uncertain blocks completion", () => {
    expect(codes(task({ questions: [{ id: "q1", text: "?" }] }))).toEqual(["-:UNRESOLVED_STATE"]);
    expect(codes(task({ pendingReviews: { "rv-9": { id: "rv-9", candidateId: CAND, artifactSha: ART, criteria: [], requirements: [], scope: "full", focus: [], snapshotPath: "/x", snapshotStateId: "s", at: "t" } } }))).toEqual(["-:UNRESOLVED_STATE"]);
  });
});

describe("regression [test] criteria: pre-existing unchanged tests are established deterministically (Phase 5B AC7)", () => {
  const REG: Criterion = { id: "AC4", text: "existing behaviour is preserved; the existing tests pass unchanged", evidenceType: "test", requirementIds: ["R1"], revision: 1, regression: true };
  const withReg = (over: Partial<TaskState> = {}, crit: Criterion = REG) => {
    const t = task(over);
    const reviews = (over.reviews ?? t.reviews).map((r) => ({ ...r, criteria: [...(r.criteria ?? []), { id: crit.id, revision: 1 }] }));
    return { ...t, plan: { ...t.plan!, criteria: [...t.plan!.criteria, crit], touchSet: ["src/**", "pom.xml"] }, reviews };
  };
  const claims = (refs = [OLD_TEST]) => [...CLAIMS, { id: "AC4", status: "met" as const, evidenceRefs: refs }];
  const ac4 = (t: TaskState, c = claims()) => codes(t, c).filter((x) => x.startsWith("AC4:"));

  it("an unchanged pre-existing test, executed and passing in trusted verification of this candidate, with a passed full review, establishes it", () => {
    const g = gate(withReg(), claims());
    expect(g.details.map((d) => `${d.criterionId}:${d.code}`)).toEqual([]);
    expect(g.ledger.find((l) => l.criterionId === "AC4" && l.kind === "regression-baseline")).toMatchObject({ valid: true, limitations: expect.arrayContaining([expect.stringContaining("full-scope review")]) });
  });

  it("is never applied when the test itself, the build or the test environment changed", () => {
    expect(ac4(withReg({ verifications: [verification({ testAnalysis: analysis({ changes: { [NEW_TEST]: "new", [OLD_TEST]: "changed" } }) })] }))).toEqual(["AC4:TEST_COVERAGE_UNCONFIRMED"]);
    expect(ac4(withReg({ verifications: [verification({ changedFiles: [...verification().changedFiles, "pom.xml"] })] }))).toEqual(["AC4:TEST_COVERAGE_UNCONFIRMED"]);
    expect(ac4(withReg({ verifications: [verification({ changedFiles: [...verification().changedFiles, "src/test/resources/application.properties"] })] }))).toEqual(["AC4:TEST_COVERAGE_UNCONFIRMED"]);
    // a new test-source file with no test methods (a helper or test configuration) can change what existing tests run against
    expect(ac4(withReg({ verifications: [verification({ changedFiles: [...verification().changedFiles, "src/test/java/com/example/TestBeans.java"] })] }))).toEqual(["AC4:TEST_COVERAGE_UNCONFIRMED"]);
  });

  it("never overrides a reviewer who says the test does not cover it, and needs a passed FULL review of exactly this candidate", () => {
    const denied = review({ coverage: { AC1: { tests: [NEW_TEST], covers: true }, AC4: { tests: [OLD_TEST], covers: false, why: "greeting behaviour changed" } } });
    expect(ac4(withReg({ reviews: [denied] }))).toEqual(["AC4:TEST_COVERAGE_UNCONFIRMED"]);
    expect(ac4(withReg({ reviews: [review({ scope: "focused", focus: ["x"] })] }))).toEqual(["AC4:REVIEW_SCOPE_MISMATCH"]);
    expect(ac4(withReg({ reviews: [review({ artifactSha: "e".repeat(64) })] }))).toEqual(["AC4:REVIEW_SCOPE_MISMATCH"]);
  });

  it("does not apply to new tests, to non-regression criteria, or when integrity found test weakening", () => {
    expect(ac4(withReg(), claims([NEW_TEST]))).toEqual(["AC4:TEST_COVERAGE_UNCONFIRMED"]);                // a new test needs semantic confirmation
    expect(ac4(withReg({}, { ...REG, regression: false }))).toEqual(["AC4:TEST_NOT_NEW_OR_CHANGED"]);    // a new behaviour needs a new test
    expect(ac4(withReg({ verifications: [verification({ integrity: { scopeViolations: [], forbiddenChanges: [], testWeakening: ["removed assertion"] } })] }))).toContain("AC4:TEST_COVERAGE_UNCONFIRMED");
    expect(ac4(withReg({ verifications: [verification({ tests: [verification().tests[0], { ...verification().tests[1], status: "skipped" }] })] }))).toEqual(["AC4:TEST_SKIPPED"]);
  });
});

describe("review evidence is bound to the candidate, the artifact and the criterion revisions (L16)", () => {
  it("a modified criterion needs reassessment; unrelated evidence stays valid", () => {
    const t = task({ plan: { ...task().plan!, criteria: criteria.map((c) => (c.id === "AC3" ? { ...c, text: "thin controller, record DTO, no service", revision: 2 } : c)) } });
    expect(codes(t)).toEqual(["AC3:REVIEW_SCOPE_MISMATCH"]); // AC1 and AC2 evidence is not invalidated
  });

  it("a wording-only change keeps the revision, so the evidence stays valid", () => {
    const t = task({ plan: { ...task().plan!, criteria: criteria.map((c) => (c.id === "AC3" ? { ...c, text: "Thin controller; record DTO." } : c)) } });
    expect(codes(t)).toEqual([]);
  });

  it("a focused review, or a review of another artifact, is not full evidence", () => {
    expect(codes(task({ reviews: [review({ scope: "focused", focus: ["naming"] })] }))).toEqual(["AC1:REVIEW_SCOPE_MISMATCH", "AC3:REVIEW_SCOPE_MISMATCH"]);
    expect(codes(task({ reviews: [review({ artifactSha: "e".repeat(64) })] }))).toEqual(["AC1:REVIEW_SCOPE_MISMATCH", "AC3:REVIEW_SCOPE_MISMATCH"]);
  });

  it("P5B-N5: a missing full review gets actionable feedback; legacy reviews without a scope are never full evidence", () => {
    const focused = gate(task({ reviews: [review({ scope: "focused", focus: ["Full-scope review of the whole diff"] })] })).details.find((d) => d.criterionId === "AC3")!;
    expect(focused.code).toBe("REVIEW_SCOPE_MISMATCH");
    expect(focused.message).toContain('reviewScope "full"');            // says how to obtain the evidence
    const none = gate(task({ reviews: [] })).details.find((d) => d.criterionId === "AC3")!;
    expect(none.message).toContain('reviewScope "full"');
    const legacy = review({ scope: undefined as unknown as "full" });  // recorded before scopes existed
    expect(codes(task({ reviews: [legacy] }))).toEqual(["AC1:REVIEW_SCOPE_MISMATCH", "AC3:REVIEW_SCOPE_MISMATCH"]);
  });

  it("a reviewer that fails to start after a valid review does not invalidate it", () => {
    const failed = review({ id: "rv-2", outcome: "timeout", failure: { code: "ACPStartupTimeout", cls: "startup-timeout", detail: "x" }, coverage: undefined });
    expect(codes(task({ reviews: [review(), failed] }))).toEqual([]);
  });

  it("parses the reviewer's verdict strictly; no verdict means no evidence", () => {
    expect(parseReviewResult('ok\nREVIEW_RESULT: {"blocking": [], "nonBlocking": [], "resolved": [{"id": "BF-1", "why": "fixed"}], "coverage": {"AC1": {"tests": ["a.B#c"], "covers": true}}}')).toMatchObject({ resolved: [{ id: "BF-1" }], coverage: { AC1: { covers: true } } });
    expect(parseReviewResult("looks good to me")).toBeUndefined();
  });
});

describe("blocking findings are durable (ME-09)", () => {
  const blocking = review({ id: "rv-b", outcome: "blocking", blocking: ["info endpoint leaks the stack trace"] });
  it("a later generic pass of the same candidate does not close a blocking finding", () => {
    let f: Finding[] = applyReviewToFindings([], blocking, "t1");
    f = applyReviewToFindings(f, review({ id: "rv-pass" }), "t2");
    expect(f).toEqual([expect.objectContaining({ id: "BF-1", status: "open", candidateId: CAND })]);
    expect(codes(task({ reviews: [blocking, review({ id: "rv-pass" })], findings: f }))).toEqual(["-:FINDING_OPEN"]);
  });

  it("re-reviewing the same candidate cannot 'resolve' it; only a review of changed code that names the fix can", () => {
    let f = applyReviewToFindings([], blocking, "t1");
    f = applyReviewToFindings(f, review({ id: "rv-same", resolved: [{ id: "BF-1", why: "fine actually" }] }), "t2");
    expect(f[0].status).toBe("open");
    f = applyReviewToFindings(f, review({ id: "rv-new-generic", stateId: OTHER }), "t3");
    expect(f[0].status).toBe("open");
    f = applyReviewToFindings(f, review({ id: "rv-new", stateId: OTHER, resolved: [{ id: "BF-1", why: "error handler added" }] }), "t4");
    expect(f[0]).toMatchObject({ status: "resolved", resolution: { by: "review", ref: "rv-new", candidateId: OTHER } });
  });

  it("an infrastructure failure is never a finding", () => {
    expect(applyReviewToFindings([], review({ outcome: "infrastructure-failure", blocking: [] }), "t")).toEqual([]);
  });
});

// ---------------------------------------------------------------- static test analysis and verification

const JAVA = `package com.example;

import org.junit.jupiter.api.*;

class InfoControllerTest {
    @Test
    void returnsNameAndDescription() throws Exception {
        // assertThat( in a comment is not a check
        mvc.perform(get("/api/info")).andExpect(status().isOk());
    }

    @Test
    void noChecksAtAll() { String s = "assertEquals(1, 1)"; service.call(); }

    @Test
    void checksThroughHelper() { expectInfo("x"); }

    @Disabled("flaky")
    @Test
    void disabledOne() { assertTrue(true); }

    @ParameterizedTest
    @ValueSource(strings = {"a", "b"})
    void parameterized(String v) { assertNotNull(v); }

    private void expectInfo(String v) { assertEquals("x", v); }

    @Nested
    class WhenMissing {
        @Test
        void returns404() { assertThat(1).isEqualTo(1); }
    }
}
`;

describe("Java test analysis (static: identity, enabled state, checks; never semantic proof)", () => {
  it("finds exact identities, disabled tests, assertion-free tests (ignoring comments and strings), helper checks and nested classes", () => {
    const m = Object.fromEntries(parseJavaTests("src/test/java/com/example/InfoControllerTest.java", JAVA).map((t) => [t.id, t]));
    expect(Object.keys(m).sort()).toEqual([
      "com.example.InfoControllerTest#checksThroughHelper", "com.example.InfoControllerTest#disabledOne", "com.example.InfoControllerTest#noChecksAtAll",
      "com.example.InfoControllerTest#parameterized", "com.example.InfoControllerTest#returnsNameAndDescription", "com.example.InfoControllerTest$WhenMissing#returns404",
    ]);
    expect(m["com.example.InfoControllerTest#noChecksAtAll"].assertions).toBe(0);
    expect(m["com.example.InfoControllerTest#returnsNameAndDescription"].assertions).toBe(1);
    expect(m["com.example.InfoControllerTest#checksThroughHelper"].assertions).toBe(1);
    expect(m["com.example.InfoControllerTest#disabledOne"].disabled).toBe(true);
    expect(m["com.example.InfoControllerTest#returnsNameAndDescription"].line).toBe(7);
  });
});

// ---------------------------------------------------------------- Stage 0: one test analysis for the gate and weakening

const BASE_TEST = `package com.example;
class LoanControllerTest {
    @Test
    void borrows() throws Exception {
        mvc.perform(post("/api/loans")).andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(1));
    }

    @Test
    void refuses() { assertThat(service.borrow(1, 3)).isNull(); }
}
`;

function weakeningRepo(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "sv-weak-"));
  const file = "src/test/java/com/example/LoanControllerTest.java";
  mkdirSync(join(dir, "src/test/java/com/example"), { recursive: true });
  writeFileSync(join(dir, file), BASE_TEST);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main"); g("add", "."); g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  return { dir, file };
}
const testProject = (path: string): ProjectConfig => ({ id: "p", path, kind: "fixture", verify: [], egress: [], forbiddenPaths: ["pom.xml"], testGlobs: ["src/test/**/*.java"], mavenReadOnlyTail: false });

describe("Stage 0: the weakening check and the evidence gate use the same test analysis", () => {
  it("treats @EnabledIf(\"false\") and unconditional aborts as disabled, like @Disabled", () => {
    const src = `package p;\nclass T {\n  @Test @EnabledIf("false") void a() { assertTrue(true); }\n  @Test void b() { assumeTrue(false); assertTrue(true); }\n  @Test void c() { Assumptions.abort("later"); }\n  @Test void d() { assumeTrue(flag); assertTrue(true); }\n}\n`;
    const disabled = Object.fromEntries(parseJavaTests("T.java", src).map((t) => [t.method, t.disabled]));
    expect(disabled).toEqual({ a: true, b: true, c: true, d: false });
  });

  it("detects weakening the earlier text heuristic missed: commented-out checks and tests, MockMvc expectations, aborts", async () => {
    const cases: [string, (s: string) => string, RegExp][] = [
      ["a commented-out MockMvc expectation", (s) => s.replace('.andExpect(jsonPath("$.id").value(1))', '/* .andExpect(jsonPath("$.id").value(1)) */'), /assertions 3 → 2/],
      ["a commented-out test", (s) => s.replace("    @Test\n    void refuses()", "    // @Test\n    void refuses()"), /tests 2 → 1/],
      ["an unconditional abort", (s) => s.replace("void refuses() {", "void refuses() { assumeTrue(false);"), /disabled or aborted tests 0 → 1/],
    ];
    for (const [what, edit, expected] of cases) {
      const { dir, file } = weakeningRepo();
      const baseline = await baselineFor(dir, testProject(dir));
      expect(baseline.testStats?.[file], what).toEqual({ tests: 2, asserts: 3, disabled: 0 });
      writeFileSync(join(dir, file), edit(BASE_TEST));
      expect(testWeakeningOf(dir, baseline).join("; "), what).toMatch(expected);
    }
  });

  it("does not flag a change that keeps every test and check (no new false positives)", async () => {
    const { dir, file } = weakeningRepo();
    const baseline = await baselineFor(dir, testProject(dir));
    writeFileSync(join(dir, file), BASE_TEST.replace("void refuses() {", "void refuses() {\n        // clarified: member 3 is suspended\n        assertThat(service.borrow(1, 2)).isNotNull();"));
    expect(testWeakeningOf(dir, baseline)).toEqual([]);
  });

  it("fails closed on a baseline recorded before Stage 0 (its counts came from a different heuristic)", async () => {
    const { dir, file } = weakeningRepo();
    const { testStats: _ignored, ...legacy } = await baselineFor(dir, testProject(dir));
    expect(testWeakeningOf(dir, { ...legacy, testCounts: { [file]: 2 }, assertCounts: { [file]: 2 } })).toEqual([expect.stringMatching(/predates the unified test analysis/)]);
  });

  it("forbidden changes use the one protected-surface classifier (any depth) plus the project's own paths", async () => {
    const { dir } = weakeningRepo();
    mkdirSync(join(dir, "module/.mvn"), { recursive: true });
    writeFileSync(join(dir, "module/CLAUDE.md"), "x");
    writeFileSync(join(dir, "module/.mvn/jvm.config"), "x");
    writeFileSync(join(dir, "pom.xml"), "<project/>");
    writeFileSync(join(dir, "README.md"), "x");
    const r = await integrity(dir, testProject(dir), { touchSet: ["**/*", "*"] } as unknown as Parameters<typeof integrity>[2], undefined);
    expect(r.forbiddenChanges.sort()).toEqual(["module/.mvn/jvm.config", "module/CLAUDE.md", "pom.xml"]);
  });
});

function javaRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-ev-repo-"));
  mkdirSync(join(dir, "src/test/java/com/example"), { recursive: true });
  writeFileSync(join(dir, "src/test/java/com/example/GreetingControllerTest.java"), "package com.example;\nclass GreetingControllerTest {\n  @Test\n  void greetingReturnsHello() { assertEquals(1, 1); }\n}\n");
  writeFileSync(join(dir, ".gitignore"), "target/\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main"); g("add", "."); g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  // the task adds a new test
  writeFileSync(join(dir, "src/test/java/com/example/InfoControllerTest.java"), "package com.example;\nclass InfoControllerTest {\n  @Test\n  void returnsInfo() { assertEquals(2, 2); }\n}\n");
  return dir;
}
const surefire = (cases: [string, string][]) => `<testsuite>${cases.map(([c, n]) => `<testcase classname="${c}" name="${n}"/>`).join("")}</testsuite>`;
const runnerWriting = (xml?: string): VerifyRunner => ({
  run: async (_argv, cwd) => {
    if (xml) { mkdirSync(join(cwd, "target/surefire-reports"), { recursive: true }); writeFileSync(join(cwd, "target/surefire-reports/TEST-x.xml"), xml); }
    return { code: 0, timedOut: false, durationMs: 1, output: "BUILD SUCCESS" };
  },
});
const javaProject = (path: string): ProjectConfig => ({ id: "j", path, kind: "fixture", verify: [{ id: "mvn", argv: ["mvn", "test"], timeoutMs: 60_000, reportsDir: "target/surefire-reports" }], egress: [], forbiddenPaths: [], testGlobs: ["src/test/**/*.java"], mavenReadOnlyTail: false, jvmAttach: false });
const run = async (repo: string, runner: VerifyRunner) => verify({ repo, project: javaProject(repo), task: { ...emptyTask(), id: "t" }, evidenceDir: mkdtempSync(join(tmpdir(), "sv-ev-")), snapshotRoot: mkdtempSync(join(tmpdir(), "sv-snap-")), runner });

describe("ME-10: a zero exit code is not test evidence", () => {
  it("a build that executed no tests does not pass", async () => {
    const v = await run(javaRepo(), runnerWriting());
    expect(v.passed).toBe(false);
    expect(v.testAnalysis).toMatchObject({ executed: 0, changes: { "com.example.InfoControllerTest#returnsInfo": "new", "com.example.GreetingControllerTest#greetingReturnsHello": "unchanged" } });
  });

  it("a new test that did not run (excluded) does not pass; when it runs, verification passes", async () => {
    const repo = javaRepo();
    const excluded = await run(repo, runnerWriting(surefire([["com.example.GreetingControllerTest", "greetingReturnsHello"]])));
    expect(excluded.passed).toBe(false);
    expect(excluded.testAnalysis?.newNotExecuted).toEqual(["com.example.InfoControllerTest#returnsInfo"]);
    const ok = await run(repo, runnerWriting(surefire([["com.example.GreetingControllerTest", "greetingReturnsHello"], ["com.example.InfoControllerTest", "returnsInfo"]])));
    expect(ok.passed).toBe(true);
  });
});
