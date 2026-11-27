// Phase 3: repository-grounded planning (ME-02), the clarification policy, requirements and the
// acceptance-criteria lifecycle (L13). Deterministic: a disposable copy of the Spring Boot fixture,
// a scripted Reasoner and a stub Agent Server. The preserved second fixture task is never touched.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { cpSync, existsSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DEFAULT_BUDGETS, defaultConfig, paths, type ProjectConfig } from "../src/config.ts";
import { Journal } from "../src/journal.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type Criterion, type TaskState } from "../src/state.ts";
import { MemoryStore } from "../src/memory.ts";
import { FixtureReasoner } from "../src/reasoner.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { validateAction, type PolicyContext } from "../src/policy.ts";
import { discoverFacts, memoryContradictions, renderFacts, type RepoFacts } from "../src/grounding/repo-facts.ts";
import { reconcileCriteria } from "../src/evidence/criteria.ts";
import { taskMetrics } from "../src/metrics.ts";
import type { Action, PlanPayload } from "../src/actions.ts";
import type { ServerSnapshot, WorkerAdapter } from "../src/worker/agent-server.ts";

const FIXTURE = new URL("../fixtures/spring-boot-version", import.meta.url).pathname;
let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-plan-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

/** A disposable equivalent of the second fixture task's repository (never the preserved task itself). */
function springRepo(extra: (dir: string) => void = () => undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-plan-repo-"));
  cpSync(FIXTURE, dir, { recursive: true });
  extra(dir);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "fixture");
  return dir;
}
const head = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
const project = (path: string): ProjectConfig => ({ id: "plan", path, kind: "fixture", verify: [{ id: "check", argv: ["/usr/bin/true"], timeoutMs: 60_000 }], egress: [], forbiddenPaths: [], testGlobs: ["src/test/**/*.java"], mavenReadOnlyTail: false, jvmAttach: false });

const TASK = { title: "Add an info endpoint", description: "Implement a GET /api/info endpoint that returns the application's name and description as a JSON response. Include appropriate automated tests." };
const R1 = { id: "R1", text: `${TASK.title}: ${TASK.description}`, source: "task" as const, at: "t", status: "active" as const };
const M = "src/main/java/com/example/fixture";
const T = "src/test/java/com/example/fixture";

/** The plan the live Reasoner proposed for the second task (ME-02), in the Phase 3 plan shape. */
const TASK2_PLAN: PlanPayload = {
  approach: "Add record InfoResponse(name, description) and a thin InfoController serving GET /api/info, injecting spring.application.name and app.description (with a sensible default for description).",
  steps: ["InfoResponse record", "InfoController", "InfoControllerTest"],
  criteria: [
    { id: "AC1", text: "GET /api/info returns 200 with name and description matching configured properties", evidenceType: "test", requirementIds: ["R1"] },
    { id: "AC4", text: "Full test suite passes", evidenceType: "command", requirementIds: ["R1"] },
  ],
  touchSet: [`${M}/InfoController.java`, `${M}/InfoResponse.java`, `${T}/InfoControllerTest.java`, "src/main/resources/application.properties", "src/main/resources/application.yml"],
  risks: [], alternatives: [], memoryCited: [], memoryNotApplied: [], facts: [], assumptions: [],
  proposedChanges: [
    { path: `${M}/InfoController.java`, action: "create", reason: "endpoint" },
    { path: `${M}/InfoResponse.java`, action: "create", reason: "DTO" },
    { path: `${T}/InfoControllerTest.java`, action: "create", reason: "test" },
    { path: "src/main/resources/application.properties", action: "modify", reason: "add app.description" },
  ],
  configReferences: [{ file: "src/main/resources/application.properties", key: "app.description", status: "existing" }],
  unresolvedDecisions: [],
};
const grounded = (over: Partial<PlanPayload> = {}): PlanPayload => ({
  ...TASK2_PLAN,
  touchSet: [`${M}/InfoController.java`, `${M}/InfoResponse.java`, `${T}/InfoControllerTest.java`, "src/main/resources/application.properties"],
  facts: ["F1"],
  configReferences: [{ file: "src/main/resources/application.properties", key: "app.description", status: "new", valueSource: { kind: "answer", ref: "q-desc" } }],
  ...over,
});

