// Agent V as an MCP server for the interactive Claude Code CLI (src/mcp/server.ts) and the `agent-v claude`
// session (src/runtime/claude-session.ts, bin/agent-v): the protocol, the narrow tool boundary (no protected decision
// is model-callable), idempotent submission, status with the exact CLI commands, scope isolation, the recursion
// guard, and the enforcement settings handed to Claude Code. The engine is a stub driver: no Reasoner, no model.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { NODE24 } from "./support/node24.ts";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS, defaultConfig, paths, type ProjectConfig, type SupervisorConfig } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { MemoryStore, type NewRecord } from "../src/memory.ts";
import { FixtureReasoner } from "../src/reasoner.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";
import { Supervisor, type SupervisorDeps } from "../src/supervisor.ts";
import { SupervisorCommands, type Driver } from "../src/commands/commands.ts";
import { serveMcpStdio } from "../src/mcp/server.ts";
import { claudeSessionPlan } from "../src/runtime/claude-session.ts";
import { REPO, defaultRuntimeConfig, saveRuntimeConfig } from "../src/runtime/runtime.ts";
import type { ServerSnapshot, WorkerAdapter } from "../src/worker/agent-server.ts";
import type { Action } from "../src/actions.ts";

let home: string;
const prevHome = process.env.SUPERVISOR_HOME;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-mcp-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { if (prevHome === undefined) delete process.env.SUPERVISOR_HOME; else process.env.SUPERVISOR_HOME = prevHome; });

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-mcp-repo-"));
  writeFileSync(join(dir, "README.md"), "hello\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main"); g("add", "."); g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  return dir;
}
const project = (id: string, path: string): ProjectConfig => ({ id, path, kind: "personal", verify: [{ id: "check", argv: ["mvn", "-q", "-B", "test"], timeoutMs: 60_000 }], egress: [], forbiddenPaths: [], testGlobs: [], mavenReadOnlyTail: false, jvmAttach: false });
class StubAdapter implements WorkerAdapter {
  async create() { return { created: true }; }
  async queue() { /* no-op */ }
  async run() { return "started" as const; }
  async interrupt() { /* no-op */ }
  async snapshot(): Promise<ServerSnapshot> { return { reachable: true, exists: true, executionStatus: "idle" }; }
  async title() { /* no-op */ }
  async userMessages() { return []; }
}
const checkpoint: Action = { type: "ESCALATE", rationale: "stop", escalation: { reason: "test checkpoint", options: [] } };
const state = (id: string) => Journal.peek(paths.task(id), reduce, emptyTask);
function craft(id: string, events: [string, object][]): void {
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load(); for (const [t, d] of events) j.append(t, d); j.snapshot();
}
/** Stub engine: the first drive proposes plan v1 and waits for the engineer (as the real engine would). */
const stubEngine = (drives: string[]): Driver => async (taskId) => {
  drives.push(taskId);
  const s = state(taskId);
  if (s.mode === "Clarifying" && !s.plan) {
    craft(taskId, [
      ["plan.proposed", { plan: { version: 1, approach: "Add the endpoint with a controller and a MockMvc test", steps: ["Implement", "Verify"], criteria: [{ id: "AC1", text: "GET /api/version returns the version", evidenceType: "test", requirementIds: ["R1"], revision: 1 }], touchSet: ["src/**"], risks: [], alternatives: [], memoryCited: [], status: "draft" } }],
      ["approval.requested", { kind: "plan", ref: "plan-v1" }],
      ["mode.changed", { mode: "AwaitingApproval", reason: "plan v1 awaits the engineer's approval" }],
    ]);
  }
  return "started" as const;
};

function setup() {
  const repo = gitRepo(), other = gitRepo();
  const cfg: SupervisorConfig = { ...defaultConfig(), projects: [project("svc", repo), project("other", other)], budgets: { ...DEFAULT_BUDGETS } };
  const sv = new Supervisor({
    cfg, reasoner: new FixtureReasoner(() => checkpoint), sandbox: new SeatbeltSandbox(), adapter: new StubAdapter(), memory: new MemoryStore(paths.memory()),
    engines: { fake: { name: "fake", acpServer: "custom", inner: ["/usr/bin/true"], egress: [] } }, defaultEngine: "fake",
    pollMs: 20, unreachableTimeoutMs: 30_000, requireReview: false, interruptGraceMs: 300, submitSettleMs: 300,
  } as SupervisorDeps);
  const drives: string[] = [];
  const commands = new SupervisorCommands(sv, cfg, stubEngine(drives));
  mkdirSync(join(repo, "src", "main"), { recursive: true });
  return { repo, other, cfg, commands, drives };
}

