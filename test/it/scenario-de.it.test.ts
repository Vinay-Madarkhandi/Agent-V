// Scenario D (restart recovery) + E (uncertain delivery).
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, hasImplementer, lastObservation, VERSION_PLAN, write, paths, taskState } from "./setup.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { SimulatedCrash } from "../../src/supervisor.ts";
import type { Action } from "../../src/actions.ts";
import type { TaskState } from "../../src/state.ts";
import { sleep } from "../../src/util/misc.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

const planThenDelegate = (afterWorker: (pack: string) => Action) => reasoner((pack) => {
  if (mode(pack) === "Clarifying") return VERSION_PLAN(pack);
  if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Step 1: create marker files." };
  return afterWorker(pack);
});
const checkpoint: Action = { type: "ESCALATE", rationale: "test checkpoint", escalation: { reason: "test checkpoint", options: [] } };

async function nonceCount(cid: string, nonce: string): Promise<number> {
  return (await new AgentServerWorker(as.url, as.keyFile).userMessages(cid)).filter((m) => m.nonce === nonce).length;
}

describe.runIf(IT)("Scenario D: restart recovery without duplicate instructions", () => {
  it("reconstructs state after a Supervisor crash between dispatch and acknowledgement, and survives an Agent Server restart", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-d")]);
    let continued = false;
    const script = { implementer: [{ steps: [{ append: { path: "turns.log", content: "turn1\n" } }], reply: "turn 1 done" }, { steps: [{ append: { path: "turns.log", content: "turn2\n" } }], reply: "turn 2 done" }] };
    const afterWorker = (pack: string): Action => {
      if (!continued && lastObservation(pack)?.kind === "worker") { continued = true; return { type: "CONTINUE_SESSION", rationale: "next step", instruction: "Step 2." }; }
      return checkpoint;
    };
    // First process: crashes right after POSTing the first worker instruction, before acknowledging it.
    const crashing = makeSupervisor({ cfg, reasoner: planThenDelegate(afterWorker), scripts: script, faults: { crashAfterQueue: (i) => i.kind === "message" } });
    const id = await crashing.createTask({ projectId: "fixture-d", title: "Restart recovery", description: "d" });
    await crashing.run(id);
    await crashing.approve(id);
    await expect(crashing.run(id)).rejects.toBeInstanceOf(SimulatedCrash);
    // Leave a stale task lock from a "dead" process, as a real crash would.
    writeFileSync(join(paths.task(id), "lock"), JSON.stringify({ owner: "pid:999999", pid: 999999, host: hostname(), purpose: "crashed", acquiredAt: "", heartbeatAt: "" }));

    // Second process: rebuilds the task from the journal and reconciles from server state.
    const recovered = makeSupervisor({ cfg, reasoner: planThenDelegate(afterWorker), scripts: script });
    const before = JSON.parse((await import("node:fs")).readFileSync(join(paths.task(id), "task.json"), "utf8")).state as TaskState;
    const firstId = before.dispatchOrder.find((d) => before.dispatches[d].kind === "message")!;
    expect(before.dispatches[firstId].state).toBe("SUBMITTING"); // dispatch attempted, not acknowledged
    let s = await recovered.run(id);
    const d1 = s.dispatches[firstId];
    expect(d1.state).toBe("COMPLETED");
    expect(s.observations.some((o) => o.kind === "recovery")).toBe(true);
    const cid = d1.conversationId;
    expect(await nonceCount(cid, firstId)).toBe(1); // never resent

    // Agent Server restart between turns: the next instruction continues the same ACP session.
    const sid = (await new AgentServerWorker(as.url, as.keyFile).snapshot(cid)).acpSessionId;
    await as.stop("SIGTERM");
    await as.start();
    // continue from the checkpoint (an escalation): resuming puts the task back into Executing. (Phase 3: a change
    // request is a new requirement that needs a plan revision, so it is no longer the way to leave a checkpoint.)
    continued = false;
    await recovered.resume(id);
    s = await recovered.run(id);
    const msgs = s.dispatchOrder.map((x) => s.dispatches[x]).filter((d) => d.kind === "message");
    expect(msgs).toHaveLength(2);
    expect(msgs.every((d) => d.state === "COMPLETED" && d.conversationId === cid)).toBe(true);
    expect((await new AgentServerWorker(as.url, as.keyFile).snapshot(cid)).acpSessionId).toBe(sid);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(s.workspace!.path, "turns.log"), "utf8")).toBe("turn1\nturn2\n"); // each instruction executed exactly once (in the workspace)
    expect((await import("node:fs")).existsSync(join(repo, "turns.log"))).toBe(false);              // your checkout untouched
  }, 600_000);
});

describe.runIf(IT)("Scenario E: uncertain delivery is explicit and never resent", () => {
  it("an Agent Server crash mid-execution leaves the instruction UNCERTAIN; no resend, no automatic resume", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-e")]);
    const sv = makeSupervisor({
      cfg, reasoner: planThenDelegate(() => checkpoint), unreachableTimeoutMs: 120_000,
      scripts: { implementer: [{ steps: [write("partial.txt", "side effect happened\n"), { sleepMs: 20_000 }, write("finished.txt", "x")], reply: "done" }] },
    });
    const id = await sv.createTask({ projectId: "fixture-e", title: "Uncertain delivery", description: "e" });
    const ws = taskState(id).workspace!.path;
    await sv.run(id);
    await sv.approve(id);
    const running = sv.run(id);
    for (let i = 0; i < 120 && !existsSync(join(ws, "partial.txt")); i++) await sleep(250);
    expect(existsSync(join(ws, "partial.txt"))).toBe(true);
    expect(existsSync(join(repo, "partial.txt"))).toBe(false);
    await as.stop("SIGKILL"); // crash while the worker is executing the instruction
    await sleep(1500);
    await as.start();
    const s = await running;
    const d = s.dispatchOrder.map((x) => s.dispatches[x]).find((x) => x.kind === "message")!;
    expect(d.state).toBe("UNCERTAIN");
    expect(s.mode).toBe("Waiting");
    expect(s.pendingApproval?.kind).toBe("uncertain-dispatch");
    expect(s.report).toContain("Never");
    expect(existsSync(join(ws, "finished.txt"))).toBe(false);
    // A second run must not resend or resume (the server would re-prompt it).
    const again = await sv.run(id);
    expect(again.mode).toBe("Waiting");
    await sleep(3000);
    const adapter = new AgentServerWorker(as.url, as.keyFile);
    expect(await nonceCount(d.conversationId, d.id)).toBe(1);
    expect((await adapter.snapshot(d.conversationId)).executionStatus).not.toBe("running");
    expect(existsSync(join(ws, "finished.txt"))).toBe(false);
    // Human decision: abandon retires the session (the server would re-prompt the message on it).
    await sv.resolve(id, d.id, "abandon");
    const after = JSON.parse((await import("node:fs")).readFileSync(join(paths.task(id), "task.json"), "utf8")).state as TaskState;
    expect(after.dispatches[d.id].state).toBe("ABANDONED");
    // Phase 2: a retired session is "unusable" (Supervisor-retired; "detached" now means handed over to you).
    expect(after.workers.find((w) => w.conversationId === d.conversationId)?.status).toBe("unusable");
    expect(after.workers.some((w) => w.role === "implementer" && w.status === "active")).toBe(false); // never sent to again
    expect(after.mode).toBe("Executing");
  }, 600_000);
});
