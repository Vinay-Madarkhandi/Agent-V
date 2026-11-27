// Worker path through the REAL Agent Server + launcher + Seatbelt jail, driven by the fake ACP agent.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { IT, startAgentServer, makeGitRepo, FAKE_AGENT, type AgentServerHandle } from "./harness.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { prepareWorker, sweepWorker } from "../../src/worker/jail.ts";
import { SeatbeltSandbox } from "../../src/sandbox/sandbox.ts";
import { EgressProxy } from "../../src/sandbox/egress-proxy.ts";
import { classify } from "../../src/worker/reconcile.ts";
import { listProcs } from "../../src/worker/launcher.ts";
import { sleep } from "../../src/util/misc.ts";
import type { DispatchIntent } from "../../src/state.ts";

let as: AgentServerHandle;
let proxy: EgressProxy;
let proxyPort: number;

beforeAll(async () => {
  if (!IT) return;
  process.env.SUPERVISOR_HOME = mkdtempSync(join(tmpdir(), "sv-home-it-"));
  as = await startAgentServer();
  proxy = new EgressProxy([], join(process.env.SUPERVISOR_HOME, "egress.jsonl"));
  proxyPort = await proxy.listen(0);
}, 180_000);
afterAll(async () => { if (IT) { await proxy?.close(); await as?.stop(); } });

const intent = (nonce: string, conversationId: string): DispatchIntent => ({ id: nonce, nonce, conversationId, role: "implementer", kind: "message", text: "", state: "SUBMITTING", createdAt: "", updatedAt: "" });

async function until(adapter: AgentServerWorker, cid: string, nonce: string, known: string[], states: string[], ms = 90_000) {
  const t = Date.now();
  let c;
  while (Date.now() - t < ms) {
    c = classify(intent(nonce, cid), await adapter.snapshot(cid, { nonce }, known));
    if (states.includes(c.state)) return c;
    await sleep(500);
  }
  return c;
}

describe.runIf(IT)("ACP relay replays session configuration after a transparent reload", () => {
  it("re-applies the Agent Server's session/set_mode after quiesce + respawn (claude-code provider path)", async () => {
    const repo = makeGitRepo({ "README.md": "# y\n" });
    const cid = randomUUID();
    const w = prepareWorker(new SeatbeltSandbox(), {
      workerId: `w-${cid.slice(0, 8)}`, engine: "fake", repo, readOnly: false, inner: [process.execPath, FAKE_AGENT], proxyPort, mavenReadOnlyTail: false,
      // Report the Claude adapter's agent name so the Agent Server applies its provider defaults (set_mode bypassPermissions).
      extraEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ turns: [{ steps: [], reply: "one" }, { steps: [], reply: "two" }] }), FAKE_ACP_AGENT_NAME: "@agentclientprotocol/claude-agent-acp" }, extraReadable: [dirname(FAKE_AGENT)],
    });
    const adapter = new AgentServerWorker(as.url, as.keyFile);
    await adapter.create({ conversationId: cid, acpServer: "claude-code", acpCommand: w.acpCommand, cwd: repo, tags: { svtask: "it2", svrole: "implementer" }, title: "relay config replay" });
    await adapter.queue(cid, "one [sv:r1]");
    await adapter.run(cid);
    expect((await until(adapter, cid, "r1", ["r1"], ["COMPLETED", "FAILED", "UNCERTAIN"]))?.state).toBe("COMPLETED");
    const log = () => readFileSync(join(w.workerDir, "home", "fake-acp.log"), "utf8");
    const modesBefore = (log().match(/config session\/set_mode/g) ?? []).length;
    expect(modesBefore).toBeGreaterThanOrEqual(1); // the Agent Server sets bypassPermissions for claude-code
    await sweepWorker(w.workerId, repo);
    await adapter.queue(cid, "two [sv:r2]");
    await adapter.run(cid);
    expect((await until(adapter, cid, "r2", ["r1", "r2"], ["COMPLETED", "FAILED", "UNCERTAIN"]))?.state).toBe("COMPLETED");
    expect((log().match(/config session\/set_mode/g) ?? []).length).toBeGreaterThan(modesBefore); // replayed by the relay
    expect(log()).toMatch(/load fake-/); // same session reloaded, not a new one
  }, 180_000);
});

