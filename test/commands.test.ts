// Shared command layer (Phase 1): exact decision binding, replay protection, concurrency and unchanged policy.
// Deterministic: disposable SUPERVISOR_HOME and fixture repositories, a stub Agent Server, a fixture Reasoner.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS, defaultConfig, paths, saveConfig, type ProjectConfig, type SupervisorConfig } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { MemoryStore } from "../src/memory.ts";
import { FixtureReasoner } from "../src/reasoner.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { acquireRepoLock } from "../src/ownership.ts";
import { acquireFileLock } from "../src/util/lock.ts";
import { buildCandidate, materializeCandidate, saveArtifact } from "../src/workspace/workspace.ts";
import { verify, type VerifyRunner } from "../src/verify.ts";
import { SupervisorCommands } from "../src/commands/commands.ts";
import { decisionIdFor, StaleDecision, type ArtifactBinding, type PlanBinding, type QuestionBinding } from "../src/commands/bindings.ts";
import { TransitionRefused } from "../src/lifecycle.ts";
import type { ServerSnapshot, WorkerAdapter } from "../src/worker/agent-server.ts";
import type { Action } from "../src/actions.ts";

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-cmd-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-cmd-repo-"));
  writeFileSync(join(dir, "README.md"), "hello\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  return dir;
}
const project = (path: string): ProjectConfig => ({ id: "cmd", path, kind: "fixture", verify: [{ id: "check", argv: ["/usr/bin/true"], timeoutMs: 60_000 }], egress: [], forbiddenPaths: [], testGlobs: [], mavenReadOnlyTail: false, jvmAttach: false });

/** Agent Server stand-in that records any contact (the decisions below never need a worker). */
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

const checkpoint: Action = { type: "ESCALATE", rationale: "stop", escalation: { reason: "test checkpoint", options: [] } };
const PLAN = (version: number, approach = "edit") => ({ version, approach, steps: ["s"], criteria: [{ id: "AC1", text: "check passes", evidenceType: "command" as const, requirementIds: ["R1"], revision: 1 }], touchSet: ["*.md", "*.txt"], risks: [], alternatives: [], memoryCited: [], status: "draft" as const });

function setup(o: { budgets?: Partial<typeof DEFAULT_BUDGETS>; reasonerCalls?: { n: number } } = {}) {
  const repo = gitRepo();
  const adapter = new StubAdapter();
  const cfg: SupervisorConfig = { ...defaultConfig(), projects: [project(repo)], budgets: { ...DEFAULT_BUDGETS, ...o.budgets } };
  const sv = new Supervisor({
    cfg, reasoner: new FixtureReasoner(() => { if (o.reasonerCalls) o.reasonerCalls.n++; return checkpoint; }),
    sandbox: new SeatbeltSandbox(), adapter, memory: new MemoryStore(join(home, "memory")),
    engines: { fake: { name: "fake", acpServer: "custom", inner: ["/usr/bin/true"], egress: [] } }, defaultEngine: "fake",
    pollMs: 20, unreachableTimeoutMs: 30_000, requireReview: false, interruptGraceMs: 300, submitSettleMs: 300,
  } as SupervisorDeps);
  const commands = new SupervisorCommands(sv, cfg, async (id) => { await sv.run(id); return "started" as const; });
  return { repo, adapter, cfg, sv, commands };
}

function craft(id: string, events: [string, object][]): void {
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load();
  for (const [t, d] of events) j.append(t, d);
  j.snapshot();
}
const state = (id: string) => Journal.peek(paths.task(id), reduce, emptyTask);
const journal = (id: string) => readFileSync(join(paths.task(id), "journal.jsonl"), "utf8");
const awaitingPlan = (v: number, approach?: string): [string, object][] => [["plan.proposed", { plan: PLAN(v, approach) }], ["approval.requested", { kind: v > 1 ? "plan-revision" : "plan", ref: `plan-v${v}` }], ["mode.changed", { mode: "AwaitingApproval", reason: "x" }]];

