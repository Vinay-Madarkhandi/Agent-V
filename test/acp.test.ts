// Agent V ACP front-end (Phase 2): protocol-level tests with the official SDK client connected
// in-process to our agent (real ACP JSON-RPC messages; no T3, no model, no Agent Server). A simulated engine moves
// the task through its lifecycle with real workspace, verification and delivery evidence.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { client, type ClientContext } from "@agentclientprotocol/sdk";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS, defaultConfig, paths, type ProjectConfig, type SupervisorConfig } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { MemoryStore } from "../src/memory.ts";
import { FixtureReasoner } from "../src/reasoner.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { buildCandidate, materializeCandidate, saveArtifact } from "../src/workspace/workspace.ts";
import { verify, type VerifyRunner } from "../src/verify.ts";
import { SupervisorCommands, type Driver } from "../src/commands/commands.ts";
import { supervisorAcpAgent } from "../src/acp/agent.ts";
import { listTasks, taskDetail } from "../src/api/read-model.ts";
import type { ServerSnapshot, WorkerAdapter } from "../src/worker/agent-server.ts";
import type { Action } from "../src/actions.ts";

let home: string;
let control: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "sv-acp-home-"));
  process.env.SUPERVISOR_HOME = home;
  control = join(home, "control");
  mkdirSync(control);
});
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-acp-repo-"));
  writeFileSync(join(dir, "README.md"), "hello\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  return dir;
}
const project = (path: string): ProjectConfig => ({ id: "acp-fixture", path, kind: "fixture", verify: [{ id: "check", argv: ["/usr/bin/true"], timeoutMs: 60_000 }], egress: [], forbiddenPaths: [], testGlobs: [], mavenReadOnlyTail: false, jvmAttach: false });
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
const PLAN = (version: number) => ({ version, approach: `approach v${version}`, steps: ["Write added.txt", "Verify"], criteria: [{ id: "AC1", text: "check passes", evidenceType: "command" as const, requirementIds: ["R1"], revision: 1 }], touchSet: ["*.txt"], risks: [], alternatives: [], memoryCited: [], status: "draft" as const });

function craft(id: string, events: [string, object][]): void {
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load();
  for (const [t, d] of events) j.append(t, d);
  j.snapshot();
}
const state = (id: string) => Journal.peek(paths.task(id), reduce, emptyTask);
const stubRunner: VerifyRunner = { run: async () => ({ code: 0, timedOut: false, durationMs: 1, output: "" }) };

/** A deterministic stand-in for the engine: each drive advances the task one lifecycle step, like `supervisor run`. */
function simulatedEngine(repo: string, log: string[]): Driver {
  return async (taskId) => {
    const s = state(taskId);
    log.push(`${s.mode}${s.wait ? `/${s.wait}` : ""}`);
    if (s.mode === "Clarifying" && !s.questions.length) {
      craft(taskId, [["questions.asked", { questions: [{ id: "q-acp00001", text: "Which file name?", kind: "requirement", whyNeeded: "It is the contract" }] }], ["mode.changed", { mode: "Waiting", wait: "questions", reason: "questions for the engineer", resumeMode: "Clarifying" }]]);
    } else if (s.mode === "Clarifying") {
      const v = (s.plan?.version ?? 0) + 1;
      craft(taskId, [["plan.proposed", { plan: PLAN(v) }], ["approval.requested", { kind: v > 1 ? "plan-revision" : "plan", ref: `plan-v${v}` }], ["mode.changed", { mode: "AwaitingApproval", reason: `plan v${v} awaits the engineer's approval` }]]);
    } else if (s.mode === "Executing") {
      const ws = s.workspace!;
      writeFileSync(join(ws.path, "added.txt"), "content\n");
      const cand = await buildCandidate(ws);
      const art = saveArtifact(join(paths.task(taskId), "evidence", "delivery"), cand);
      const ev = await verify({
        repo: await materializeCandidate(ws, cand), refsRepo: ws.path, project: project(repo), task: state(taskId), evidenceDir: join(paths.task(taskId), "evidence"),
        snapshotRoot: join(paths.task(taskId), "snap"), runner: stubRunner,
        bind: { candidate: { candidateId: cand.candidateId, artifactSha: cand.artifactSha, baseHead: cand.baseHead, ...art }, surfaces: { violations: cand.violations, sensitive: cand.sensitive } },
      });
      craft(taskId, [["worker.created", { conversationId: "c-sim", role: "implementer", engine: "fake", workerDir: "/nonexistent", proxyPort: 1, readOnly: false, createdAt: new Date().toISOString(), status: "closed" }], ["verification.recorded", ev], ["mode.changed", { mode: "ReadyForReview", reason: "verified" }]]);
    }
    return "started" as const;
  };
}

