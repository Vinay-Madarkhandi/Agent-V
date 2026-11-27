// L9/L10 through the REAL Agent Server + launcher + Seatbelt jail (fake ACP agent: zero quota):
// fresh workers start from ONE shared, sealed adapter; adapter or startup failures are escalated
// deterministically instead of being retried by the Reasoner.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { IT, startAgentServer, FAKE_AGENT, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, reasoner, mode, paths } from "./setup.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { prepareWorker, sweepWorker, workerDirs } from "../../src/worker/jail.ts";
import { SeatbeltSandbox } from "../../src/sandbox/sandbox.ts";
import { EgressProxy } from "../../src/sandbox/egress-proxy.ts";
import { classify } from "../../src/worker/reconcile.ts";
import { sealAdapter, type AdapterSpec } from "../../src/worker/adapter.ts";
import { MemoryStore } from "../../src/memory.ts";
import { Supervisor, type EngineSpec } from "../../src/supervisor.ts";
import type { FixtureReasoner } from "../../src/reasoner.ts";
import type { SupervisorConfig } from "../../src/config.ts";
import { sleep } from "../../src/util/misc.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

// Not under node_modules/: Node only strips TypeScript types outside it (the real adapter is plain JS).
const ENTRY = "lib/fake-acp/agent.ts";

/** Provision the fake ACP agent the way the real adapter is provisioned: once, sealed read-only. */
function sharedAdapter(): { dir: string; spec: AdapterSpec } {
  const root = mkdtempSync("/tmp/sv-shared-adapter-");
  const lockDir = join(root, "lock");
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
  const dir = join(root, "installed");
  mkdirSync(join(dir, "lib", "fake-acp"), { recursive: true });
  cpSync(FAKE_AGENT, join(dir, ENTRY));
  const spec: AdapterSpec = { name: "fake-acp", version: "1.0.0", lockDir, entry: ENTRY };
  sealAdapter(dir, spec);
  return { dir, spec };
}

function supervisorWith(cfg: SupervisorConfig, r: FixtureReasoner, engine: EngineSpec): Supervisor {
  return new Supervisor({
    cfg, reasoner: r, sandbox: new SeatbeltSandbox(), adapter: new AgentServerWorker(cfg.agentServer.url, cfg.agentServer.apiKeyFile),
    memory: new MemoryStore(paths.memory()), engines: { [engine.name]: engine }, defaultEngine: engine.name, pollMs: 400,
  });
}

const investigateForever = () => reasoner(() => ({ type: "INVESTIGATE", rationale: "need facts", investigateQuestion: "Where is app.version defined?" }));

describe.runIf(IT)("L9: shared pre-provisioned adapter", () => {
  it("starts several fresh workers from one sealed adapter, with no per-worker download", async () => {
    freshHome();
    const repo = fixtureRepo();
    const a = sharedAdapter();
    const proxy = new EgressProxy([], join(paths.run(), "egress-it.jsonl"));
    const port = await proxy.listen(0);
    const adapter = new AgentServerWorker(as.url, as.keyFile);
    try {
      for (const n of [1, 2]) {
        const cid = randomUUID();
        const w = prepareWorker(new SeatbeltSandbox(), {
          workerId: `w-${cid.slice(0, 8)}`, engine: "fake", repo, readOnly: true, inner: [process.execPath, join(a.dir, ENTRY)], proxyPort: port, mavenReadOnlyTail: false,
          adapter: { dir: a.dir, spec: a.spec }, extraEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ turns: [{ steps: [], reply: `worker ${n} up` }] }) },
        });
        await adapter.create({ conversationId: cid, acpServer: "custom", acpCommand: w.acpCommand, cwd: repo, tags: { svtask: "itl9", svrole: "reviewer" }, title: `shared adapter ${n}` });
        await adapter.queue(cid, `hello [sv:n${n}]`);
        await adapter.run(cid);
        let state = "";
        for (let t = Date.now(); Date.now() - t < 60_000 && !["COMPLETED", "FAILED", "UNCERTAIN"].includes(state); await sleep(500)) {
          state = classify({ id: `n${n}`, nonce: `n${n}`, conversationId: cid, role: "reviewer", kind: "message", text: "", state: "SUBMITTING", createdAt: "", updatedAt: "" }, await adapter.snapshot(cid, { nonce: `n${n}` }, [`n${n}`])).state;
        }
        expect(state).toBe("COMPLETED");
        const procs = readFileSync(join(w.runDir, "procs.jsonl"), "utf8");
        expect(procs).toContain(join(a.dir, ENTRY));
        expect(procs).not.toMatch(/\bnpx\b|npm-cache\/_npx/);
        expect(readdirSync(workerDirs(w.workerId).npm)).toEqual([]); // nothing downloaded into the worker
        await sweepWorker(w.workerId, repo);
      }
    } finally {
      await proxy.close();
    }
  }, 240_000);
});

describe.runIf(IT)("L10: deterministic escalation of infrastructure failures", () => {
  it("a corrupted adapter stops the task before any worker is created (one Reasoner call, no retries)", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-l9")]);
    const a = sharedAdapter();
    chmodSync(a.dir, 0o755);
    writeFileSync(join(a.dir, "injected.js"), "x");
    const r = investigateForever();
    const sv = supervisorWith(cfg, r, { name: "fake", acpServer: "custom", inner: [process.execPath, join(a.dir, ENTRY)], egress: [], adapter: { dir: a.dir, spec: a.spec } });
    const id = await sv.createTask({ projectId: "fixture-l9", title: "Add a version endpoint", description: "GET /api/version" });
    const s = await sv.run(id);
    expect(s.mode).toBe("Waiting");
    expect(s.modeReason).toContain("ADAPTER_CORRUPT");
    expect(r.calls).toHaveLength(1);
    expect(s.workers).toHaveLength(0);
    expect(s.report).toContain("**Recovery:**");
  }, 120_000);

  it("repeated worker startup failures with one root cause trip the circuit breaker instead of more Reasoner calls", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-l10")]);
    const r = investigateForever();
    // The agent process dies on start: every worker fails before any tool activity, for the same reason.
    const sv = supervisorWith(cfg, r, { name: "fake", acpServer: "custom", inner: [process.execPath, "-e", "process.exit(3)"], egress: [] });
    const id = await sv.createTask({ projectId: "fixture-l10", title: "Add a version endpoint", description: "GET /api/version" });
    const s = await sv.run(id, { maxIterations: 10 });
    expect(s.mode).toBe("Waiting");
    expect(s.modeReason).toContain("worker circuit breaker");
    expect(r.calls).toHaveLength(2); // two failed investigations, then the breaker; no third Reasoner call
    expect(s.used.readOnlyWorkerRuns).toBe(2);
    expect(s.report).toContain("**Underlying cause:** 2 consecutive worker turn(s)");
    // The engineer's resume is the only thing that resets the breaker.
    await sv.resume(id);
    expect(mode(`mode=${(await sv.run(id, { maxIterations: 0 })).mode}`)).toBe("Clarifying");
  }, 600_000);
});
