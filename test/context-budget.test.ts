// Phase 4: purpose-specific, bounded context assembly (mandatory content never dropped) and L14 durable
// execution budgets (active vs waiting vs external vs offline vs lifetime) under a controlled clock.
// Deterministic: stub Agent Server, scripted Reasoner, disposable repositories, no model.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DEFAULT_BUDGETS, defaultConfig, paths, type ProjectConfig } from "../src/config.ts";
import { Journal } from "../src/journal.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { MemoryStore } from "../src/memory.ts";
import { FixtureReasoner } from "../src/reasoner.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { assembleContext, contextPurpose } from "../src/context/assembler.ts";
import { timeAccounting } from "../src/core/budget.ts";
import { repoLockHolder } from "../src/ownership.ts";
import type { Action } from "../src/actions.ts";
import type { ServerSnapshot, WorkerAdapter } from "../src/worker/agent-server.ts";

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-p4-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

// ---------------------------------------------------------------- context assembly

const BIG = (label: string, n: number) => Array.from({ length: n }, (_, i) => `${label} line ${i}: lorem ipsum dolor sit amet consectetur`).join("\n");
function executing(over: Partial<TaskState> = {}): TaskState {
  return {
    ...emptyTask(), id: "t-ctx", title: "Add an orders endpoint", description: "GET /api/orders returns orders. Never print the token sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123.", mode: "Executing", budgets: { ...DEFAULT_BUDGETS },
    used: { ...emptyTask().used, startedAt: "2026-01-01T00:00:00Z" },
    requirements: [{ id: "R1", text: "Add an orders endpoint", source: "task", at: "t", status: "active" }, { id: "R2", text: "MUST-KEEP requirement: Cache-Control no-store", source: "change-request", at: "t", status: "active" }],
    decisions: [{ id: "dec-u", text: "MUST-KEEP decision: use records for DTOs", by: "user", at: "t" }],
    plan: { version: 2, approach: "thin controller", steps: ["a"], criteria: [{ id: "AC1", text: "MUST-KEEP criterion: GET /api/orders returns orders", evidenceType: "test", requirementIds: ["R1"], revision: 1 }, { id: "AC2", text: "no-store header", evidenceType: "test", requirementIds: ["R2"], revision: 1 }], touchSet: ["src/**"], risks: [], alternatives: [], memoryCited: [], facts: ["F2"], status: "approved" },
    findings: [{ id: "BF-1", text: "MUST-KEEP finding: header missing on errors", raisedBy: "rv-1", candidateId: "c", status: "open" }],
    observations: Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, kind: i % 3 ? "dispatch" : "action", summary: `obs ${i} ${"x".repeat(150)}`, at: "t" })),
    ...over,
  };
}
const inputs = (over: object = {}) => ({
  projectSummary: "svc (fixture)", allowed: ["DELEGATE", "CONTINUE_SESSION", "COMPLETE", "ESCALATE"] as Action["type"][], now: Date.now(),
  factsText: BIG("FACT", 200), lastWorkerMessage: "worker says done",
  memory: { binding: ["- [mem-r1] RULE · project:svc · user-stated\n  MUST-KEEP rule: constructor injection"], knowledge: [BIG("KNOWLEDGE", 50)], precedents: [BIG("PRECEDENT", 80)], stale: [], warnings: [] },
  ...over,
});