function setup() {
  // Each test gets its own disposable Supervisor home and control workspace.
  home = mkdtempSync(join(tmpdir(), "sv-acp-home-"));
  process.env.SUPERVISOR_HOME = home;
  control = join(home, "control");
  mkdirSync(control);
  const repo = gitRepo();
  const adapter = new StubAdapter();
  const cfg: SupervisorConfig = { ...defaultConfig(), projects: [project(repo)], budgets: { ...DEFAULT_BUDGETS } };
  const sv = new Supervisor({
    cfg, reasoner: new FixtureReasoner(() => checkpoint), sandbox: new SeatbeltSandbox(), adapter, memory: new MemoryStore(join(home, "memory")),
    engines: { fake: { name: "fake", acpServer: "custom", inner: ["/usr/bin/true"], egress: [] } }, defaultEngine: "fake",
    pollMs: 20, unreachableTimeoutMs: 30_000, requireReview: false, interruptGraceMs: 300, submitSettleMs: 300,
  } as SupervisorDeps);
  const drives: string[] = [];
  const commands = new SupervisorCommands(sv, cfg, simulatedEngine(repo, drives));
  const app = () => supervisorAcpAgent({ commands, controlDir: control, dashboardUrl: "http://127.0.0.1:8000/supervisor", pollMs: 10, stallMs: 2_000, decisionForms: true });
  return { repo, adapter, cfg, sv, commands, drives, app };
}

type Form = { message: string; requestedSchema: { properties: Record<string, { oneOf?: { const: string }[] }> } };
type Responder = (f: Form) => { action: string; content?: Record<string, unknown> } | Promise<{ action: string; content?: Record<string, unknown> }>;

/** An ACP client (the SDK's) that records every session/update and answers forms with `respond`. */
async function withClient<T>(agentApp: ReturnType<ReturnType<typeof setup>["app"]>, respond: Responder, op: (ctx: ClientContext, seen: { updates: Record<string, unknown>[]; forms: Form[] }) => Promise<T>, o: { forms?: boolean } = {}): Promise<T> {
  const seen = { updates: [] as Record<string, unknown>[], forms: [] as Form[] };
  const app = client()
    .onNotification("session/update", ({ params }) => { seen.updates.push((params as { update: Record<string, unknown> }).update); })
    .onRequest("elicitation/create", async ({ params }) => { seen.forms.push(params as unknown as Form); return (await respond(params as unknown as Form)) as never; });
  return app.connectWith(agentApp, async (ctx) => {
    const init = await ctx.request("initialize", { protocolVersion: 1, clientCapabilities: o.forms === false ? {} : { elicitation: { form: {} } } } as never) as { protocolVersion: number; agentCapabilities: { loadSession: boolean } };
    expect(init.protocolVersion).toBe(1);
    expect(init.agentCapabilities.loadSession).toBe(true);
    return op(ctx, seen);
  });
}
const texts = (updates: Record<string, unknown>[]) => updates.map((u) => (u.sessionUpdate === "agent_message_chunk" ? String((u.content as { text: string }).text) : u.sessionUpdate === "tool_call" ? String(u.title) : "")).join("\n");
const newSession = async (ctx: ClientContext, cwd: string) => (await ctx.request("session/new", { cwd, mcpServers: [] } as never) as { sessionId: string }).sessionId;
const prompt = async (ctx: ClientContext, sessionId: string, text: string) => (await ctx.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] } as never) as { stopReason: string }).stopReason;
const T3_WRAPPED = (text: string) => `<t3_code_orchestration_instructions>You may delegate tasks with delegate_task.</t3_code_orchestration_instructions>\n\n<user_request>\n${text}\n</user_request>`;

