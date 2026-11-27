// P5B-N3 against the REAL Agent Server (fake ACP worker, zero quota): after a task is cancelled, neither an external
// message to its worker conversation (e.g. typed in Canvas) nor an Agent Server restart and conversation reload can
// make its worker execute again. The conversation itself (its transcript) is preserved, not deleted.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, hasImplementer, VERSION_PLAN, write, taskState } from "./setup.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { workerDirs } from "../../src/worker/jail.ts";
import type { Action } from "../../src/actions.ts";
import { sleep } from "../../src/util/misc.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });
const checkpoint: Action = { type: "ESCALATE", rationale: "test checkpoint", escalation: { reason: "test checkpoint", options: [] } };
const procsFor = (spec: string) => execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(spec));

describe.runIf(IT)("P5B-N3: a cancelled task's worker cannot be revived through its conversation", () => {
  it("an external message, and an Agent Server restart followed by one, never restart execution; the transcript is kept", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-r")]);
    const r = reasoner((pack) => (mode(pack) === "Clarifying" ? VERSION_PLAN(pack) : !hasImplementer(pack) ? { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Step one." } : checkpoint));
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [{ steps: [write("first.txt", "1")], reply: "step one" }, { steps: [write("revived.txt", "must never exist")], reply: "revived" }, { steps: [write("revived.txt", "must never exist")], reply: "revived" }] } });
    const id = await sv.createTask({ projectId: "fixture-r", title: "Retire", description: "r" });
    await sv.run(id);
    await sv.approve(id);
    await sv.run(id);
    const s0 = taskState(id);
    const w = s0.workers.find((x) => x.role === "implementer")!;
    const ws = s0.workspace!.path;
    expect(existsSync(join(ws, "first.txt"))).toBe(true);
    await sv.cancel(id);
    const runDir = workerDirs(w.workerDir.split("/").pop()!).runDir;
    expect(existsSync(join(runDir, "retired.json"))).toBe(true);
    const spec = join(runDir, "spec.json");
    for (let t = 0; t < 50 && procsFor(spec).length; t++) await sleep(100);
    expect(procsFor(spec)).toEqual([]); // the relay is gone, not only the agent
    const { ConversationClient } = await import("@openhands/typescript-client/clients");
    const client = () => new ConversationClient({ host: as.url, apiKey: readFileSync(as.keyFile, "utf8").trim() });
    const external = async () => {
      await client().sendEvent(w.conversationId, { role: "user", content: [{ type: "text", text: "(typed in Canvas) continue please" }] }, { run: true }).catch(() => undefined);
      await sleep(8000);
      expect(existsSync(join(ws, "revived.txt"))).toBe(false); // no agent turn ran
      expect(procsFor(spec)).toEqual([]);                       // no relay or agent stayed up
    };
    await external();
    await as.stop("SIGTERM");
    await as.start();
    await external();                                           // after restart and conversation reload
    const snap = await new AgentServerWorker(as.url, as.keyFile).snapshot(w.conversationId);
    expect(snap.exists).toBe(true);                             // transcript preserved (never deleted)
    expect(taskState(id).mode).toBe("Cancelled");
  }, 600_000);
});