function task(over: Partial<TaskState> = {}): TaskState {
  return { ...emptyTask(), id: "t-plan", projectId: "plan", title: TASK.title, description: TASK.description, mode: "Clarifying", requirements: [R1], budgets: { ...DEFAULT_BUDGETS }, used: { ...emptyTask().used, startedAt: new Date().toISOString() }, ...over };
}
const ctx = (f: RepoFacts, over: Partial<PolicyContext> = {}): PolicyContext => ({
  ownsRepoLock: true, enabledEngines: ["fake"], bindingMemoryIds: [], shownMemoryIds: [], forbiddenPaths: [], now: Date.now(),
  repo: { identity: f.identity.baseHead, files: f.files, configKeys: f.configKeys, factIds: f.facts.map((x) => x.id) }, ...over,
});
const propose = (plan: PlanPayload): Action => ({ type: "PROPOSE_PLAN", rationale: "r", plan });

describe("ME-02 repository fact discovery", () => {
  it("reads verified facts with provenance at the baseline commit, bounded, without executing anything in the repository", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "sv-marker-")), "executed");
    const repo = springRepo((d) => { writeFileSync(join(d, "mvnw"), `#!/bin/sh\ntouch ${marker}\n`); chmodSync(join(d, "mvnw"), 0o755); });
    writeFileSync(join(repo, "src/main/resources/application.yml"), "app:\n  later: x\n"); // NOT at the baseline: must not appear
    const f = await discoverFacts(repo, head(repo), { query: `${TASK.title} ${TASK.description}`, testGlobs: ["src/test/**/*.java"] });
    const text = f.facts.map((x) => x.statement).join("\n");
    expect(text).toMatch(/spring-boot-starter-parent:3\.4\.0/);
    expect(f.configKeys["src/main/resources/application.properties"]).toEqual(["spring.application.name", "app.version"]);
    expect(text).toContain("src/main/resources/application.yml does NOT exist");
    expect(text).toMatch(/GreetingController\.java: class GreetingController @RestController; mappings GET \/api\/greeting/);
    expect(f.tests.map((t) => t.id)).toEqual(["com.example.fixture.GreetingControllerTest#greetingReturnsHello"]);
    expect(f.facts.every((x) => x.identity === head(repo) && x.source.path)).toBe(true);
    expect(f.files).not.toContain("src/main/resources/application.yml");
    expect(existsSync(marker)).toBe(false); // the repository's wrapper script was never run
    expect(renderFacts(f).length).toBeLessThanOrEqual(3600);
    expect(f.metrics.durationMs).toBeLessThan(5_000);
  });

  it("flags historical memory that contradicts the current repository", async () => {
    const repo = springRepo();
    const f = await discoverFacts(repo, head(repo), { query: "info", testGlobs: [] });
    expect(memoryContradictions("[mem-1] DEFAULT config: properties live in src/main/resources/application.yml", f)).toEqual([expect.stringContaining("application.yml, which does not exist")]);
    expect(memoryContradictions("use src/main/resources/application.properties", f)).toEqual([]);
  });
});