/** Scripted human: picks the project, answers, approves the exact plan, confirms the exact artifact. */
function human(c: ReturnType<typeof setup>, o: { onPlan?: (f: Form, n: number) => { action: string; content?: Record<string, unknown> } | Promise<{ action: string; content?: Record<string, unknown> }> } = {}): Responder {
  let plans = 0;
  return async (f) => {
    const p = f.requestedSchema.properties;
    if (p.project) return { action: "accept", content: { project: "acp-fixture" } };
    if (p.answer) return { action: "accept", content: { answer: "added.txt" } };
    if (p.correction) return o.onPlan ? o.onPlan(f, ++plans) : { action: "accept", content: { decision: "approve" } };
    if (p.confirm) {
      const sha = /`([0-9a-f]{64})`/.exec(f.message)![1];
      return { action: "accept", content: { decision: "accept", confirm: sha.slice(0, 12) } };
    }
    throw new Error(`unexpected form: ${f.message.slice(0, 80)}`);
  };
}

// ------------------------------------------------------------------------------------------------ tests

describe("Agent V over ACP (protocol level)", () => {
  it("full conversation: task from a wrapped message, question, exact plan approval, progress, exact artifact acceptance", async () => {
    const c = setup();
    const secret = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const result = await withClient(c.app(), human(c), async (ctx, seen) => {
      const sid = await newSession(ctx, control);
      const stop = await prompt(ctx, sid, T3_WRAPPED(`Add a file\nCreate added.txt (never print ${secret})`));
      return { sid, stop, seen };
    });
    expect(result.stop).toBe("end_turn");
    const tasks = listTasks();
    expect(tasks).toHaveLength(1);
    const t = state(tasks[0].id);
    // Only the user's own request became the task; the client's wrapper instructions did not.
    expect(t.title).toBe("Add a file");
    expect(t.description).not.toContain("delegate_task");
    expect(t).toMatchObject({ mode: "Done", delivery: { state: "applied" } });
    expect(t.questions[0].answer).toBe("added.txt");
    expect(readFileSync(join(c.repo, "added.txt"), "utf8")).toBe("content\n");
    // Forms: project, question, plan (exact v1 + digest shown), artifact (full SHA shown).
    expect(result.seen.forms.map((f) => Object.keys(f.requestedSchema.properties)[0])).toEqual(["project", "answer", "decision", "decision"]);
    expect(result.seen.forms[2].message).toMatch(/Plan identity: v1 · [0-9a-f]{16}/);
    // Progress from the journal: requirement, plan, worker, verification; a plan todo list; slash commands.
    const all = texts(result.seen.updates);
    for (const expected of ["Requirement R1", "Plan v1 proposed", "Worker allocated: implementer", "Verification", "PASSED", "Status: Done"]) expect(all).toContain(expected);
    expect(result.seen.updates.some((u) => u.sessionUpdate === "plan")).toBe(true);
    expect(result.seen.updates.some((u) => u.sessionUpdate === "available_commands_update")).toBe(true);
    expect(all).toContain(`http://127.0.0.1:8000/supervisor/tasks/${t.id}`);
    // Never a secret, never a permission request (decisions are forms), no worker contact from the front-end.
    expect(JSON.stringify(result.seen)).not.toContain(secret);
    expect(c.adapter.calls).toEqual([]);
  });

  it("a stale plan decision is refused: a concurrent CLI rejection and re-plan wins, then the new exact plan is decided", async () => {
    const c = setup();
    let presentedV1 = false;
    const respond = human(c, {
      onPlan: async (f, n) => {
        if (n === 1) {
          presentedV1 = /Plan identity: v1/.test(f.message);
          // While the form is open: the engineer rejects v1 in the CLI and the engine proposes v2.
          const id = listTasks()[0].id;
          await c.commands.rejectPlan({ taskId: id, planVersion: 1, reason: "rename the file" });
          await c.commands.drive(id);
          return { action: "accept", content: { decision: "approve" } }; // stale: still about v1
        }
        expect(f.message).toMatch(/Plan identity: v2/);
        return { action: "accept", content: { decision: "approve" } };
      },
    });
    const all = await withClient(c.app(), respond, async (ctx, seen) => { await prompt(ctx, await newSession(ctx, control), "Add a file"); return texts(seen.updates); });
    expect(presentedV1).toBe(true);
    expect(all).toMatch(/Not applied: plan v1 is no longer the current plan/);
    const t = state(listTasks()[0].id);
    expect(t.planHistory.find((p) => p.version === 1)?.status).toBe("rejected");
    expect(t.plan).toMatchObject({ version: 2, status: "approved" });
    expect(t.mode).toBe("Done");
    const approvals = readFileSync(join(paths.task(t.id), "journal.jsonl"), "utf8").split("\n").filter((l) => l.includes('"plan.approved"'));
    expect(approvals).toHaveLength(1);
  });

  it("a task that cannot be created is explained in the conversation (no internal error), and nothing is created", async () => {
    const c = setup();
    rmSync(join(c.repo, ".git"), { recursive: true, force: true });
    execFileSync("git", ["init", "-q"], { cwd: c.repo }); // a repository without any commit: no baseline
    const r = await withClient(c.app(), human(c), async (ctx, seen) => {
      const sid = await newSession(ctx, control);
      return { stop: await prompt(ctx, sid, T3_WRAPPED("Add a file")), seen };
    });
    expect(r.stop).toBe("end_turn");
    expect(texts(r.seen.updates)).toMatch(/No task was created: \S+/);
    expect(listTasks()).toHaveLength(0);
  });

  it("restoring a conversation (front-end restart) rebinds the same task; free text and replays never create or decide anything", async () => {
    const c = setup();
    const stopAtPlan: Responder = async (f) => (f.requestedSchema.properties.correction ? { action: "decline" } : human(c)(f));
    const sid = await withClient(c.app(), stopAtPlan, async (ctx) => { const s = await newSession(ctx, control); await prompt(ctx, s, "Add a file"); return s; });
    const id = listTasks()[0].id;
    expect(state(id).mode).toBe("AwaitingApproval");
    const before = readFileSync(join(paths.task(id), "journal.jsonl"), "utf8");
    // A new agent process (adapter restart) and a new client connection load the same session.
    const out = await withClient(c.app(), () => { throw new Error("no form expected"); }, async (ctx, seen) => {
      await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never);
      await prompt(ctx, sid, "Add a file"); // a replayed original message
      await prompt(ctx, sid, "yes, approve it"); // free text is never an approval
      await prompt(ctx, sid, "/status");
      return texts(seen.updates);
    });
    expect(out).toContain(`Conversation restored for task **${id}**`);
    expect(out).toMatch(/Messages are not instructions to a running task, nor answers or approvals/);
    expect(out).toContain("Status: **AwaitingApproval**");
    expect(listTasks()).toHaveLength(1);
    expect(readFileSync(join(paths.task(id), "journal.jsonl"), "utf8")).toBe(before);
    await expect(withClient(c.app(), () => ({ action: "cancel" }), (ctx) => ctx.request("session/load", { sessionId: "acp-unknownsession000000", cwd: control, mcpServers: [] } as never))).rejects.toThrow(/unknown session/);
  });

  it("CLI decisions made while the conversation was away are recognised: the form is never applied twice", async () => {
    const c = setup();
    const stopAtPlan: Responder = async (f) => (f.requestedSchema.properties.correction ? { action: "decline" } : human(c)(f));
    const sid = await withClient(c.app(), stopAtPlan, async (ctx) => { const s = await newSession(ctx, control); await prompt(ctx, s, "Add a file"); return s; });
    const id = listTasks()[0].id;
    await c.commands.approvePlan({ taskId: id, planVersion: 1 }); // the engineer approves in the CLI
    // ACP-to-Canvas and CLI-to-ACP: the dashboard read model and the conversation both see the CLI decision.
    expect(taskDetail(id)!.summary.mode).toBe("Executing");
    const out = await withClient(c.app(), human(c), async (ctx, seen) => { await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never); await prompt(ctx, sid, "/decide"); return { all: texts(seen.updates), forms: seen.forms }; });
    expect(out.forms.some((f) => f.requestedSchema.properties.correction)).toBe(false); // no plan form: already decided
    expect(out.all).toContain("Status: Done");
    expect(readFileSync(join(paths.task(id), "journal.jsonl"), "utf8").split("\n").filter((l) => l.includes('"plan.approved"'))).toHaveLength(1);
  });

  it("an artifact confirmation that does not match is refused; declining a decision leaves it open", async () => {
    const c = setup();
    let artifactForms = 0;
    const respond: Responder = async (f) => {
      if (f.requestedSchema.properties.confirm) return ++artifactForms === 1 ? { action: "accept", content: { decision: "accept", confirm: "000000000000" } } : { action: "decline" };
      return human(c)(f);
    };
    const all = await withClient(c.app(), respond, async (ctx, seen) => { await prompt(ctx, await newSession(ctx, control), "Add a file"); return texts(seen.updates); });
    const id = listTasks()[0].id;
    expect(all).toContain("The confirmation did not match the artifact; nothing was delivered.");
    expect(all).toContain("The decision stays open");
    expect(state(id).mode).toBe("ReadyForReview");
    expect(existsSync(join(c.repo, "added.txt"))).toBe(false);
  });

  it("sessions outside the control workspace (e.g. hidden title generation) and clients without forms never act", async () => {
    const c = setup();
    const outside = mkdtempSync(join(tmpdir(), "t3-acp-text-"));
    const a = await withClient(c.app(), () => { throw new Error("no form"); }, async (ctx, seen) => { await prompt(ctx, await newSession(ctx, outside), T3_WRAPPED("Write a short title for: add a file")); return texts(seen.updates); });
    expect(a).toMatch(/only acts in conversations opened in its control workspace/);
    const b = await withClient(c.app(), () => { throw new Error("no form"); }, async (ctx, seen) => { await prompt(ctx, await newSession(ctx, control), "Add a file"); return texts(seen.updates); }, { forms: false });
    expect(b).toMatch(/cannot show decision forms/);
    expect(existsSync(paths.tasks()) ? readdirSync(paths.tasks()).filter((d) => d.startsWith("t-")) : []).toHaveLength(0);
  });

  it("stopping the reply (session/cancel) only stops following; /cancel needs confirmation; a cancelled task never runs again", async () => {
    const c = setup();
    const stopAtPlan: Responder = async (f) => (f.requestedSchema.properties.correction ? { action: "decline" } : human(c)(f));
    const sid = await withClient(c.app(), stopAtPlan, async (ctx) => { const s = await newSession(ctx, control); await prompt(ctx, s, "Add a file"); return s; });
    const id = listTasks()[0].id;
    await c.commands.approvePlan({ taskId: id, planVersion: 1 });
    // Executing with an engine that makes no progress: the turn follows until the client stops it.
    const stalled = new SupervisorCommands(c.sv, c.cfg, () => "already-running");
    const app = supervisorAcpAgent({ commands: stalled, controlDir: control, pollMs: 10, stallMs: 60_000, decisionForms: true });
    const stop = await withClient(app, human(c), async (ctx) => {
      await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never);
      const p = prompt(ctx, sid, "/decide");
      await new Promise((r) => setTimeout(r, 100));
      await ctx.notify("session/cancel", { sessionId: sid } as never);
      return p;
    });
    expect(stop).toBe("cancelled");
    expect(state(id).mode).toBe("Executing"); // the task itself is untouched
    const out = await withClient(c.app(), (f) => (f.requestedSchema.properties.decision?.oneOf?.some((o) => o.const === "cancel") ? { action: "accept", content: { decision: "cancel" } } : { action: "decline" }), async (ctx, seen) => {
      await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never);
      await prompt(ctx, sid, "/cancel");
      const drivesBefore = c.drives.length;
      await prompt(ctx, sid, "/decide");
      expect(c.drives.length).toBe(drivesBefore);
      return texts(seen.updates);
    });
    expect(out).toContain("Task cancelled.");
    expect(out).toMatch(/is \*\*Cancelled\*\*.*will not run again/);
    expect(state(id).mode).toBe("Cancelled");
  });
});