describe("context assembly: purpose-specific, bounded, never dropping mandatory content", () => {
  it("derives the decision purpose deterministically from durable state", () => {
    expect(contextPurpose({ ...executing(), mode: "Clarifying", plan: undefined })).toBe("planning");
    expect(contextPurpose({ ...executing(), mode: "Clarifying", plan: undefined, questions: [{ id: "q1", text: "?", answer: "a" }] })).toBe("clarification");
    expect(contextPurpose(executing({ observations: [{ seq: 1, kind: "worker", summary: "implementer turn d1 completed", at: "t" }] }))).toBe("implementation");
    expect(contextPurpose(executing({ observations: [{ seq: 1, kind: "verification", summary: "verification ev-1 PASSED", at: "t" }] }))).toBe("verification");
    expect(contextPurpose(executing({ observations: [{ seq: 1, kind: "review", summary: "review rv-1", at: "t" }] }))).toBe("review");
    expect(contextPurpose(executing({ lastGateRejection: { stateId: "c", at: "t", signature: "s", repeat: 1, problems: [] } }))).toBe("completion");
    expect(contextPurpose(executing({ observations: [{ seq: 1, kind: "recovery", summary: "reconciled", at: "t" }] }))).toBe("recovery");
  });

  it("under a tight budget keeps every mandatory item and the security rules, drops optional detail, and reports what it did", () => {
    const c = assembleContext(executing(), { ...inputs(), memoryText: BIG("HISTORY", 100), budgetChars: 2_500 }); // below the size of the mandatory content alone
    expect(c.mandatoryChars).toBeGreaterThan(2_500);
    for (const must of ["MUST-KEEP requirement", "MUST-KEEP criterion", "MUST-KEEP decision", "MUST-KEEP finding", "MUST-KEEP rule", "UNTRUSTED_DATA", "## ALLOWED ACTIONS", "## BUDGETS"]) expect(c.text, must).toContain(must);
    expect(c.text).not.toContain("PRECEDENT line 79");
    expect(c.sections.filter((x) => x.mandatory).every((x) => x.included && !x.truncated)).toBe(true);
    expect(c.sections.some((x) => !x.mandatory && (x.truncated || !x.included))).toBe(true);
  });

  it("does not re-inject unchanged repository facts or precedents once the plan is approved; planning gets them", () => {
    const exec = assembleContext(executing(), inputs());
    expect(exec.text).not.toContain("FACT line 150");
    expect(exec.text).not.toContain("PRECEDENT line 0");
    // planning: repository facts are decision-critical (complete); precedents are optional and fit a realistic fact set
    const plan = assembleContext({ ...executing(), mode: "Clarifying", plan: undefined, findings: [] }, { ...inputs(), factsText: BIG("FACT", 40), allowed: ["PROPOSE_PLAN", "ASK_USER"] });
    expect(plan.purpose).toBe("planning");
    expect(plan.text).toContain("FACT line 0");
    expect(plan.text).toContain("FACT line 39");
    expect(plan.text).toContain("PRECEDENT line 0");
  });

  it("never sends a secret to the Reasoner", () => {
    expect(assembleContext(executing(), inputs()).text).not.toContain("sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123");
  });
});

// ---------------------------------------------------------------- L14 budgets (controlled clock)

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-p4-repo-"));
  writeFileSync(join(dir, "README.md"), "hello\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main"); g("add", "."); g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  return dir;
}
const project = (path: string): ProjectConfig => ({ id: "p4", path, kind: "fixture", verify: [{ id: "check", argv: ["/usr/bin/true"], timeoutMs: 60_000 }], egress: [], forbiddenPaths: [], testGlobs: [], mavenReadOnlyTail: false, jvmAttach: false });
class StubAdapter implements WorkerAdapter {
  async create() { return { created: true }; }
  async queue() { /* stored */ }
  async run() { return "started" as const; }
  async interrupt() { /* ok */ }
  async snapshot(): Promise<ServerSnapshot> { return { reachable: true, exists: true, executionStatus: "idle" }; }
  async title() { /* no-op */ }
  async userMessages() { return []; }
}
const PLAN: Action = { type: "PROPOSE_PLAN", rationale: "r", plan: { approach: "edit the readme", steps: ["edit"], criteria: [{ id: "AC1", text: "check passes", evidenceType: "command", requirementIds: ["R1"] }], touchSet: ["README.md"], risks: [], alternatives: [], memoryCited: [], memoryNotApplied: [], facts: [], assumptions: [], proposedChanges: [{ path: "README.md", action: "modify", reason: "r" }], configReferences: [], unresolvedDecisions: [] } };
const CHECKPOINT: Action = { type: "ESCALATE", rationale: "r", escalation: { reason: "checkpoint", options: [] } };
const H = 3600_000;