async function taskAwaitingPlan(c: ReturnType<typeof setup>): Promise<{ id: string; binding: PlanBinding }> {
  const id = await c.sv.createTask({ projectId: "cmd", title: "T", description: "d" });
  craft(id, awaitingPlan(1));
  const d = c.commands.pending(id).find((x) => x.kind === "plan-approval")!;
  return { id, binding: d.binding as PlanBinding };
}

const stubRunner: VerifyRunner = { run: async () => ({ code: 0, timedOut: false, durationMs: 1, output: "" }) };
async function readyTask(c: ReturnType<typeof setup>): Promise<{ id: string; binding: ArtifactBinding }> {
  const id = await c.sv.createTask({ projectId: "cmd", title: "T", description: "d" });
  acquireRepoLock(c.repo, id);
  craft(id, [["plan.proposed", { plan: PLAN(1) }], ["plan.approved", { version: 1 }], ["mode.changed", { mode: "Executing", reason: "plan approved" }]]);
  const ws = state(id).workspace!;
  writeFileSync(join(ws.path, "added.txt"), "content\n");
  const cand = await buildCandidate(ws);
  const art = saveArtifact(join(paths.task(id), "evidence", "delivery"), cand);
  const ev = await verify({
    repo: await materializeCandidate(ws, cand), refsRepo: ws.path, project: project(c.repo), task: state(id), evidenceDir: join(paths.task(id), "evidence"),
    snapshotRoot: join(paths.task(id), "snap"), runner: stubRunner,
    bind: { candidate: { candidateId: cand.candidateId, artifactSha: cand.artifactSha, baseHead: cand.baseHead, ...art }, surfaces: { violations: cand.violations, sensitive: cand.sensitive } },
  });
  craft(id, [["verification.recorded", ev], ["mode.changed", { mode: "ReadyForReview", reason: "test" }]]);
  const d = c.commands.pending(id).find((x) => x.kind === "artifact-acceptance")!;
  return { id, binding: d.binding as ArtifactBinding };
}

// ------------------------------------------------------------------------------------------ plan decisions

describe("plan approval is bound to the exact presented plan", () => {
  it("presents the plan with its binding; approving it applies exactly once and records the decision id", async () => {
    const c = setup();
    const { id, binding } = await taskAwaitingPlan(c);
    expect(binding).toMatchObject({ taskId: id, planVersion: 1 });
    expect(binding.planDigest).toMatch(/^[0-9a-f]{64}$/);

    expect(await c.commands.approvePlan({ requestId: "req-approve-1", ...binding })).toBe("applied");
    expect(state(id)).toMatchObject({ mode: "Executing", plan: { version: 1, status: "approved" } });
    expect(state(id).decisions.some((d) => d.id === decisionIdFor("req-approve-1"))).toBe(true);
    expect(c.adapter.calls).toEqual([]);

    const after = journal(id);
    expect(await c.commands.approvePlan({ requestId: "req-approve-1", ...binding })).toBe("already-applied"); // replay
    expect(await c.commands.approvePlan({ requestId: "req-approve-2", ...binding })).toBe("already-applied"); // same decision from another surface
    expect(journal(id)).toBe(after);
  });

  it("a stale approval never approves a newer plan: v1's binding is refused once v2 exists, and v2 stays undecided", async () => {
    const c = setup();
    const { id, binding: v1 } = await taskAwaitingPlan(c);
    await c.commands.rejectPlan({ requestId: "req-reject-1", ...v1, reason: "use a service class" });
    craft(id, awaitingPlan(2, "edit via a service class"));
    const before = journal(id);
    await expect(c.commands.approvePlan({ requestId: "req-stale", ...v1 })).rejects.toThrow(StaleDecision);
    await expect(c.commands.approvePlan({ taskId: id, planVersion: 1 })).rejects.toThrow(/no longer the current plan/);
    expect(journal(id)).toBe(before);
    expect(state(id)).toMatchObject({ mode: "AwaitingApproval", plan: { version: 2, status: "draft" } });
  });

  it("a stale rejection never rejects a newer plan", async () => {
    const c = setup();
    const { id, binding: v1 } = await taskAwaitingPlan(c);
    await c.commands.rejectPlan({ ...v1, reason: "first correction" });
    craft(id, awaitingPlan(2));
    const before = journal(id);
    await expect(c.commands.rejectPlan({ requestId: "req-old-reject", ...v1, reason: "late" })).rejects.toThrow(StaleDecision);
    expect(journal(id)).toBe(before);
  });

  it("refuses an approval when the plan content, requirements or constraints differ from what was presented", async () => {
    const c = setup();
    const { id, binding } = await taskAwaitingPlan(c);
    craft(id, [["requirement.recorded", { id: "R2", text: "also log every call", source: "change-request" }]]);
    const before = journal(id);
    await expect(c.commands.approvePlan({ requestId: "req-digest", ...binding })).rejects.toThrow(/changed since they were presented/);
    expect(journal(id)).toBe(before);
    await expect(c.commands.approvePlan({ ...binding, taskId: "t-otherxxxx" })).rejects.toThrow(/unknown task|not t-/);
  });
});