/** A client speaking real MCP JSON-RPC to the server over in-memory streams. */
function connect(c: ReturnType<typeof setup>, cwd: string) {
  const input = new PassThrough(), output = new PassThrough();
  void serveMcpStdio({ cfg: c.cfg, commands: c.commands, cwd }, { input, output });
  let buf = ""; const waiting = new Map<number, (m: Record<string, unknown>) => void>(); let next = 1;
  output.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
  const call = (method: string, params: object = {}) => new Promise<Record<string, unknown>>((res) => { const id = next++; waiting.set(id, res); input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const tool = async (name: string, args: object = {}) => { const r = (await call("tools/call", { name, arguments: args })).result as { content: { text: string }[]; isError?: boolean }; return { text: r.content[0].text, isError: !!r.isError }; };
  return { call, tool, close: () => input.end() };
}

describe("Agent V MCP server (outer Claude Code session boundary)", () => {
  it("speaks MCP and offers only non-protected tools: no decision, memory write or orchestration is model-callable", async () => {
    const c = setup(); const m = connect(c, c.repo);
    const init = (await m.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result as { protocolVersion: string; serverInfo: { name: string } };
    expect(init).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "agent-v" } });
    const names = ((await m.call("tools/list")).result as { tools: { name: string }[] }).tools.map((t) => t.name).sort();
    expect(names).toEqual(["agent_v_context", "agent_v_continue", "agent_v_list_tasks", "agent_v_memory_get", "agent_v_memory_search", "agent_v_submit_task", "agent_v_task_status", "agent_v_validate_spec"]);
    expect(names.join(" ")).not.toMatch(/approve|reject|answer|accept|change|cancel|finding|classify|learn|remember|memory_add|orchestrate|dismiss/);
    expect((await m.call("no/such")).error).toMatchObject({ code: -32601 });
    m.close();
  });

  it("finds the registered project from a subdirectory and shows the engineer-approved rules that bind it — never another project's", async () => {
    const c = setup();
    const store = new MemoryStore(paths.memory());
    const base = { kind: "convention", generality: "rule", context: "c", rationale: "r", alternatives: [], appliesWhen: "", notWhen: "", authority: "user-stated", provenance: [{ kind: "test", at: "2026-01-01T00:00:00Z" }], tags: [] } as Omit<NewRecord, "scope" | "title" | "statement">;
    store.create({ ...base, scope: "project:svc", title: "Constructor injection", statement: "Use constructor injection only." } as NewRecord);
    const secret = store.create({ ...base, scope: "project:other", title: "Other client rule", statement: "Confidential rule of another project." } as NewRecord);
    const m = connect(c, join(c.repo, "src", "main"));
    const ctx = await m.tool("agent_v_context");
    expect(ctx.text).toContain("Registered project: svc");
    expect(ctx.text).toContain("Use constructor injection only.");
    expect(ctx.text).not.toContain("Confidential rule");
    expect((await m.tool("agent_v_memory_get", { ids: [secret.id] })).text).toContain("not visible to project svc");
    m.close();
  });

  it("submits a request as an ordinary Agent V task exactly once, and status shows the exact CLI command for the engineer's decision", async () => {
    const c = setup(); const m = connect(c, c.repo);
    const req = { title: "Add GET /api/version", description: "Return the application version as JSON, with a MockMvc test." };
    const first = await m.tool("agent_v_submit_task", req);
    const id = /task (t-[a-z0-9]+)/.exec(first.text)![1];
    expect(first.text).toContain("Created task");
    const again = await m.tool("agent_v_submit_task", req);
    expect(again.text).toContain(`Already submitted: task ${id}`);
    expect(state(id).title).toBe(req.title);
    const status = (await m.tool("agent_v_task_status", { task: id })).text;
    expect(status).toContain("WAITING FOR THE ENGINEER");
    expect(status).toContain(`agent-v approve ${id} --plan 1`);
    expect(status).toContain("criterion AC1 [R1]");
    expect((await m.tool("agent_v_continue", { task: id })).text).toContain("cannot continue now");
    expect(state(id).mode).toBe("AwaitingApproval"); // nothing approved it
    expect(c.drives).toEqual([id]); // the duplicate submission did not drive again; continue refused while waiting
    m.close();
  });

  it("refuses work outside a registered project and validates whole-project specifications without creating anything", async () => {
    const c = setup(); const m = connect(c, mkdtempSync(join(tmpdir(), "sv-mcp-unregistered-")));
    const r = await m.tool("agent_v_submit_task", { title: "x", description: "y" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("not inside a project registered with Agent V");
    const v = await m.tool("agent_v_validate_spec", { path: join(REPO, "examples", "project-spec.json") });
    expect(v.text).toContain("execution order N1 → N2 → N3");
    expect(v.text).toContain("agent-v orchestrate create --spec");
    m.close();
  });

  it("refuses to run inside Agent V's own processes (recursion guard)", () => {
    const r = spawnSync(NODE24, ["--no-warnings", join(REPO, "src", "cli.ts"), "mcp"], { env: { ...process.env, SUPERVISOR_HOME: home, AGENT_V_INTERNAL: "1" }, input: "", encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("recursion guard");
  });
});

describe("agent-v claude: the real Claude Code CLI with Agent V connected", () => {
  it("enforces with Claude Code's own mechanisms: fail-closed sandbox without escape, write-protection of state, source and repository, read-protection of credentials", () => {
    const repo = gitRepo();
    const cfg = { ...defaultRuntimeConfig(), node: NODE24, uvx: "/usr/bin/true" };
    const plan = claudeSessionPlan(home, cfg, repo, repo);
    const s = plan.settings as { sandbox: Record<string, unknown> & { filesystem: { denyWrite: string[]; denyRead: string[] } }; permissions: { deny: string[]; ask: string[]; allow: string[] } };
    expect(s.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    for (const p of [home, REPO, repo]) expect(s.sandbox.filesystem.denyWrite.some((d) => d.endsWith(p.replace(/^\/private/, "")))).toBe(true);
    expect(s.sandbox.filesystem.denyRead.some((d) => d.endsWith("/secrets"))).toBe(true);
    expect(s.permissions.deny).toEqual(expect.arrayContaining(["Edit", "Write", "NotebookEdit"])); // file tools run outside the sandbox
    expect(s.permissions.deny.some((r) => r.startsWith("Read(//") && r.endsWith("/secrets/**)"))).toBe(true);
    expect(s.permissions.ask).toContain("mcp__agent-v__agent_v_submit_task");
    expect(s.permissions.allow.join(" ")).not.toMatch(/submit|continue/);
    expect(JSON.stringify(plan.mcp)).toContain('"mcp"');
  });

  it("execs the unmodified claude binary with the session settings, MCP config and plugin, passing the engineer's arguments through", () => {
    const h = mkdtempSync(join(tmpdir(), "av-claude-home-"));
    saveRuntimeConfig(h, { ...defaultRuntimeConfig(), node: NODE24, uvx: "/usr/bin/true" });
    writeFileSync(join(h, "config.json"), JSON.stringify(defaultConfig()));
    const stub = join(h, "claude-stub.sh");
    writeFileSync(stub, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$AGENT_V_HOME/argv.txt\"\necho \"$AGENT_V_OUTER_SESSION\" > \"$AGENT_V_HOME/env.txt\"\n");
    chmodSync(stub, 0o755);
    const r = spawnSync(join(REPO, "bin", "agent-v"), ["claude", "--resume"], { cwd: tmpdir(), env: { ...process.env, AGENT_V_HOME: h, SUPERVISOR_HOME: "", AGENT_V_CLAUDE: stub }, encoding: "utf8" });
    expect(r.status).toBe(0);
    const argv = readFileSync(join(h, "argv.txt"), "utf8").trim().split("\n");
    expect(argv[0]).toBe("--settings"); expect(argv[2]).toBe("--mcp-config"); expect(argv.slice(4)).toEqual(["--plugin-dir", join(REPO, "integrations", "claude-code", "plugin"), "--resume"]);
    expect(argv[1]).toMatch(new RegExp(`^${h}/claude-session/[0-9a-f]{16}/settings\\.json$`));
    expect(argv[3]).toBe(argv[1].replace("settings.json", "mcp.json"));
    expect(readFileSync(join(h, "env.txt"), "utf8").trim()).toBe("1");
    expect(r.stderr).toContain("is not a registered Agent V project");
    expect(JSON.parse(readFileSync(argv[1], "utf8")).sandbox.enabled).toBe(true);
  });
});