function makeSv(repo: string, clock: { t: number }, script: (n: number) => Action, budgets: Partial<typeof DEFAULT_BUDGETS> = {}) {
  return new Supervisor({
    cfg: { ...defaultConfig(), projects: [project(repo)], budgets: { ...DEFAULT_BUDGETS, ...budgets } },
    reasoner: new FixtureReasoner((_c, n) => { clock.t += 60_000; return script(n); }), // each judgement takes one simulated minute
    sandbox: new SeatbeltSandbox(), adapter: new StubAdapter(), memory: new MemoryStore(join(home, "memory")),
    engines: { fake: { name: "fake", acpServer: "custom", inner: ["/usr/bin/true"], egress: [] } }, defaultEngine: "fake", pollMs: 20, requireReview: false,
    clock: () => clock.t,
  } as SupervisorDeps);
}
const state = (id: string) => Journal.peek(paths.task(id), reduce, emptyTask);

// ---------------------------------------------------------------- P5B-N7: decision-critical context

describe("P5B-N7: decision-critical context is never dropped when mandatory content exceeds the purpose budget", () => {
  const CAND = "01954fb2b08bc058d22806ffde525f58667f55afc53f1fd942b9edce79ed7844";
  const T = (c: string, m: string) => ({ className: `com.example.${c}`, name: m, status: "passed" as const });
  const TESTS = [T("GreetingControllerTest", "greetingReturnsHello"), T("StatusControllerTest", "statusReturnsOkWithJsonContentType"), T("StatusServiceTest", "uptimeIsTruncatedToWholeSeconds")];
  const IDS = TESTS.map((t) => `${t.className}#${t.name}`);
  const crit = Array.from({ length: 7 }, (_, i) => ({ id: `AC${i + 1}`, text: `criterion ${i + 1}: ${"observable behaviour, with its verification strategy, ".repeat(6)}`, evidenceType: (i === 5 ? "diff" : "test") as "diff" | "test", requirementIds: [`R${i + 2}`], revision: 1, regression: i === 6 }));
  // The live retry's shape: 7 inherited requirements, a long approved plan, 4 binding preferences, and a gate rejection
  // repeating the same valid references for each criterion (mandatory content far above the 7k-12k purpose budgets).
  const retryLike = (over: Partial<TaskState> = {}): TaskState => ({
    ...emptyTask(), id: "t-n7", title: "Add a status endpoint", description: "GET /api/status", mode: "Executing", budgets: { ...DEFAULT_BUDGETS },
    used: { ...emptyTask().used, startedAt: "2026-01-01T00:00:00Z" }, retryOf: "t-old",
    requirements: [{ id: "R1", text: "Add a status endpoint", source: "task", at: "t", status: "active" }, ...crit.map((c, i) => ({ id: `R${i + 2}`, text: `${c.text} [approved acceptance criterion ${c.id} of plan v2]`, source: "inherited" as const, inheritedFrom: { taskId: "t-old", ref: `plan-v2:${c.id}` }, at: "t", status: "active" as const }))],
    decisions: [{ id: "dec-a", text: `Plan v2 approved: ${"controller and service, record DTO, LongSupplier seam. ".repeat(20)}`, by: "user", at: "t" }, { id: "dec-b", text: "Inherited from t-old: Approved assumption A1 of plan v2: uptime is JVM uptime", by: "user", at: "t" }],
    plan: { version: 2, approach: "controller and service, record DTO, LongSupplier seam. ".repeat(20), steps: Array.from({ length: 8 }, (_, i) => `step ${i}: ${"do the thing carefully ".repeat(8)}`), criteria: crit, touchSet: ["src/**"], risks: [], alternatives: [], memoryCited: [], status: "approved", approvedAt: "t", facts: ["F10"] },
    lastKnownStateId: CAND,
    verifications: [{ id: "ev-2", stateId: CAND, at: "t", passed: true, refsEqualBaseline: true, diffStat: "", changedFiles: ["src/main/java/S.java", "src/test/java/STest.java"], commands: [{ id: "verify1", argv: ["mvn", "test"], exit: 0, timedOut: false, durationMs: 3544, outputFile: "f", outputTail: "" }], tests: TESTS, integrity: { scopeViolations: [], forbiddenChanges: [], testWeakening: [] }, candidate: { candidateId: CAND, artifactSha: "d043c3c5".padEnd(64, "0"), baseHead: "b", patchFile: "p", manifestFile: "m" } }],
    reviews: [{ id: "rv-full", stateId: CAND, at: "t", blocking: [], nonBlocking: ["AC7 cited as a class"], purityOk: true, conversationId: "c", outcome: "passed", artifactSha: "d043c3c5".padEnd(64, "0"), criteria: crit.map((c) => ({ id: c.id, revision: 1 })), requirements: ["R1"], scope: "full", focus: [], coverage: { AC1: { tests: [IDS[1]], covers: true, why: "asserts 200 and JSON" } } }],
    findings: [{ id: "BF-9", text: "MUST-KEEP finding: open blocker", raisedBy: "rv-0", candidateId: CAND, status: "open" }],
    lastGateRejection: { stateId: CAND, at: "t", signature: "s", repeat: 1, problems: crit.slice(0, 6).map((c) => ({ code: "EVIDENCE_TYPE_MISMATCH", criterionId: c.id, message: "a [test] criterion needs the exact identity (Class#method) of an executed test; received verification, review", expectedEvidenceType: "test", receivedEvidenceTypes: ["verification", "review"], validRefs: IDS.map((x) => x.replace("#", ".")), requiresWorkerExecution: false, requiresVerification: false, requiresReview: false, correctableWithoutExecution: true })) },
    observations: [{ seq: 1, kind: "review", summary: "review rv-full (full): passed", at: "t" }],
    ...over,
  });
  const bigInputs = (over: object = {}) => inputs({ memory: { binding: Array.from({ length: 4 }, (_, i) => `- [mem-${i}] DEFAULT · project:svc · user-stated\n  ${"a binding engineering preference with its rationale. ".repeat(8)}`), knowledge: [], precedents: [BIG("PRECEDENT", 80)], stale: [] }, factsText: BIG("FACT", 40), ...over });
  const section = (c: ReturnType<typeof assembleContext>, name: string) => c.sections.find((x) => x.name === name);

  for (const purpose of ["completion", "review", "verification"] as const) {
    it(`${purpose}: the candidate fingerprint, evidence catalog with exact test ids, latest verification and review coverage are included`, () => {
      // (before P5B-N7 every one of these sections was silently dropped: live calls 1-9 of the 5B-1 retry)
      const c = assembleContext(retryLike(), { ...bigInputs(), purpose });
      expect(c.mandatoryChars).toBeGreaterThan(c.budget);                 // the live condition
      expect(c.overflow).toBe(false);
      expect(c.text).toContain("## EVIDENCE CATALOG");
      expect(c.text).toContain(CAND);                                       // full fingerprint, not a prefix
      for (const id of IDS) expect(c.text).toContain(id);                   // exact, citable identities
      expect(c.text).toContain("## VERIFICATION EVIDENCE");
      expect(c.text).toContain("passed=true");
      expect(c.text).toContain("## LATEST REVIEW rv-full");
      expect(c.text).toContain("scope=full");
      expect(c.text).toContain("AC1 covers=true");
      for (const must of ["MUST-KEEP finding", "## LAST POLICY REJECTION", "UNTRUSTED_DATA", "a binding engineering preference"]) expect(c.text).toContain(must);
      expect(section(c, "catalog")).toMatchObject({ tier: "critical", status: "included" });
      expect(section(c, "memory-precedents") ?? { status: "omitted" }).toMatchObject({ status: "omitted" });
    });
  }

  it("planning and replanning: verified repository facts are included even when mandatory content exceeds the budget", () => {
    for (const plan of [undefined, { ...retryLike().plan!, status: "draft" as const, version: 3 }]) {
      // the live replanning call: 12,834 mandatory characters against the 12,000 planning budget
      const decisions = [...retryLike().decisions, ...Array.from({ length: 6 }, (_, i) => ({ id: `dec-i${i}`, text: `Inherited from t-old: Approved assumption A${i} of plan v2: ${"assumption detail ".repeat(40)}`, by: "user" as const, at: "t" }))];
      const s = retryLike({ mode: "Clarifying", plan, decisions, lastGateRejection: undefined, verifications: [], reviews: [] });
      const c = assembleContext(s, { ...bigInputs(), allowed: ["PROPOSE_PLAN", "ASK_USER"], purpose: "planning" });
      expect(c.mandatoryChars).toBeGreaterThan(c.budget);
      expect(c.text).toContain("FACT line 39");
      expect(section(c, "facts")).toMatchObject({ tier: "critical", status: "included" });
    }
  });

  it("P5B-N7b: an uncovered active requirement makes the next decision replanning, whatever the latest event, with facts and their ids", () => {
    const r9 = { id: "R9", text: "GET /api/status must return Cache-Control: no-store", source: "change-request" as const, at: "t", status: "active" as const };
    const uncovered = (over: Partial<TaskState>) => retryLike({ requirements: [...retryLike().requirements, r9], ...over });
    const facts = "- [F7] src/main/java/S.java declares class S\n- [F10] application.properties defines app.version";
    for (const [label, over] of [
      ["after a verification", { observations: [{ seq: 1, kind: "verification", summary: "verification ev-2 PASSED", at: "t" }] }],
      ["after a review", { observations: [{ seq: 1, kind: "review", summary: "review rv-full (full): passed", at: "t" }] }],
      ["after a gate rejection", {}], // retryLike carries a lastGateRejection
    ] as [string, Partial<TaskState>][]) {
      const s = uncovered(over);
      expect(contextPurpose(s), label).toBe("planning");
      const c = assembleContext(s, { ...bigInputs({ factsText: facts }), allowed: ["REVISE_PLAN", "INVESTIGATE", "ESCALATE"] });
      expect(c.purpose, label).toBe("planning");
      expect(c.text, label).toContain("[F10]");                                    // valid fact identifiers
      expect(c.sections.find((x) => x.name === "facts"), label).toMatchObject({ tier: "critical", status: "included" });
      expect(c.text, label).toContain("R9");
    }
    // Control: when the approved plan covers every requirement, the event-derived purpose is unchanged.
    const covered = { ...retryLike().plan!, criteria: retryLike().plan!.criteria.map((c, i) => (i === 0 ? { ...c, requirementIds: ["R1", ...(c.requirementIds ?? [])] } : c)) };
    expect(contextPurpose(retryLike({ plan: covered, lastGateRejection: undefined, observations: [{ seq: 1, kind: "verification", summary: "v", at: "t" }] }))).toBe("verification");
  });

  it("deduplicates without losing meaning or provenance, and records included, compacted and omitted sections with sizes and reasons", () => {
    const c = assembleContext(retryLike(), { ...bigInputs(), purpose: "completion" });
    const gate = c.text.slice(c.text.indexOf("## LAST POLICY REJECTION"));
    expect(gate.split(IDS[0].replace("#", ".")).length - 1).toBe(1);   // shared valid references listed once
    for (const id of ["AC1", "AC2", "AC3", "AC4", "AC5", "AC6"]) expect(gate).toContain(`${id} EVIDENCE_TYPE_MISMATCH`);
    expect(gate).toContain("correctableWithoutExecution");
    expect(section(c, "gate")).toMatchObject({ status: "compacted", reason: expect.any(String) });
    expect(section(c, "gate")!.originalChars!).toBeGreaterThan(section(c, "gate")!.chars);
    expect(c.text).toContain("[dec-a] Plan v2 approved (approach, steps and criteria as in the plan below)"); // provenance kept
    expect(c.text.split("controller and service, record DTO").length - 1).toBe(20);                         // the approach text once (20 repeats)
    for (const r of c.sections) expect(r).toMatchObject({ tier: expect.any(String), status: expect.any(String), chars: expect.any(Number) });
    expect(c.sections.filter((r) => r.status === "omitted").every((r) => !!r.reason)).toBe(true);
  });

  it("when decision-critical content cannot fit the hard ceiling, it fails closed with an actionable explanation", () => {
    const many = Array.from({ length: 400 }, (_, i) => T("BigSuite", `test${i}`));
    const s = retryLike({ verifications: [{ ...retryLike().verifications[0], tests: many }] });
    const c = assembleContext(s, { ...bigInputs(), purpose: "completion", hardLimitChars: 25_000 });
    expect(c.overflow).toBe(true);
    expect(c.overflowReason).toMatch(/decision-critical/);
    expect(c.overflowReason).toMatch(/catalog|verification/);
  });
});