describe("ME-02 / clarification policy: plans are grounded in verified facts", () => {
  let f: RepoFacts;
  beforeAll(async () => { const repo = springRepo(); f = await discoverFacts(repo, head(repo), { query: TASK.description, testGlobs: ["src/test/**/*.java"] }); });
  const answered = task({ questions: [{ id: "q-desc", text: "What should description contain?", kind: "business", answer: "Supervisor fixture service" }] });

  it("the second task's plan is refused: it assumed a nonexistent application.yml", () => {
    expect(validateAction(propose(TASK2_PLAN), answered, ctx(f))).toMatchObject({ ok: false, reason: expect.stringContaining("src/main/resources/application.yml does not exist at the baseline") });
  });

  it("and it treated the nonexistent key app.description as existing", () => {
    const p = { ...TASK2_PLAN, touchSet: grounded().touchSet };
    expect(validateAction(propose(p), answered, ctx(f))).toMatchObject({ ok: false, reason: expect.stringMatching(/app\.description is not defined in src\/main\/resources\/application\.properties \(defined keys: spring\.application\.name, app\.version\)/) });
  });

  it("a new configuration key with a silent default (no answer, requirement or stated assumption) is refused", () => {
    const p = grounded({ configReferences: [{ file: "src/main/resources/application.properties", key: "app.description", status: "new" }] });
    expect(validateAction(propose(p), answered, ctx(f))).toMatchObject({ ok: false, reason: expect.stringContaining("needs a documented value source") });
  });

  it("an unresolved business decision forces a question; a technical one must be resolved or assumed", () => {
    expect(validateAction(propose(grounded({ unresolvedDecisions: [{ id: "d1", question: "What should description contain?", kind: "business" }] })), answered, ctx(f))).toMatchObject({ ok: false, reason: expect.stringContaining("ask the engineer (ASK_USER)") });
    expect(validateAction(propose(grounded({ unresolvedDecisions: [{ id: "d2", question: "record or class?", kind: "technical" }] })), answered, ctx(f))).toMatchObject({ ok: false, reason: expect.stringContaining("resolved from repository facts or conventions, or stated as plan assumptions") });
  });

  it("the engineer is asked only decisions that are theirs: technical questions are refused", () => {
    const ask = (kind: "technical" | "business"): Action => ({ type: "ASK_USER", rationale: "r", questions: [{ text: kind === "business" ? "What should description contain?" : "Which file holds the configuration?", whyNeeded: "x", kind }] });
    expect(validateAction(ask("technical"), task(), ctx(f))).toMatchObject({ ok: false, reason: expect.stringContaining("resolve them from REPOSITORY FACTS") });
    expect(validateAction(ask("business"), task(), ctx(f))).toEqual({ ok: true });
  });

  it("invented facts, creating an existing file, modifying a missing one, unknown evidence types and uncovered requirements are refused", () => {
    const cases: [PlanPayload, RegExp][] = [
      [grounded({ facts: ["F999"] }), /facts that were not discovered: F999/],
      [grounded({ proposedChanges: [...grounded().proposedChanges!, { path: `${M}/GreetingController.java`, action: "create", reason: "x" }], touchSet: [...grounded().touchSet, `${M}/GreetingController.java`] }), /already exists at the baseline/],
      [grounded({ proposedChanges: [...grounded().proposedChanges!, { path: `${M}/InfoService.java`, action: "modify", reason: "x" }], touchSet: [...grounded().touchSet, `${M}/InfoService.java`] }), /InfoService\.java does not exist in the repository/],
      [grounded({ criteria: [{ id: "AC1", text: "manually checked", evidenceType: "manual" as Criterion["evidenceType"], requirementIds: ["R1"] }] }), /unsupported evidenceType on AC1 \(manual\)/],
      [grounded({ criteria: [{ id: "AC1", text: "x", evidenceType: "test" }] }), /requirements not covered by any acceptance criterion: R1/],
    ];
    for (const [p, re] of cases) expect(validateAction(propose(p), answered, ctx(f)), String(re)).toMatchObject({ ok: false, reason: expect.stringMatching(re) });
  });

  it("a grounded plan (existing vs created paths, answered value source) is accepted for the engineer's approval", () => {
    expect(validateAction(propose(grounded()), answered, ctx(f))).toEqual({ ok: true, requiresApproval: "plan" });
  });
});

describe("acceptance-criteria lifecycle (L13 / L16)", () => {
  const A: Criterion[] = [
    { id: "AC1", text: "GET /api/info returns name and description.", evidenceType: "test", requirementIds: ["R1"], revision: 1 },
    { id: "AC2", text: "mvn test passes", evidenceType: "command", requirementIds: ["R1"], revision: 1 },
    { id: "AC3", text: "thin controller", evidenceType: "review", requirementIds: ["R1"], revision: 1 },
  ];
  it("classifies new, modified, wording-only, unchanged and removed criteria and assigns revisions", () => {
    const { criteria, changes } = reconcileCriteria(A, [
      { id: "AC1", text: "get /api/info returns NAME and description", evidenceType: "test", requirementIds: ["R1"] }, // wording only
      { id: "AC2", text: "mvn -q test passes", evidenceType: "command", requirementIds: ["R1"] }, // one word: semantic
      { id: "AC4", text: "responses set Cache-Control: no-store", evidenceType: "test", requirementIds: ["R2"] },
    ]);
    expect(changes).toEqual([
      { id: "AC1", change: "wording", fromRevision: 1, toRevision: 1 },
      { id: "AC2", change: "modified", fromRevision: 1, toRevision: 2 },
      { id: "AC4", change: "new", toRevision: 1 },
      { id: "AC3", change: "removed", fromRevision: 1 },
    ]);
    expect(criteria.map((c) => `${c.id}r${c.revision}`)).toEqual(["AC1r1", "AC2r2", "AC4r1"]);
    // Re-mapping a criterion to cover another requirement changes what it claims: a semantic modification.
    expect(reconcileCriteria(A, [{ ...A[0], requirementIds: ["R1", "R2"] }]).changes[0]).toMatchObject({ id: "AC1", change: "modified" });
  });
});

