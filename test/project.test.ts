// Stage 4a: project orchestration O1–O3, deterministic. Real git repositories (disposable), real project journals,
// a FAKE task engine standing in for the Supervisor's task lifecycle (the end-to-end run with the real Supervisor,
// Agent Server, jail and Maven is test/it/project.it.test.ts). No model, no worker, no quota.
import { describe, expect, it, beforeEach, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BUDGETS, paths } from "../src/config.ts";
import { Journal } from "../src/journal.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type Mode, type TaskState } from "../src/state.ts";
import { exec } from "../src/util/misc.ts";
import { SpecInvalid, validateSpec, withinBoundary, type ProjectSpec } from "../src/project/spec.ts";
import { ProjectOrchestrator, SimulatedProjectCrash, nodeTaskId, type TaskEngine } from "../src/project/orchestrator.ts";
import { IntegrationRefused, initGreenfield, INTEGRATION_IDENTITY } from "../src/project/integration.ts";
import type { VerifyRunner } from "../src/verify.ts";
import { MemoryStore } from "../src/memory.ts";
import { usageSummary } from "../src/learning/learn.ts";
import { resultsLedger } from "../src/ledger.ts";

const BRANCH = "supervisor/integration/notes";
const spec = (o: Partial<ProjectSpec> = {}): ProjectSpec => ({
  version: 1, id: "notes", title: "Notes service", description: "A tiny notes service", language: "java",
  requirements: [{ id: "PR1", text: "notes domain" }, { id: "PR2", text: "create and read notes" }, { id: "PR3", text: "list notes" }, { id: "PR4", text: "reject blank titles" }],
  constraints: [{ id: "AC-1", text: "Layered: controller → service → repository" }],
  nodes: [
    { id: "N1", title: "Domain", description: "Note and repository", requirements: ["PR1"], dependsOn: [], paths: ["src/main/java/notes/domain/**", "src/test/java/notes/domain/**"] },
    { id: "N2", title: "Create and read", description: "POST and GET by id", requirements: ["PR2"], dependsOn: ["N1"], paths: ["src/main/java/notes/web/**", "src/test/java/notes/web/**"] },
    { id: "N3", title: "List", description: "GET all", requirements: ["PR3"], dependsOn: ["N2"], paths: ["src/main/java/notes/web/**", "src/test/java/notes/web/**"] },
    { id: "N4", title: "Validation", description: "blank titles are rejected", requirements: ["PR4"], dependsOn: ["N2"], paths: ["src/main/java/notes/web/**", "src/main/java/notes/domain/**"] },
  ],
  // The "acceptance suite": the integrated tree must never contain the marker of a planted regression.
  acceptance: { suites: [{ id: "S1", requirements: ["PR1"], files: { "acceptance/check.sh": "! grep -rq PLANTED-REGRESSION src\n" } }], verify: [{ id: "acceptance", argv: ["/bin/sh", "acceptance/check.sh"], timeoutMs: 30_000 }] },
  repository: { projectId: "notes-repo", integrationBranch: BRANCH },
  skeleton: { "README.md": "# notes\n", "src/main/java/notes/App.java": "class App {}\n" },
  ...o,
});
const hostRunner: VerifyRunner = { run: async (argv, cwd, timeoutMs) => { const r = await exec(argv, { cwd, timeoutMs }); return { code: r.code, timedOut: r.timedOut, durationMs: r.durationMs, output: r.stdout + r.stderr }; } };
const g = (repo: string, ...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();

/**
 * Fake engine: a task "runs" to AwaitingApproval, then (after the test approves) to Done with an INSPECTED delivery:
 * its change set is applied to the checkout and recorded as an exact patch, like Supervisor.accept does.
 */
class FakeEngine implements TaskEngine {
  created: string[] = [];
  approved = new Set<string>();
  changes: Record<string, Record<string, string>> = {};
  private repo: string;
  constructor(repo: string) { this.repo = repo; }
  /** The engineer approves the plan: like Supervisor.approve, the task leaves AwaitingApproval. */
  approve(id: string): void {
    this.approved.add(id);
    const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    j.append("mode.changed", { mode: "Executing", reason: "plan approved" });
    j.snapshot();
  }
  async createTask(o: { projectId: string; title: string; description: string; constraints: string[]; id: string; retryOf?: string }): Promise<string> {
    this.created.push(o.id);
    const j = new Journal<TaskState>(paths.task(o.id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    j.append("task.created", { id: o.id, projectId: o.projectId, title: o.title, description: o.description, constraints: o.constraints, budgets: DEFAULT_BUDGETS, ...(o.retryOf ? { retryOf: o.retryOf } : {}) });
    j.append("workspace.created", { root: "/nonexistent", path: "/nonexistent", originPath: this.repo, baseHead: g(this.repo, "rev-parse", "HEAD"), originStateId: "x" } as never);
    j.append("mode.changed", { mode: "AwaitingApproval", reason: "plan proposed" });
    j.snapshot();
    return o.id;
  }
  async run(id: string): Promise<{ mode: Mode }> {
    const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    if (!this.approved.has(id)) return { mode: j.state.mode };
    const node = /\[notes\/(N\d)\]/.exec(j.state.title)![1];
    const files = this.changes[`${node}:${j.state.retryOf ? 2 : 1}`] ?? this.changes[node];
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(this.repo, p, ".."), { recursive: true }); writeFileSync(join(this.repo, p), c); }
    const idx = join(mkdtempSync(join(tmpdir(), "sv-idx-")), "i");
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    execFileSync("git", ["read-tree", "HEAD"], { cwd: this.repo, env });
    execFileSync("git", ["add", "-A", "--", ...Object.keys(files)], { cwd: this.repo, env });
    const patch = execFileSync("git", ["diff", "--cached", "--binary", "HEAD"], { cwd: this.repo, env });
    const patchFile = join(paths.task(id), "evidence", "delivery", "artifact.patch");
    mkdirSync(join(patchFile, ".."), { recursive: true });
    writeFileSync(patchFile, patch);
    const artifactSha = createHash("sha256").update(patch).digest("hex");
    j.append("delivery.state", { state: "applied", artifactSha, patchFile, expectedStateId: "e", originBefore: "o" });
    j.append("task.accepted", {});
    j.append("mode.changed", { mode: "Done", reason: "accepted" });
    j.snapshot();
    return { mode: "Done" };
  }
}

const NODE_FILES: Record<string, Record<string, string>> = {
  N1: { "src/main/java/notes/domain/Note.java": "record Note(String title) {}\n", "src/test/java/notes/domain/NoteTest.java": "class NoteTest {}\n" },
  N2: { "src/main/java/notes/web/NotesController.java": "class NotesController { /* create, get */ }\n" },
  "N3:1": { "src/main/java/notes/web/NotesController.java": "class NotesController { /* create, get, list */ } // PLANTED-REGRESSION: get lost its 404\n" },
  "N3:2": { "src/main/java/notes/web/NotesController.java": "class NotesController { /* create, get, list */ }\n" },
  N4: { "src/main/java/notes/web/NotesController.java": "class NotesController { /* create, get, list, validate */ }\n", "src/main/java/notes/domain/Title.java": "record Title(String v) {}\n" },
};

let repo: string;
let engine: FakeEngine;
const prevHome = process.env.SUPERVISOR_HOME;
beforeEach(async () => {
  process.env.SUPERVISOR_HOME = mkdtempSync(join(tmpdir(), "sv-proj-"));
  repo = join(mkdtempSync(join(tmpdir(), "sv-proj-repo-")), "notes");
  await initGreenfield(repo, { projectId: "notes", branch: BRANCH, skeleton: spec().skeleton! });
  engine = new FakeEngine(repo);
  engine.changes = { ...NODE_FILES };
});
afterAll(() => { if (prevHome === undefined) delete process.env.SUPERVISOR_HOME; else process.env.SUPERVISOR_HOME = prevHome; });

/** Plays the engineer for one node: approve the plan, then (Done is reached by the fake engine's accept). */
async function drive(o: ProjectOrchestrator, untilNodes: number) {
  const steps: string[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await o.step("notes");
    steps.push(`${r.status}${"nodeId" in r ? `:${r.nodeId}` : ""}`);
    if (r.status === "waiting") { engine.approve(r.taskId); continue; }
    return { r, steps };
  }
  throw new Error(`did not settle: ${steps.join(" ")} (${untilNodes})`);
}

describe("O1: project spec", () => {
  it("validates coverage, dependencies, cycles, boundaries and the integration branch, and orders nodes deterministically", () => {
    expect(validateSpec(spec()).order).toEqual(["N1", "N2", "N3", "N4"]);
    const bad = (o: Partial<ProjectSpec>) => () => validateSpec(spec(o));
    expect(bad({ requirements: [...spec().requirements, { id: "PR9", text: "uncovered" }] })).toThrow(/PR9 is not covered/);
    expect(bad({ nodes: spec().nodes.map((n) => (n.id === "N1" ? { ...n, dependsOn: ["N4"] } : n)) })).toThrow(/dependency cycle/);
    expect(bad({ nodes: spec().nodes.map((n) => (n.id === "N2" ? { ...n, dependsOn: ["N9"] } : n)) })).toThrow(/unknown node N9/);
    expect(bad({ nodes: spec().nodes.map((n) => (n.id === "N2" ? { ...n, paths: ["../outside/**"] } : n)) })).toThrow(/not a safe relative path/);
    expect(bad({ repository: { projectId: "x", integrationBranch: "main" } })).toThrow(SpecInvalid);
    expect(withinBoundary("src/main/java/notes/web/A.java", ["src/main/java/notes/web/**"])).toBe(true);
    expect(withinBoundary("pom.xml", ["src/main/java/notes/web/**"])).toBe(false);
  });
});

describe("O2/O3: dependency-aware sequential execution with integration", () => {
  it("runs a greenfield project node by node; each node starts from the integrated head; only the integration branch moves", async () => {
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    await o.create(spec(), repo);
    engine.changes["N3:1"] = NODE_FILES["N3:2"]; // correct first time in this scenario
    const { r, steps } = await drive(o, 4);
    expect(r).toMatchObject({ status: "completed", acceptance: true });
    // Sequential: each node waited for the engineer before the next one started.
    expect(steps.filter((s) => s.startsWith("waiting")).map((s) => s.split(":")[1])).toEqual(["N1", "N2", "N3", "N4"]);
    expect(engine.created).toEqual(["N1", "N2", "N3", "N4"].map((n) => nodeTaskId("notes", n, 1)));
    // One commit per node, by the integration identity, on the integration branch only; main is untouched.
    const log = g(repo, "log", "--format=%an <%ae>|%s", BRANCH).split("\n");
    expect(log.map((l) => l.split("|")[1].slice(0, 12))).toEqual(["[notes/N4] V", "[notes/N3] L", "[notes/N2] C", "[notes/N1] D", "Greenfield s"]);
    expect(new Set(log.map((l) => l.split("|")[0]))).toEqual(new Set([`${INTEGRATION_IDENTITY.name} <${INTEGRATION_IDENTITY.email}>`]));
    expect(g(repo, "branch", "--format=%(refname:short)")).toBe(BRANCH); // the only branch: there is no main to commit to
    expect(g(repo, "status", "--porcelain")).toBe("");
    // Each commit holds exactly its node's files.
    expect(g(repo, "show", "--name-only", "--format=", `${BRANCH}~3`).split("\n")).toEqual(Object.keys(NODE_FILES.N1).sort());
    expect(g(repo, "rev-list", "--count", BRANCH)).toBe("5");
    // Baseline consistency: node N2's task started from N1's integration commit.
    const st = o.status("notes");
    const n2task = Journal.peek(paths.task(st.nodes[1].taskId!), reduce, emptyTask);
    expect(n2task.workspace!.baseHead).toBe(st.nodes[0].commit);
    // Cross-task project knowledge: the next node is told what is already integrated.
    expect(n2task.description).toContain("Already integrated in this project");
    expect(n2task.constraints.join("\n")).toContain("AC-1 (architecture)");
  });

  it("refuses a node whose artifact fails project acceptance, restores the checkout, blocks dependents, and integrates the engineer's retry", async () => {
    const memory = new MemoryStore(paths.memory());
    const origRun = engine.run.bind(engine);
    // Like Supervisor finalization, every delivered task leaves a verified episode.
    engine.run = async (id) => { const x = await origRun(id); if (x.mode === "Done") memory.create({ key: `episode:${id}`, scope: "project:notes-repo", kind: "episode", generality: "case", title: `Delivered: ${id}`, statement: `delivered ${id}`, context: "", rationale: "", alternatives: [], appliesWhen: "", notWhen: "", authority: "verified", provenance: [{ taskId: id, kind: "acceptance", at: "2026-01-01T00:00:00Z" }], tags: ["episode"] }); return x; };
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner, memory });
    // Here N4 depends on N3, so N3's failure must block it.
    await o.create(spec({ nodes: spec().nodes.map((n) => (n.id === "N4" ? { ...n, dependsOn: ["N3"] } : n)) }), repo);
    let res = await drive(o, 3);
    expect(res.r).toMatchObject({ status: "blocked", nodeId: "N3" });
    expect(res.r.status === "blocked" && res.r.reason).toContain("project acceptance failed");
    expect(g(repo, "status", "--porcelain")).toBe(""); // restored exactly to the project head
    expect(o.status("notes").nodes.map((n) => n.status)).toEqual(["integrated", "integrated", "failed", "blocked"]);
    const failedTask = o.status("notes").nodes[2].taskId!;
    // The reverted attempt's episode no longer describes the project: invalidated with the evidence; the others stay.
    expect(memory.list().find((r) => r.key === `episode:${failedTask}`)).toMatchObject({ status: "invalidated" });
    expect(memory.list({ status: ["active"] }).map((r) => r.key).sort()).toEqual([`episode:${o.status("notes").nodes[0].taskId}`, `episode:${o.status("notes").nodes[1].taskId}`].sort());
    expect(() => o.retry("notes", "N2", "x")).toThrow(IntegrationRefused); // only failed nodes
    expect(o.retry("notes", "N3", "the regression is fixed in the prepared patch")).toBe(2);
    res = await drive(o, 4);
    expect(res.r).toMatchObject({ status: "completed", acceptance: true });
    const n3 = o.status("notes").nodes[2];
    expect(n3).toMatchObject({ attempt: 2, status: "integrated" });
    expect(Journal.peek(paths.task(n3.taskId!), reduce, emptyTask).retryOf).toBe(failedTask);
    expect(readFileSync(join(repo, "src/main/java/notes/web/NotesController.java"), "utf8")).not.toContain("PLANTED");
  });

  it("keeps executing nodes that do not depend on a failed node", async () => {
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    await o.create(spec(), repo); // N4 depends on N2 only
    const { r, steps } = await drive(o, 4);
    expect(r).toMatchObject({ status: "blocked", nodeId: "N3" });
    expect(steps.filter((x) => x.startsWith("waiting")).map((x) => x.split(":")[1])).toEqual(["N1", "N2", "N3", "N4"]);
    expect(o.status("notes").nodes.map((n) => n.status)).toEqual(["integrated", "integrated", "failed", "integrated"]);
  });

  it("refuses changes outside a node's boundary and never integrates unrelated checkout changes", async () => {
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    await o.create(spec(), repo);
    engine.changes.N1 = { ...NODE_FILES.N1, "pom.xml": "<project/>\n" };
    const r = await drive(o, 1);
    expect(r.r).toMatchObject({ status: "blocked", nodeId: "N1" });
    expect(r.r.status === "blocked" && r.r.reason).toContain("outside node N1's boundary");
    expect(g(repo, "rev-list", "--count", BRANCH)).toBe("1");
    // Unrelated change in the checkout (someone edited a file): uncertain, nothing committed or reverted.
    rmSync(process.env.SUPERVISOR_HOME!, { recursive: true, force: true });
    process.env.SUPERVISOR_HOME = mkdtempSync(join(tmpdir(), "sv-proj-"));
    g(repo, "checkout", "--", "."); rmSync(join(repo, "pom.xml"), { force: true }); rmSync(join(repo, "src/main/java/notes/domain"), { recursive: true, force: true }); rmSync(join(repo, "src/test"), { recursive: true, force: true });
    engine.changes.N1 = NODE_FILES.N1;
    const o2 = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    await o2.create(spec(), repo);
    const first = await o2.step("notes");
    engine.approve((first as { taskId: string }).taskId);
    const origRun = engine.run.bind(engine);
    engine.run = async (id) => { const x = await origRun(id); writeFileSync(join(repo, "README.md"), "# edited by someone else\n"); return x; };
    const r2 = await o2.step("notes");
    expect(r2).toMatchObject({ status: "blocked", nodeId: "N1", reason: expect.stringContaining("other than the accepted artifact") });
    expect(readFileSync(join(repo, "README.md"), "utf8")).toContain("someone else"); // untouched
    expect(g(repo, "rev-list", "--count", BRANCH)).toBe("1");
  });

  it("refuses integration in anything but a disposable repository on its dedicated branch", async () => {
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    g(repo, "checkout", "-q", "-b", "main");
    await expect(o.create(spec(), repo)).rejects.toThrow(/not the dedicated integration branch/);
    g(repo, "checkout", "-q", BRANCH);
    g(repo, "remote", "add", "origin", "https://example.invalid/notes.git");
    await expect(o.create(spec(), repo)).rejects.toThrow(/has a remote/);
    g(repo, "remote", "remove", "origin");
    const plain = mkdtempSync(join(tmpdir(), "sv-plain-"));
    g(plain, "init", "-q", "-b", BRANCH);
    await expect(o.create(spec(), plain)).rejects.toThrow(/not a disposable Supervisor project repository/);
    await expect(initGreenfield(repo, { projectId: "notes", branch: BRANCH, skeleton: {} })).rejects.toThrow(/not empty/);
  });
});