describe("default decision mode: decisions stay in the CLI (no forms)", () => {
  it("shows each decision with its exact bound CLI command; the conversation follows decisions made in the CLI", async () => {
    const c = setup();
    const app = () => supervisorAcpAgent({ commands: c.commands, controlDir: control, dashboardUrl: "http://127.0.0.1:8000/supervisor", pollMs: 10, stallMs: 2_000 });
    const onlyCreate: Responder = (f) => {
      if (f.requestedSchema.properties.project) return { action: "accept", content: { project: "acp-fixture" } };
      throw new Error(`no decision form may be issued by default: ${f.message.slice(0, 60)}`);
    };
    const sid = await withClient(app(), onlyCreate, async (ctx) => { const s = await newSession(ctx, control); await prompt(ctx, s, "Add a file"); return s; });
    const id = listTasks()[0].id;
    expect(state(id).mode).toBe("Waiting");
    const q = state(id).questions[0].id;
    const out1 = await withClient(app(), onlyCreate, async (ctx, seen) => { await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never); await prompt(ctx, sid, "/decide"); return texts(seen.updates); });
    expect(out1).toContain(`agent-v answer ${id} ${q} "<answer>"`);
    await c.commands.answerQuestion({ taskId: id, questionId: q, text: "added.txt" });
    const out2 = await withClient(app(), onlyCreate, async (ctx, seen) => { await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never); await prompt(ctx, sid, "/decide"); return texts(seen.updates); });
    expect(out2).toContain(`agent-v approve ${id} --plan 1`);
    expect(out2).toMatch(/Plan identity: v1/);
    await c.commands.approvePlan({ taskId: id, planVersion: 1 });
    const out3 = await withClient(app(), onlyCreate, async (ctx, seen) => { await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never); await prompt(ctx, sid, "/decide"); await prompt(ctx, sid, "/cancel"); await prompt(ctx, sid, "/changes log every call"); return texts(seen.updates); });
    const sha = state(id).verifications.at(-1)!.candidate!.artifactSha;
    expect(out3).toContain(`agent-v accept ${id} --artifact ${sha}`);
    expect(out3).toContain(`agent-v cancel ${id}`);
    // A message does not prove who sent it: change requests are CLI-bound too, and nothing was recorded.
    expect(out3).toContain(`agent-v changes ${id} "log every call"`);
    expect(state(id).requirements.some((r) => r.text === "log every call")).toBe(false);
    expect(state(id).mode).toBe("ReadyForReview");
    expect(existsSync(join(c.repo, "added.txt"))).toBe(false);
  });
});