// ---------------------------------------------------------------- end to end (scripted Reasoner, stub server)

class StubAdapter implements WorkerAdapter {
  calls: string[] = [];
  async create(o: { conversationId: string }) { this.calls.push(`create ${o.conversationId}`); return { created: true }; }
  async queue(cid: string) { this.calls.push(`queue ${cid}`); }
  async run(cid: string) { this.calls.push(`run ${cid}`); return "started" as const; }
  async interrupt(cid: string) { this.calls.push(`interrupt ${cid}`); }
  async snapshot(): Promise<ServerSnapshot> { return { reachable: true, exists: true, executionStatus: "idle" }; }
  async title() { /* no-op */ }
  async userMessages() { return []; }
}
function makeSv(repo: string, script: (pack: string, n: number) => Action, memory = new MemoryStore(join(home, "memory"))) {
  const reasoner = new FixtureReasoner((c, n) => script(c.pack, n));
  const sv = new Supervisor({
    cfg: { ...defaultConfig(), projects: [project(repo)], budgets: { ...DEFAULT_BUDGETS } }, reasoner, sandbox: new SeatbeltSandbox(), adapter: new StubAdapter(), memory,
    engines: { fake: { name: "fake", acpServer: "custom", inner: ["/usr/bin/true"], egress: [] } }, defaultEngine: "fake", pollMs: 20, requireReview: false,
  } as SupervisorDeps);
  return { sv, reasoner };
}
const state = (id: string) => Journal.peek(paths.task(id), reduce, emptyTask);

describe("the second task's planning failure, replayed on a disposable equivalent fixture", () => {
  it("the ungrounded plan is refused, the business decision is asked, and the grounded plan reaches approval without an investigator", async () => {
    const repo = springRepo();
    const memory = new MemoryStore(join(home, "memory-e2e"));
    memory.create({ scope: "project:plan", kind: "convention", generality: "default", title: "Where configuration lives", statement: "Spring configuration for info endpoints lives in src/main/resources/application.yml", context: "earlier task", rationale: "", alternatives: [], appliesWhen: "info endpoint configuration", notWhen: "", authority: "user-confirmed", provenance: [], tags: [] });
    let qid = "";
    const packs: string[] = [];
    const { sv } = makeSv(repo, (pack, n) => {
      packs.push(pack);
      if (n === 1) return propose(TASK2_PLAN);                                                     // the live plan: refused
      if (n === 2) return propose(grounded({ configReferences: [{ file: "src/main/resources/application.properties", key: "app.description", status: "new" }], unresolvedDecisions: [{ id: "d1", question: "What should description contain?", kind: "business" }] }));
      if (n === 3) return { type: "ASK_USER", rationale: "description content is a business decision", questions: [{ text: "What should the description contain?", whyNeeded: "user-visible content", kind: "business" }] };
      qid = /Q\[(q-[a-z0-9]+)\]/.exec(pack)?.[1] ?? qid;
      const contradicted = /- \[(mem-[a-z0-9-]+)\] DEFAULT/.exec(pack)?.[1];
      return propose(grounded({
        // Phase 4: the business answer is requirement R2; the criteria must cover it too.
        criteria: TASK2_PLAN.criteria.map((c) => (c.id === "AC1" ? { ...c, requirementIds: ["R1", "R2"] } : c)),
        configReferences: [{ file: "src/main/resources/application.properties", key: "app.description", status: "new", valueSource: { kind: "answer", ref: qid } }],
        memoryNotApplied: contradicted ? [{ id: contradicted, reason: "contradicted by repository facts: application.yml does not exist; configuration is in application.properties" }] : [],
      }));
    }, memory);
    const id = await sv.createTask({ projectId: "plan", ...TASK });
    expect(state(id).facts?.factCount).toBeGreaterThan(5);
    await sv.run(id);
    let s = state(id);
    expect(s.observations.some((o) => /REJECTED by policy: .*application\.yml does not exist/.test(o.summary))).toBe(true);
    expect(s.observations.some((o) => /REJECTED by policy: .*ask the engineer/.test(o.summary))).toBe(true);
    expect(s).toMatchObject({ mode: "Waiting", wait: "questions" });
    expect(packs[0]).toContain("## REPOSITORY FACTS");
    expect(packs[0]).toContain("application.yml does NOT exist");
    expect(packs[0]).toContain("## MEMORY WARNINGS");
    await sv.answer(id, s.questions[0].id, "Supervisor fixture service");
    await sv.run(id);
    s = state(id);
    expect(s.mode).toBe("AwaitingApproval");
    expect(s.plan?.proposedChanges?.find((c) => c.path.endsWith("application.properties"))?.action).toBe("modify");
    expect(s.plan?.criteria.map((c) => c.revision)).toEqual([1, 1]);
    const m = taskMetrics(id);
    expect(m).toMatchObject({ investigations: 0, plansProposed: 1, plansWithoutInvestigation: 1 });
    expect(m.discovery?.durationMs).toBeLessThan(5_000);
  }, 60_000);
});