describe("Stage 3 closure: an artifact the project refused is never evidence of success", () => {
  const episodes = (memory: MemoryStore) => {
    const origRun = engine.run.bind(engine);
    engine.run = async (id) => { const x = await origRun(id); if (x.mode === "Done") memory.create({ key: `episode:${id}`, scope: "project:notes-repo", kind: "episode", generality: "case", title: `Delivered: ${id}`, statement: `delivered ${id}`, context: "", rationale: "", alternatives: [], appliesWhen: "", notWhen: "", authority: "verified", provenance: [{ taskId: id, kind: "acceptance", at: "2026-01-01T00:00:00Z" }], tags: ["episode"] }); return x; };
  };

  it("reconciles after an interruption: episode invalidated, task recorded as rejected at integration, ledger shows it", async () => {
    const memory = new MemoryStore(paths.memory());
    episodes(memory);
    const rec = memory.create({ scope: "project:notes-repo", kind: "convention", generality: "default", title: "Controller style", statement: "Controllers return ResponseEntity", context: "", rationale: "", alternatives: [], appliesWhen: "", notWhen: "", authority: "user-stated", provenance: [{ kind: "test", at: "2026-01-01T00:00:00Z" }], tags: [] });
    // The first orchestrator has no memory: it stands for a process that died right after recording the refusal.
    const o1 = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    await o1.create(spec(), repo);
    await drive(o1, 3); // N3 attempt 1 refused by project acceptance
    const n3 = o1.status("notes").nodes[2].taskId!;
    expect(memory.list().find((r) => r.key === `episode:${n3}`)).toMatchObject({ status: "active" }); // not yet reconciled
    // The N3 task cited the convention and was accepted on its own: its usage would count as a success.
    memory.observe({ key: `usage:${rec.id}:${n3}`, recordId: rec.id, kind: "usage", taskId: n3, detail: { retrieved: true, applied: true, outcome: "accepted", escapedDefect: false, citedByRejectedPlan: false } });
    const o2 = new ProjectOrchestrator({ engine, acceptance: hostRunner, memory });
    await o2.step("notes");
    expect(memory.list().find((r) => r.key === `episode:${n3}`)).toMatchObject({ status: "invalidated" });
    expect(usageSummary(memory, rec.id)).toMatchObject({ appliedThenAccepted: 0, appliedThenRejectedAtIntegration: 1 });
    const l = resultsLedger();
    expect(l.tasks.find((t) => t.taskId === n3)).toMatchObject({ outcome: "done", projectIntegration: { projectId: "notes", nodeId: "N3", state: "reverted" } });
    expect(l.totals.doneButNotIntegrated).toBe(1);
    await o2.step("notes"); // idempotent
    expect(memory.observations().filter((x) => x.kind === "task-outcome")).toHaveLength(1);
  });

  it("invalidates the episode of an artifact refused for its boundary, not only for failed acceptance", async () => {
    const memory = new MemoryStore(paths.memory());
    episodes(memory);
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner, memory });
    await o.create(spec(), repo);
    engine.changes.N1 = { ...NODE_FILES.N1, "pom.xml": "<project/>\n" };
    await drive(o, 1);
    const t = o.status("notes").nodes[0].taskId!;
    expect(memory.list().find((r) => r.key === `episode:${t}`)).toMatchObject({ status: "invalidated" });
    expect(resultsLedger().totals.doneButNotIntegrated).toBe(1);
  });
});

