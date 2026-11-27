// Supervisor dashboard API (Slice 1, read-only). Deterministic: a disposable SUPERVISOR_HOME with journals written
// by the Supervisor's own Journal class; no model, no Agent Server.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { Server } from "node:http";
import { Journal } from "../src/journal.ts";
import { reduce, emptyTask, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { defaultConfig, paths, saveConfig, DEFAULT_BUDGETS } from "../src/config.ts";
import { createSupervisorApi, listenLoopback } from "../src/api/server.ts";

const KEY = "k".repeat(64);
const TOKEN = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghij";
const TOKEN_FILE_CONTENT = "WORKER-TOKEN-FILE-CONTENT-NEVER-SHOWN";
let home: string;
let server: Server;
let port: number;

const PLAN = { version: 1, approach: "controller and service", steps: ["add endpoint"], criteria: [{ id: "AC1", text: "GET /api/x returns 200", evidenceType: "test", requirementIds: ["R1"], revision: 1 }], touchSet: ["src/**"], risks: [], alternatives: [], memoryCited: [], status: "draft" };
function makeTask(id: string, events: [string, object][]): string {
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load();
  j.append("task.created", { id, projectId: "p1", title: `Task ${id}`, description: `Do it. Never print ${TOKEN}.`, constraints: [], budgets: { ...DEFAULT_BUDGETS } });
  j.append("requirement.recorded", { id: "R1", text: "Add an endpoint", source: "task" });
  for (const [t, d] of events) j.append(t, d);
  return join(paths.task(id), "journal.jsonl");
}

function get(path: string, headers: Record<string, string> = { "X-Session-API-Key": KEY }, method = "GET"): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let body: any; try { body = JSON.parse(text); } catch { body = undefined; } resolve({ status: res.statusCode ?? 0, body, text }); });
    });
    r.on("error", reject);
    r.end();
  });
}
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "sv-api-"));
  process.env.SUPERVISOR_HOME = home;
  const cfg = defaultConfig();
  cfg.agentServer = { url: "http://127.0.0.1:1", apiKeyFile: join(home, "secrets", "as-key") };
  cfg.claude.oauthTokenFile = join(home, "secrets", "claude-oauth-token");
  cfg.projects = [{ id: "p1", path: "/tmp/p1", kind: "fixture", verify: [{ id: "verify1", argv: ["mvn", "test"], timeoutMs: 1000 }], egress: [], forbiddenPaths: ["pom.xml"], testGlobs: ["src/test/**"], mavenReadOnlyTail: false }];
  saveConfig(cfg);
  mkdirSync(join(home, "secrets"), { recursive: true });
  writeFileSync(cfg.claude.oauthTokenFile, TOKEN_FILE_CONTENT, { mode: 0o600 });
  writeFileSync(cfg.agentServer.apiKeyFile, KEY, { mode: 0o600 });
  makeTask("t-awaitplan01", [["plan.proposed", { plan: PLAN }], ["approval.requested", { kind: "plan", ref: "plan-v1" }], ["mode.changed", { mode: "AwaitingApproval", reason: "plan v1 awaits the engineer's approval" }]]);
  makeTask("t-question001", [["questions.asked", { questions: [{ id: "q1", text: "Which text?" }] }], ["mode.changed", { mode: "Waiting", wait: "questions", reason: "questions for the engineer" }]]);
  makeTask("t-donetask001", [["mode.changed", { mode: "Done", reason: "accepted" }]]);
  server = createSupervisorApi({ key: () => KEY, probeAgentServer: async () => ({ reachable: false }), log: () => undefined });
  port = await listenLoopback(server, 0);
});
afterAll(() => { server?.close(); delete process.env.SUPERVISOR_HOME; });