describe("L13: an approved change request becomes a requirement the criteria must represent", () => {
  it("work stops until a plan revision covers it; the revision needs approval; a wording-only revision does not", async () => {
    const repo = springRepo();
    const plan = grounded({ configReferences: [] });
    const { sv } = makeSv(repo, () => ({ type: "ESCALATE", rationale: "x", escalation: { reason: "checkpoint", options: [] } }));
    const id = await sv.createTask({ projectId: "plan", ...TASK });
    const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    j.append("plan.proposed", { plan: { version: 1, ...plan, criteria: reconcileCriteria(undefined, plan.criteria).criteria, status: "draft" } });
    j.append("plan.approved", { version: 1 });
    j.append("mode.changed", { mode: "Executing", reason: "approved" });
    j.snapshot();
    await sv.requestChanges(id, "Responses must set Cache-Control: no-store", false);
    const s = state(id);
    expect(s.requirements.map((r) => `${r.id}:${r.source}`)).toEqual(["R1:task", "R2:change-request"]);
    const f = await discoverFacts(s.workspace!.path, s.workspace!.baseHead, { query: "", testGlobs: [] });
    const c = ctx(f, { repo: { identity: f.identity.baseHead, files: f.files, configKeys: f.configKeys, factIds: f.facts.map((x) => x.id) } });
    const sx = { ...s, mode: "Executing" as const };
    expect(validateAction({ type: "DELEGATE", rationale: "r", engine: "fake", instruction: "add the header" }, sx, c)).toMatchObject({ ok: false, reason: expect.stringContaining("R2") });
    const covering = grounded({ configReferences: [], criteria: [...plan.criteria, { id: "AC5", text: "GET /api/info sets Cache-Control: no-store", evidenceType: "test", requirementIds: ["R2"] }] });
    expect(validateAction({ type: "REVISE_PLAN", rationale: "cover R2", plan: covering }, sx, c)).toEqual({ ok: true, requiresApproval: "plan-revision" });
    const sameMeaning = grounded({ configReferences: [], criteria: [{ ...plan.criteria[0], text: plan.criteria[0].text.toUpperCase() + "." }, plan.criteria[1], { id: "AC5", text: "x", evidenceType: "test", requirementIds: ["R2"] }] });
    expect(validateAction({ type: "REVISE_PLAN", rationale: "r", plan: sameMeaning }, sx, c)).toEqual({ ok: true, requiresApproval: "plan-revision" }); // AC5 is new
    const covered = { ...sx, requirements: s.requirements, plan: { ...s.plan!, criteria: reconcileCriteria(s.plan!.criteria, covering.criteria).criteria } };
    const wordingOnly = { ...covering, criteria: covering.criteria.map((x) => (x.id === "AC1" ? { ...x, text: x.text.toUpperCase() } : x)) };
    expect(validateAction({ type: "REVISE_PLAN", rationale: "typo", plan: wordingOnly }, covered, c)).toEqual({ ok: true, requiresApproval: undefined });
  }, 60_000);
});