describe("O2/O3: restart recovery without duplicate execution", () => {
  it("a crash after a node's task was requested creates exactly one task for that attempt", async () => {
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner, faults: { crashAfter: "task-requested" } });
    await o.create(spec(), repo);
    await expect(o.step("notes")).rejects.toThrow(SimulatedProjectCrash);
    expect(engine.created).toEqual([]);
    const o2 = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    const r = await o2.step("notes");
    expect(r).toMatchObject({ status: "waiting", nodeId: "N1", taskId: nodeTaskId("notes", "N1", 1) });
    await o2.step("notes");
    expect(engine.created).toEqual([nodeTaskId("notes", "N1", 1)]);
  });

  it.each(["integration-started", "branch-advanced"] as const)("a crash at %s integrates the node exactly once", async (at) => {
    engine.changes["N3:1"] = NODE_FILES["N3:2"];
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner, faults: { crashAfter: at } });
    await o.create(spec(), repo);
    const first = await o.step("notes");
    engine.approve((first as { taskId: string }).taskId);
    await expect(o.step("notes")).rejects.toThrow(SimulatedProjectCrash);
    const commitsAfterCrash = Number(g(repo, "rev-list", "--count", BRANCH));
    expect(commitsAfterCrash).toBe(at === "branch-advanced" ? 2 : 1); // skeleton (+ N1 if the branch already advanced)
    const o2 = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    const { r } = await drive(o2, 4);
    expect(r).toMatchObject({ status: "completed" });
    expect(g(repo, "log", "--format=%s", BRANCH).split("\n").filter((s) => s.startsWith("[notes/N1]"))).toHaveLength(1);
    expect(g(repo, "status", "--porcelain")).toBe("");
    expect(engine.created).toHaveLength(4);
  });

  it("stops, touching nothing, when the integration branch was moved outside the Supervisor", async () => {
    const o = new ProjectOrchestrator({ engine, acceptance: hostRunner });
    await o.create(spec(), repo);
    const first = await o.step("notes");
    engine.approve((first as { taskId: string }).taskId);
    const origRun = engine.run.bind(engine);
    engine.run = async (id) => {
      const x = await origRun(id);
      execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "-q", "--allow-empty", "-m", "manual"], { cwd: repo });
      return x;
    };
    const r = await o.step("notes");
    expect(r).toMatchObject({ status: "blocked", reason: expect.stringContaining("moved outside the Supervisor") });
    expect(g(repo, "log", "-1", "--format=%s")).toBe("manual");
  });
});