describe("Supervisor dashboard API: exposure and authentication", () => {
  it("requires the session key (constant-time) and refuses everything else", async () => {
    expect((await get("/api/supervisor/tasks", {})).status).toBe(401);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": "wrong" })).status).toBe(401);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY.slice(1) + "x" })).status).toBe(401);
    expect((await get("/api/supervisor/tasks")).status).toBe(200);
  });

  it("refuses non-loopback Host (DNS rebinding), a forwarded remote client, and foreign or opaque origins", async () => {
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, Host: "evil.example:8000" })).status).toBe(403);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, Host: "192.168.1.20:8000" })).status).toBe(403);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, "X-Forwarded-For": "10.0.0.5" })).status).toBe(403);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, "X-Forwarded-For": "127.0.0.1, 10.0.0.5" })).status).toBe(403);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, Origin: "http://evil.example" })).status).toBe(403);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, Origin: "null" })).status).toBe(403);
    expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY, Origin: "http://127.0.0.1:8000", "X-Forwarded-For": "127.0.0.1" })).status).toBe(200);
  });

  it("is read-only: every non-GET method is refused, even with the key; no CORS headers are sent", async () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect((await get("/api/supervisor/tasks", { "X-Session-API-Key": KEY }, m)).status, m).toBe(405);
    const r = await new Promise<Record<string, unknown>>((resolve) => request({ host: "127.0.0.1", port, path: "/api/supervisor/tasks", headers: { Host: `127.0.0.1:${port}`, "X-Session-API-Key": KEY } }, (res) => { res.resume(); resolve(res.headers); }).end());
    expect(r["access-control-allow-origin"]).toBeUndefined();
    expect(r["cache-control"]).toBe("no-store");
  });

  it("refuses to start without a key or on a non-loopback address", async () => {
    const s = createSupervisorApi({ key: () => undefined, log: () => undefined });
    const p = await listenLoopback(s, 0);
    const prev = port; port = p;
    expect((await get("/api/supervisor/tasks")).status).toBe(503);
    port = prev; s.close();
    await expect(listenLoopback(createSupervisorApi({ key: () => KEY }), 0, "0.0.0.0")).rejects.toThrow(/loopback only/);
  });
});

