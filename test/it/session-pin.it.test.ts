// P5B-N8 against the REAL Agent Server (fake ACP agent, zero quota): when an evicted or reloaded conversation's ACP
// session can no longer be loaded, the Agent SDK falls back to a fresh session. The relay refuses that replacement,
// so the Supervisor's instruction never executes in a session that lost the worker's context, and it is not retried.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, hasImplementer, VERSION_PLAN, write, taskState } from "./setup.ts";
import { workerDirs } from "../../src/worker/jail.ts";
import type { Action } from "../../src/actions.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });
const checkpoint: Action = { type: "ESCALATE", rationale: "test checkpoint", escalation: { reason: "test checkpoint", options: [] } };

describe.runIf(IT)("P5B-N8: an ACP session that cannot be reloaded is never silently replaced", () => {
  it("after an Agent Server restart with an unloadable session, the next instruction does not run in a fresh session and is not retried", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-pin")]);
    let n = 0;
    const r = reasoner((pack) => {
      if (mode(pack) === "Clarifying") return VERSION_PLAN(pack);
      if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Step one." };
      return ++n === 1 ? { type: "CONTINUE_SESSION", rationale: "next", instruction: "Step two." } : checkpoint;
    });
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [{ steps: [write("first.txt", "1")], reply: "step one" }, { steps: [write("second.txt", "must not exist")], reply: "step two" }, { steps: [write("second.txt", "must not exist")], reply: "again" }] } });
    const id = await sv.createTask({ projectId: "fixture-pin", title: "Pin", description: "p" });
    await sv.run(id);
    await sv.approve(id);
    await sv.run(id, { maxIterations: 1 });                         // DELEGATE: turn 1 in session S
    const s0 = taskState(id);
    const ws = s0.workspace!.path;
    const w = s0.workers.find((x) => x.role === "implementer")!;
    const d = workerDirs(w.workerDir.split("/").pop()!);
    expect(existsSync(join(ws, "first.txt"))).toBe(true);
    const sessionLog = () => (existsSync(join(d.home, "fake-acp.log")) ? readFileSync(join(d.home, "fake-acp.log"), "utf8") : "");
    expect(sessionLog().match(/ new /g)?.length).toBe(1);
    await as.stop("SIGTERM");                                       // the conversation will be reloaded from disk
    await as.start();
    writeFileSync(join(d.home, ".fake-fail-load"), "x");            // ... and its ACP session can no longer be loaded
    const launches = s0.used.workerLaunches;
    await sv.run(id, { maxIterations: 1 });                         // CONTINUE_SESSION "Step two."
    expect(sessionLog()).toMatch(/load-failed/);                    // the SDK did try to resume the session
    expect(sessionLog().match(/ new /g)?.length).toBe(1);           // no fresh session was created in the agent
    // Unguarded (observed before the fix), the SDK created a fresh session and PROMPTED the instruction into it.
    const prompts = sessionLog().split("\n").filter((l) => / prompt session=/.test(l));
    expect(prompts).toHaveLength(1);                                  // only turn 1, in the original session
    expect(prompts[0]).toMatch(/turn=0/);
    expect(existsSync(join(ws, "second.txt"))).toBe(false);          // the instruction never executed
    const s1 = taskState(id);
    expect(s1.used.workerLaunches).toBe(launches);                  // no new worker allocation
    const dispatch = Object.values(s1.dispatches).filter((x) => x.kind === "message" && x.conversationId === w.conversationId).at(-1)!;
    expect(dispatch.state).toBe("FAILED");
    expect(`${dispatch.result?.errorCode} ${dispatch.result?.detail}`).toContain("WORKER_SESSION_REPLACEMENT_REFUSED");
    expect(s1.observations.some((o) => /not retried/.test(o.summary))).toBe(true);
  }, 600_000);
});