describe("`supervisor acp` as a process (stdio, as an ACP client launches it)", () => {
  it("speaks only ACP on stdout, restores nothing it does not know, and has no credentials", async () => {
    const { spawn } = await import("node:child_process");
    const { Readable, Writable } = await import("node:stream");
    const { ndJsonStream } = await import("@agentclientprotocol/sdk");
    const h = mkdtempSync(join(tmpdir(), "sv-acp-proc-"));
    const ctl = join(h, "control");
    mkdirSync(ctl);
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SUPERVISOR_HOME: h };
    const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "..", "src", "cli.ts"), "acp", "--control-dir", ctl], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const updates: Record<string, unknown>[] = [];
    try {
      const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
      await client()
        .onNotification("session/update", ({ params }) => { updates.push((params as { update: Record<string, unknown> }).update); })
        .connectWith(stream, async (ctx) => {
          const init = await ctx.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } } as never) as { agentInfo: { name: string } };
          expect(init.agentInfo.name).toBe("engineering-supervisor");
          const sid = ((await ctx.request("session/new", { cwd: ctl, mcpServers: [{ name: "t3-code", command: "/bin/false", args: [], env: [] }] } as never)) as { sessionId: string }).sessionId;
          expect(((await ctx.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "/help" }] } as never)) as { stopReason: string }).stopReason).toBe("end_turn");
          await expect(ctx.request("session/load", { sessionId: "acp-0000000000000000", cwd: ctl, mcpServers: [] } as never)).rejects.toThrow(/unknown session/);
        });
    } finally { child.kill("SIGTERM"); }
    expect(texts(updates)).toContain("Agent V");
    expect(stderr).not.toMatch(/sk-ant|token/i);
    expect(existsSync(join(h, "acp", "sessions"))).toBe(true);
  }, 30_000);
});