describe("Supervisor dashboard API: reconstruction from the journal", () => {
  it("lists every task with its state group and what it awaits", async () => {
    const r = await get("/api/supervisor/tasks");
    const by = Object.fromEntries(r.body.tasks.map((t: any) => [t.id, t]));
    expect(by["t-awaitplan01"]).toMatchObject({ mode: "AwaitingApproval", group: "awaiting", awaiting: { kind: "plan-approval", ref: "plan-v1" }, lastSeq: 5, integrity: { status: "ok" } });
    expect(by["t-question001"]).toMatchObject({ group: "awaiting", awaiting: { kind: "questions", count: 1 } });
    expect(by["t-donetask001"]).toMatchObject({ mode: "Done", group: "done" });
  });

  it("returns the task's requirements, plan and criteria; restarting the API yields the identical state", async () => {
    const a = await get("/api/supervisor/tasks/t-awaitplan01");
    expect(a.body.state.requirements[0]).toMatchObject({ id: "R1", source: "task" });
    expect(a.body.state.plan.criteria[0]).toMatchObject({ id: "AC1", evidenceType: "test" });
    server.close();
    server = createSupervisorApi({ key: () => KEY, probeAgentServer: async () => ({ reachable: false }), log: () => undefined });
    port = await listenLoopback(server, 0);
    const b = await get("/api/supervisor/tasks/t-awaitplan01");
    expect({ ...b.body, metrics: undefined }).toEqual({ ...a.body, metrics: undefined });
    expect((await get("/api/supervisor/tasks/t-nosuchtask1")).status).toBe(404);
    expect((await get("/api/supervisor/tasks/..%2F..%2Fetc")).status).toBe(404);
  });

  it("incremental journal sync never duplicates or omits a record, and several observers see the same thing", async () => {
    const file = makeTask("t-incremental", []);
    const seen: number[] = [];
    let cursor = 0;
    const poll = async () => {
      const r = await get(`/api/supervisor/tasks/t-incremental/journal?afterSeq=${cursor}&limit=2`);
      for (const e of r.body.entries) seen.push(e.seq);
      if (r.body.entries.length) cursor = r.body.entries.at(-1).seq;
      return r.body;
    };
    const first = await poll();
    expect(first.hasMore).toBe(false);
    const j = new Journal<TaskState>(paths.task("t-incremental"), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    for (let i = 0; i < 5; i++) j.append("observation", { kind: "worker", summary: `step ${i}` });
    while ((await poll()).hasMore) { /* page through */ }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);              // contiguous: no duplicate, no omission
    const tabs = await Promise.all([1, 2, 3].map(() => get("/api/supervisor/tasks/t-incremental/journal?afterSeq=0")));
    for (const t of tabs) expect(t.body.entries.map((e: any) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const ch = await get("/api/supervisor/changes");
    expect(ch.body.tasks.find((t: any) => t.id === "t-incremental").size).toBe(readFileSync(file).length);
  });

  it("tolerates an incomplete trailing write without modifying the journal, and reports it", async () => {
    const file = makeTask("t-torntail01", [["observation", { kind: "worker", summary: "complete" }]]);
    appendFileSync(file, '{"seq":4,"ts":"2026-11-25T00:00:00Z","type":"obs');   // a writer mid-append
    const before = sha(file);
    const r = await get("/api/supervisor/tasks/t-torntail01/journal?afterSeq=0");
    expect(r.body.entries.map((e: any) => e.seq)).toEqual([1, 2, 3]);
    expect(r.body.integrity.status).toBe("torn-tail");
    expect((await get("/api/supervisor/tasks/t-torntail01")).body.summary.integrity.status).toBe("torn-tail");
    expect(sha(file)).toBe(before);                                                    // never repaired by a read
  });

  it("reports a corrupted journal instead of ignoring it, without modifying it; other tasks stay visible", async () => {
    const file = makeTask("t-corrupt0001", [["observation", { kind: "worker", summary: "x" }]]);
    const lines = readFileSync(file, "utf8").split("\n");
    lines[1] = lines[1].replace('"Add an endpoint"', '"Tampered text"');               // checksum no longer matches
    writeFileSync(file, lines.join("\n"));
    const before = sha(file);
    const list = await get("/api/supervisor/tasks");
    const c = list.body.tasks.find((t: any) => t.id === "t-corrupt0001");
    expect(c.integrity).toMatchObject({ status: "corrupt", line: 2 });
    expect(list.body.tasks.find((t: any) => t.id === "t-awaitplan01").integrity.status).toBe("ok");
    expect((await get("/api/supervisor/tasks/t-corrupt0001")).body.summary.integrity.status).toBe("corrupt");
    expect(sha(file)).toBe(before);
  });
});

describe("Supervisor dashboard API: no credentials or secrets leave it", () => {
  it("redacts secret-looking text and never returns the session key, the worker token or their files", async () => {
    const bodies = await Promise.all(["/api/supervisor/tasks", "/api/supervisor/tasks/t-awaitplan01", "/api/supervisor/tasks/t-awaitplan01/journal?afterSeq=0", "/api/supervisor/config", "/api/supervisor/projects", "/api/supervisor/health", "/api/supervisor/changes"].map((p) => get(p)));
    for (const b of bodies) {
      expect(b.status).toBe(200);
      expect(b.text).not.toContain(TOKEN);
      expect(b.text).not.toContain(KEY);
      expect(b.text).not.toContain(TOKEN_FILE_CONTENT);
    }
    expect(bodies[1].text).toContain("[REDACTED]");
    expect(bodies[3].body.claude.workerToken).toEqual({ present: true, mode: "600" });
  });
});

describe("the serve CLI command", () => {
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  it("refuses to start without a key, and never prints the key when it runs", async () => {
    const noKey = spawn(process.execPath, ["--no-warnings", cli, "serve", "--port", "0"], { env: { ...process.env, SUPERVISOR_HOME: home, OH_SUPERVISOR_API_KEY: "" } });
    let errText = "";
    noKey.stderr.on("data", (d) => (errText += d));
    expect(await new Promise((r) => noKey.on("exit", r))).toBe(2);
    expect(errText).toMatch(/session key/);
    const p = spawn(process.execPath, ["--no-warnings", cli, "serve", "--port", "0"], { env: { ...process.env, SUPERVISOR_HOME: home, OH_SUPERVISOR_API_KEY: KEY } });
    let outText = "";
    p.stdout.on("data", (d) => (outText += d));
    p.stderr.on("data", (d) => (outText += d));
    for (let i = 0; i < 100 && !/listening on/.test(outText); i++) await new Promise((r) => setTimeout(r, 100));
    const m = /127\.0\.0\.1:(\d+)/.exec(outText);
    expect(m).toBeTruthy();
    const prev = port; port = Number(m![1]);
    expect((await get("/api/supervisor/health")).body).toMatchObject({ ok: true, readOnly: true });
    port = prev;
    p.kill("SIGTERM");
    await new Promise((r) => p.on("exit", r));
    expect(outText).not.toContain(KEY);
  }, 30_000);
});