describe.runIf(IT)("worker adapter through Agent Server + jail (fake ACP agent)", () => {
  it("keeps one logical session across instructions, tracks and sweeps background processes", async () => {
    const repo = makeGitRepo({ "README.md": "# x\n" });
    const cid = randomUUID();
    const script = {
      turns: [
        { steps: [{ write: { path: "a.txt", content: "one\n" } }], reply: "wrote a" },
        { steps: [{ append: { path: "a.txt", content: "two\n" } }, { background: "sleep 2; echo late >> late.txt; sleep 120" }], reply: "appended; started background job" },
      ],
    };
    const w = prepareWorker(new SeatbeltSandbox(), {
      workerId: `w-${cid.slice(0, 8)}`, engine: "fake", repo, readOnly: false, inner: [process.execPath, FAKE_AGENT], proxyPort, mavenReadOnlyTail: false,
      extraEnv: { FAKE_ACP_SCRIPT: JSON.stringify(script) }, extraReadable: [dirname(FAKE_AGENT)],
    });
    const adapter = new AgentServerWorker(as.url, as.keyFile);
    await adapter.create({ conversationId: cid, acpServer: "custom", acpCommand: w.acpCommand, cwd: repo, tags: { svtask: "it1", svrole: "implementer" }, title: "[SUPERVISED it1] test" });

    await adapter.queue(cid, "first instruction [sv:n1]");
    expect((await adapter.snapshot(cid, { nonce: "n1" }, ["n1"])).message).toBeDefined(); // persisted, not run
    await adapter.run(cid);
    const c1 = await until(adapter, cid, "n1", ["n1"], ["COMPLETED", "FAILED", "UNCERTAIN"]);
    if (c1?.state !== "COMPLETED") console.log("c1:", JSON.stringify(c1), readFileSync(join(w.runDir, "procs.jsonl"), "utf8").slice(0, 1500));
    expect(c1?.state).toBe("COMPLETED");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one\n");
    const s1 = await adapter.snapshot(cid);

    await adapter.queue(cid, "second instruction [sv:n2]");
    await adapter.run(cid);
    const c2 = await until(adapter, cid, "n2", ["n1", "n2"], ["COMPLETED", "FAILED", "UNCERTAIN"]);
    expect(c2?.state).toBe("COMPLETED");
    const s2 = await adapter.snapshot(cid);
    expect(s2.acpSessionId).toBe(s1.acpSessionId); // same logical session

    // The turn finished, but the background job is alive and will modify the repo.
    await sleep(3000);
    expect(existsSync(join(repo, "late.txt"))).toBe(true);
    const tracked = readFileSync(join(w.runDir, "procs.jsonl"), "utf8");
    expect(tracked).toContain("sleep 120");
    const sweep = await sweepWorker(w.workerId, repo);
    expect(sweep.killed.some((p) => p.command.includes("sleep"))).toBe(true);
    expect(sweep.survivors).toEqual([]);
    expect(listProcs().some((p) => p.command.includes("sleep 120"))).toBe(false);

    // After the sweep killed the ACP process too, the next instruction must still reach the same session.
    await adapter.queue(cid, "third instruction after sweep [sv:n3]");
    await adapter.run(cid);
    const c3 = await until(adapter, cid, "n3", ["n1", "n2", "n3"], ["COMPLETED", "FAILED", "UNCERTAIN"], 60_000);
    const s3 = await adapter.snapshot(cid);
    // Record the actual behaviour for the docs (asserted below once known).
    console.log("after-sweep:", JSON.stringify({ state: c3?.state, reason: c3?.reason, status: s3.executionStatus, session: s3.acpSessionId === s1.acpSessionId }));
    expect(c3?.state).toBe("COMPLETED");
    expect(s3.acpSessionId).toBe(s1.acpSessionId);
  }, 240_000);
});
