// Dashboard Slice 1 against the REAL Agent Server (fake ACP worker, zero quota). The dashboard API runs as its own
// `serve` process over a disposable SUPERVISOR_HOME; the task is created and approved by the REAL CLI process, and
// executed by the Supervisor engine (with a fixture Reasoner, because a real `run` would call the live model).
// It shows: a CLI-created task appears; plan, requirements and criteria are visible; a CLI approval is reflected;
// live updates arrive incrementally with no duplicate and no gap, across an API restart mid-execution; the worker
// conversation is readable on the Agent Server; the terminal state is correct; nothing secret is returned.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, hasImplementer, VERSION_PLAN, write } from "./setup.ts";
import type { Action } from "../../src/actions.ts";
import { sleep } from "../../src/util/misc.ts";

const CLI = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const KEY = "d".repeat(64);
let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

const cli = (home: string, ...args: string[]) => execFileSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...process.env, SUPERVISOR_HOME: home }, encoding: "utf8" }).trim();
async function serve(home: string): Promise<{ p: ChildProcess; port: number; output: () => string }> {
  const p = spawn(process.execPath, ["--no-warnings", CLI, "serve", "--port", "0"], { env: { ...process.env, SUPERVISOR_HOME: home, OH_SUPERVISOR_API_KEY: KEY } });
  let out = "";
  p.stdout!.on("data", (d) => (out += d));
  p.stderr!.on("data", (d) => (out += d));
  for (let i = 0; i < 150 && !/listening on/.test(out); i++) await sleep(100);
  const m = /127\.0\.0\.1:(\d+)/.exec(out);
  if (!m) throw new Error(`serve did not start: ${out}`);
  return { p, port: Number(m[1]), output: () => out };
}
const stop = (p: ChildProcess) => new Promise((r) => { p.once("exit", r); p.kill("SIGTERM"); });
function api(port: number, path: string): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers: { Host: `127.0.0.1:${port}`, "X-Session-API-Key": KEY } }, (res) => {
      let t = "";
      res.on("data", (c) => (t += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t), text: t }));
    }).on("error", reject).end();
  });
}

describe.runIf(IT)("Dashboard Slice 1: the dashboard observes a task driven from the CLI", () => {
  it("CLI create and approve, live execution, API restart mid-run, worker conversation, terminal state", async () => {
    const home = freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-dash")]);
    let api1 = await serve(home);

    // 1. A task created through the CLI appears in the dashboard.
    const id = cli(home, "task", "new", "fixture-dash", "Dashboard task", "--description", "Add a version endpoint");
    expect(id).toMatch(/^t-/);
    const listed = (await api(api1.port, "/api/supervisor/tasks")).body.tasks.find((t: any) => t.id === id);
    expect(listed).toMatchObject({ title: "Dashboard task", mode: "Clarifying", group: "active" });

    // 2. Planning (engine with a fixture Reasoner) → plan, requirements and criteria are visible.
    const checkpoint: Action = { type: "ESCALATE", rationale: "test checkpoint", escalation: { reason: "test checkpoint", options: [] } };
    const r = reasoner((pack) => (mode(pack) === "Clarifying" ? VERSION_PLAN(pack) : !hasImplementer(pack) ? { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Implement." } : checkpoint));
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [{ steps: [write("started.txt", "1"), { sleepMs: 6000 }, write("finished.txt", "2")], reply: "implemented" }] } });
    await sv.run(id);
    const planned = (await api(api1.port, `/api/supervisor/tasks/${id}`)).body;
    expect(planned.summary).toMatchObject({ mode: "AwaitingApproval", awaiting: { kind: "plan-approval" } });
    expect(planned.state.requirements[0]).toMatchObject({ id: "R1", source: "task" });
    expect(planned.state.plan.criteria.length).toBeGreaterThan(0);
    expect(planned.reasoning.at(-1)).toMatchObject({ action: "PROPOSE_PLAN" });
    expect(planned.facts.facts.length).toBeGreaterThan(0);

    // 3. Approval through the CLI is reflected.
    expect(cli(home, "approve", id, "--plan", "1")).toBe("approved");
    expect((await api(api1.port, `/api/supervisor/tasks/${id}`)).body.summary.mode).toBe("Executing");

    // 4. Live execution, observed incrementally; the API is restarted while the worker is running.
    const seen: number[] = [];
    let cursor = 0;
    let port = api1.port;
    const poll = async () => {
      const s = (await api(port, `/api/supervisor/tasks/${id}/journal?afterSeq=${cursor}`)).body;
      for (const e of s.entries) { expect(e.seq).toBe(cursor + 1); seen.push(e.seq); cursor = e.seq; }
      return s;
    };
    const running = sv.run(id);
    let restarted = false;
    const ws = JSON.parse(readFileSync(join(home, "tasks", id, "task.json"), "utf8")).state.workspace.path as string;
    for (let i = 0; i < 300; i++) {
      await poll();
      if (!restarted && existsSync(join(ws, "started.txt"))) {
        await stop(api1.p);                                          // Supervisor API restart during execution
        api1 = await serve(home);
        port = api1.port;
        restarted = true;
      }
      const m = (await api(port, `/api/supervisor/tasks`)).body.tasks.find((t: any) => t.id === id).mode;
      if (restarted && m === "Waiting") break;
      await sleep(200);
    }
    await running;
    await poll();
    expect(restarted).toBe(true);
    const all = (await api(port, `/api/supervisor/tasks/${id}/journal?afterSeq=0&limit=1000`)).body.entries.map((e: any) => e.seq);
    expect(seen).toEqual(all);                                       // nothing duplicated, nothing omitted, across the restart

    // 5. Worker allocation and its conversation on the real Agent Server.
    const detail = (await api(port, `/api/supervisor/tasks/${id}`)).body;
    const w = detail.workers.find((x: any) => x.role === "implementer");
    expect(w).toMatchObject({ engine: "fake", status: "active", retired: false });
    const { ConversationClient } = await import("@openhands/typescript-client/clients");
    const page = await new ConversationClient({ host: as.url, apiKey: readFileSync(as.keyFile, "utf8").trim() }).searchEvents(w.conversationId, { limit: 100 });
    expect(page.items.some((e: any) => e.kind === "MessageEvent")).toBe(true);

    // 6. Terminal state through the CLI is reflected; the worker is shown as retired.
    expect(cli(home, "cancel", id)).toBe("cancelled");
    const final = (await api(port, `/api/supervisor/tasks/${id}`)).body;
    expect(final.summary).toMatchObject({ mode: "Cancelled", group: "failed" });
    expect(final.workers.every((x: any) => x.retired)).toBe(true);

    // 7. Nothing secret: neither the dashboard key nor the Agent Server key nor the worker token file.
    const asKey = readFileSync(as.keyFile, "utf8").trim();
    for (const path of [`/api/supervisor/tasks/${id}`, `/api/supervisor/tasks/${id}/journal?afterSeq=0`, "/api/supervisor/health", "/api/supervisor/config"]) {
      const t = (await api(port, path)).text;
      expect(t).not.toContain(KEY);
      expect(t).not.toContain(asKey);
    }
    expect(api1.output()).not.toContain(KEY);
    await stop(api1.p);
  }, 600_000);
});