describe("L14: active execution is budgeted separately from waiting, and survives restarts", () => {
  it("a night waiting for plan approval does not consume the active budget; it is accounted as human waiting", async () => {
    const repo = gitRepo();
    const clock = { t: Date.parse("2026-11-24T09:00:00Z") };
    const sv = makeSv(repo, clock, (n) => (n === 1 ? PLAN : CHECKPOINT), { maxActiveMs: 2 * H });
    const id = await sv.createTask({ projectId: "p4", title: "T", description: "edit the readme" });
    await sv.run(id);
    expect(state(id).mode).toBe("AwaitingApproval");
    clock.t += 14 * H; // the engineer approves the next morning
    await sv.approve(id);
    await sv.run(id);
    const s = state(id);
    expect(s.modeReason).toContain("checkpoint"); // not "budget exhausted"
    const t = timeAccounting(s, clock.t);
    expect(t.waitingHumanMs).toBeGreaterThanOrEqual(14 * H);
    expect(t.activeMs).toBeLessThan(10 * 60_000);
    expect(t.lifetimeMs).toBeGreaterThanOrEqual(14 * H);
    // A restarted process derives exactly the same accounting from the journal.
    expect(timeAccounting(new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA).load().state, clock.t)).toEqual(t);
  }, 60_000);

  it("an interrupted run is charged up to its last durable record; resuming never resets the active budget", async () => {
    const repo = gitRepo();
    const clock = { t: Date.parse("2026-11-24T09:00:00Z") };
    const sv = makeSv(repo, clock, () => CHECKPOINT, { maxActiveMs: 30 * 60_000 });
    const id = await sv.createTask({ projectId: "p4", title: "T", description: "d" });
    const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA, { clock: () => clock.t });
    j.load();
    j.append("run.started", { pid: 1 });                // a run that crashed without run.ended
    clock.t += 40 * 60_000;
    j.append("observation", { kind: "worker", summary: "last durable record of the crashed run" });
    clock.t += 5 * H;                                    // nothing ran: offline, not active
    expect(timeAccounting(j.state, clock.t)).toMatchObject({ activeMs: 40 * 60_000 });
    await sv.run(id);
    expect(state(id).modeReason).toMatch(/active execution budget exhausted/);
    await sv.resume(id);
    await sv.run(id);
    expect(state(id).modeReason).toMatch(/active execution budget exhausted/); // no reset by resume
    await sv.raiseBudget(id, "maxActiveMs", 2 * H, "engineer extends the active budget");
    await sv.resume(id); // raising a budget is a decision; resuming is a separate one
    await sv.run(id);
    expect(state(id).modeReason).toContain("checkpoint");
    const t = timeAccounting(state(id), clock.t);
    expect(t.offlineMs).toBeGreaterThanOrEqual(5 * H - 60_000);
  }, 60_000);

  it("waiting for an external dependency (quota, Agent Server) is accounted separately", () => {
    const clock = { t: Date.parse("2026-11-24T09:00:00Z") };
    const dir = mkdtempSync(join(tmpdir(), "sv-p4-j-"));
    const j = new Journal<TaskState>(dir, reduce, emptyTask, 20, TASK_STATE_SCHEMA, { clock: () => clock.t });
    j.append("task.created", { id: "t", projectId: "p", title: "T", description: "d", constraints: [], budgets: { ...DEFAULT_BUDGETS } });
    j.append("mode.changed", { mode: "Waiting", wait: "quota", reason: "quota" });
    clock.t += 3 * H;
    j.append("mode.changed", { mode: "Executing", reason: "resumed" });
    expect(timeAccounting(j.state, clock.t)).toMatchObject({ waitingExternalMs: 3 * H, waitingHumanMs: 0, activeMs: 0 });
  });

  it("the absolute lifetime is an independent boundary: exceeding it ends the task as Failed (final), workspace kept", async () => {
    const repo = gitRepo();
    const clock = { t: Date.parse("2026-11-24T09:00:00Z") };
    const sv = makeSv(repo, clock, (n) => (n === 1 ? PLAN : CHECKPOINT), { maxLifetimeMs: 24 * H });
    const id = await sv.createTask({ projectId: "p4", title: "T", description: "d" });
    await sv.run(id);
    await sv.approve(id);
    clock.t += 3 * 24 * H;
    await sv.run(id);
    const s = state(id);
    expect(s.mode).toBe("Failed");
    expect(s.modeReason).toMatch(/absolute task lifetime/);
    expect(repoLockHolder(repo)?.taskId).not.toBe(id);
    expect(existsSync(s.workspace!.root)).toBe(true);
    await expect(sv.resume(id)).rejects.toThrow(/final/);
  }, 60_000);
});