// ------------------------------------------------------------------------------------------ concurrency

describe("concurrent CLI and ACP decisions", () => {
  it("a decision while another process holds the task lock is refused with the existing message and changes nothing", async () => {
    const c = setup();
    const { id, binding } = await taskAwaitingPlan(c);
    const lock = acquireFileLock(join(paths.task(id), "lock"), { purpose: "simulated CLI run" });
    const before = journal(id);
    try {
      await expect(c.commands.approvePlan({ requestId: "req-locked", ...binding })).rejects.toThrow(/being driven by another Supervisor process/);
    } finally { lock.release(); }
    expect(journal(id)).toBe(before);
  });

  it("two surfaces approving the same plan at once: exactly one approval is recorded", async () => {
    const c = setup();
    const { id, binding } = await taskAwaitingPlan(c);
    const results = await Promise.allSettled([
      c.commands.approvePlan({ taskId: id, planVersion: binding.planVersion }), // CLI (no request id)
      c.commands.approvePlan({ requestId: "req-acp-01", ...binding }), // ACP
    ]);
    const ok = results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<string>).value);
    expect(ok).toContain("applied");
    for (const r of results) if (r.status === "rejected") expect(String(r.reason)).toMatch(/being driven by another Supervisor process/);
    const approvals = journal(id).split("\n").filter((l) => l.includes('"plan.approved"'));
    expect(approvals).toHaveLength(1);
    // Whichever lost can safely retry: the decision is already in effect.
    expect(await c.commands.approvePlan({ requestId: "req-acp-01", ...binding })).toMatch(/applied/);
    expect(journal(id).split("\n").filter((l) => l.includes('"plan.approved"'))).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------ questions

describe("clarification answers are bound to the exact question", () => {
  async function taskWithQuestion(c: ReturnType<typeof setup>): Promise<{ id: string; q: QuestionBinding }> {
    const id = await c.sv.createTask({ projectId: "cmd", title: "T", description: "d" });
    craft(id, [["questions.asked", { questions: [{ id: "q-aaaa1111", text: "Which description?", kind: "requirement" }] }], ["mode.changed", { mode: "Waiting", wait: "questions", reason: "q", resumeMode: "Clarifying" }]]);
    const d = c.commands.pending(id).find((x) => x.kind === "question")!;
    return { id, q: d.binding as QuestionBinding };
  }

  it("answers exactly once; a replay is already applied; a different answer later is refused", async () => {
    const c = setup();
    const { id, q } = await taskWithQuestion(c);
    expect((await c.commands.answerQuestion({ requestId: "req-ans-1", ...q, text: "The demo one" })).status).toBe("applied");
    expect(state(id).questions[0].answer).toBe("The demo one");
    const after = journal(id);
    expect((await c.commands.answerQuestion({ requestId: "req-ans-1", ...q, text: "The demo one" })).status).toBe("already-applied");
    expect((await c.commands.answerQuestion({ requestId: "req-ans-2", ...q, text: "The demo one" })).status).toBe("already-applied");
    await expect(c.commands.answerQuestion({ requestId: "req-ans-3", ...q, text: "Something else" })).rejects.toThrow(StaleDecision);
    expect(journal(id)).toBe(after);
  });

  it("a stale answer never answers a different question", async () => {
    const c = setup();
    const { id, q } = await taskWithQuestion(c);
    // A different question (as if the Reasoner re-asked) with a tampered or reused binding.
    craft(id, [["questions.asked", { questions: [{ id: "q-bbbb2222", text: "Which port?", kind: "technical" }] }]]);
    const before = journal(id);
    await expect(c.commands.answerQuestion({ ...q, questionId: "q-bbbb2222", text: "8080" })).rejects.toThrow(/not the question that was presented/);
    await expect(c.commands.answerQuestion({ ...q, questionId: "q-missing00", text: "8080" })).rejects.toThrow(/does not exist/);
    expect(journal(id)).toBe(before);
    expect(state(id).questions.find((x) => x.id === "q-bbbb2222")!.answer).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------ artifacts

describe("artifact acceptance delivers exactly the presented candidate", () => {
  it("refuses a truncated SHA or a different verification; accepts the exact candidate once; a replay is already applied", async () => {
    const c = setup();
    const { id, binding } = await readyTask(c);
    expect(binding.artifactSha).toMatch(/^[0-9a-f]{64}$/);
    const before = journal(id);
    await expect(c.commands.acceptArtifact({ ...binding, artifactSha: binding.artifactSha.slice(0, 12) })).rejects.toThrow(/full 64-character/);
    await expect(c.commands.acceptArtifact({ ...binding, verificationId: "v-other" })).rejects.toThrow(/candidate changed since it was presented/);
    await expect(c.commands.acceptArtifact({ ...binding, artifactSha: "f".repeat(64) })).rejects.toThrow(StaleDecision);
    expect(journal(id)).toBe(before);
    expect(existsSync(join(c.repo, "added.txt"))).toBe(false);

    expect(await c.commands.acceptArtifact(binding)).toBe("applied");
    expect(state(id)).toMatchObject({ mode: "Done", delivery: { state: "applied", artifactSha: binding.artifactSha } });
    expect(readFileSync(join(c.repo, "added.txt"), "utf8")).toBe("content\n");
    const after = journal(id);
    expect(await c.commands.acceptArtifact(binding)).toBe("already-applied");
    expect(journal(id)).toBe(after);
  });

  it("the existing evidence check still applies: a candidate changed after verification is never delivered", async () => {
    const c = setup();
    const { id, binding } = await readyTask(c);
    writeFileSync(join(state(id).workspace!.path, "added.txt"), "changed after verification\n");
    await expect(c.commands.acceptArtifact(binding)).rejects.toThrow(/changed after verification/);
    expect(state(id).mode).toBe("Executing");
    expect(existsSync(join(c.repo, "added.txt"))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------ creation, terminal, policy

describe("task creation, terminal tasks and unchanged policy", () => {
  it("a repeated creation request returns the same task; different content under the same request id is refused", async () => {
    const c = setup();
    const req = { requestId: "acp:session-1:prompt-1", projectId: "cmd", title: "Add an endpoint", description: "GET /x" };
    const [a, b] = await Promise.allSettled([c.commands.createTask(req), c.commands.createTask(req)]);
    const created = [a, b].filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ taskId: string }>).value.taskId);
    expect(new Set(created).size).toBe(1);
    for (const r of [a, b]) if (r.status === "rejected") expect(String(r.reason)).toMatch(/being created by another request/);
    const again = await c.commands.createTask(req);
    expect(again).toEqual({ status: "already-applied", taskId: created[0] });
    await expect(c.commands.createTask({ ...req, title: "Something else" })).rejects.toThrow(/different content/);
    expect(readdirSync(paths.tasks()).filter((d) => d === created[0])).toHaveLength(1);
    await expect(c.commands.createTask({ ...req, projectId: "unregistered" })).rejects.toThrow(/not registered/);
  });

  it("terminal tasks refuse every decision without change; cancel is idempotent; nothing drives them", async () => {
    const c = setup();
    const { id, binding } = await taskAwaitingPlan(c);
    expect(await c.commands.cancelTask({ taskId: id })).toBe("applied");
    const before = journal(id);
    await expect(c.commands.approvePlan({ requestId: "req-terminal-1", ...binding })).rejects.toThrow(/final/);
    await expect(c.commands.rejectPlan({ ...binding, reason: "x" })).rejects.toThrow(TransitionRefused);
    await expect(c.commands.requestChanges({ taskId: id, text: "x", requirementsChanged: false })).rejects.toThrow(/final/);
    expect(await c.commands.cancelTask({ taskId: id })).toBe("already-applied");
    expect(await c.commands.drive(id)).toBe("not-driveable");
    expect(journal(id)).toBe(before);
    expect(c.adapter.calls).toEqual([]);
  });

  it("a change request is recorded once per request id and never approves anything", async () => {
    const c = setup();
    const { id } = await readyTask(c);
    expect(await c.commands.requestChanges({ requestId: "req-ch-1", taskId: id, text: "log every call", requirementsChanged: false })).toBe("applied");
    expect(await c.commands.requestChanges({ requestId: "req-ch-1", taskId: id, text: "log every call", requirementsChanged: false })).toBe("already-applied");
    expect(state(id).requirements.filter((r) => r.text === "log every call")).toHaveLength(1);
    expect(state(id).mode).toBe("Executing");
    expect(state(id).delivery).toBeUndefined();
  });

  it("driving goes through the unchanged engine: an exhausted budget escalates without a Reasoner call", async () => {
    const calls = { n: 0 };
    const c = setup({ budgets: { maxReasonerCalls: 0 }, reasonerCalls: calls });
    const id = await c.sv.createTask({ projectId: "cmd", title: "T", description: "d" });
    expect(await c.commands.drive(id)).toBe("started");
    expect(calls.n).toBe(0);
    expect(state(id).mode).toBe("Waiting");
    expect(state(id).modeReason).toMatch(/budget|reasoner/i);
  });

  it("rejects malformed identities and empty decisions before touching any task", async () => {
    const c = setup();
    const { id, binding } = await taskAwaitingPlan(c);
    const before = journal(id);
    await expect(c.commands.approvePlan({ ...binding, taskId: "../../etc" })).rejects.toThrow(/invalid task id/);
    await expect(c.commands.approvePlan({ ...binding, requestId: "x" })).rejects.toThrow(/invalid request id/);
    await expect(c.commands.approvePlan({ taskId: id, planVersion: 0 })).rejects.toThrow(/must name the plan version/);
    await expect(c.commands.rejectPlan({ ...binding, reason: "  " })).rejects.toThrow(/needs a reason/);
    expect(journal(id)).toBe(before);
  });
});

// ------------------------------------------------------------------------------------------ CLI compatibility

describe("CLI project registration", () => {
  it("refuses a repository without a commit (tasks start from a baseline commit) and registers nothing", () => {
    const c = setup();
    saveConfig(c.cfg);
    const blank = mkdtempSync(join(tmpdir(), "sv-blank-"));
    execFileSync("git", ["init", "-q"], { cwd: blank });
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", join(import.meta.dirname, "..", "src", "cli.ts"), ...args], { env: { ...process.env, SUPERVISOR_HOME: home }, encoding: "utf8" });
    const r = cli("project", "add", blank, "--kind", "personal", "--id", "blank", "--verify", "mvn -q -B test");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/at least one commit.*initial commit/);
    expect(cli("project", "list").stdout).not.toContain("blank");
  });
});

describe("CLI approve/reject require the reviewed plan version", () => {
  it("refuses without --plan and names the exact command; changes nothing", async () => {
    const c = setup();
    saveConfig(c.cfg);
    const { id } = await taskAwaitingPlan(c);
    const before = journal(id);
    const r = spawnSync(process.execPath, ["--no-warnings", join(import.meta.dirname, "..", "src", "cli.ts"), "approve", id], { env: { ...process.env, SUPERVISOR_HOME: home }, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`agent-v approve ${id} --plan 1`);
    expect(journal(id)).toBe(before);
  });
});
