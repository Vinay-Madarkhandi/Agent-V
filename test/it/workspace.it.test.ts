// Structural workspace isolation through the REAL Agent Server + launcher + jail (fake worker, zero quota).
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, config, makeSupervisor, reasoner, mode, hasImplementer, REVIEW_OK, write, taskState, type FakeTurn } from "./setup.ts";
import { SimulatedCrash, type Supervisor } from "../../src/supervisor.ts";
import type { Action } from "../../src/actions.ts";
import type { ProjectConfig } from "../../src/config.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

function origin(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-wsit-"));
  const files: Record<string, string> = { "README.md": "hello\n", "old.txt": "obsolete\n", "keep.txt": "keep\n", ".gitignore": "target/\n.env\n" };
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  writeFileSync(join(dir, ".env"), "SECRET=local-only\n");
  return dir;
}
const head = (repo: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const project = (path: string, id: string): ProjectConfig => ({
  id, path, kind: "fixture", egress: [], forbiddenPaths: [], testGlobs: [], mavenReadOnlyTail: false, jvmAttach: false,
  verify: [{ id: "check", argv: ["/bin/sh", "-c", "test -f added.txt && test ! -e old.txt && grep -q changed README.md"], timeoutMs: 60_000 }],
});
const PLAN: Action = {
  type: "PROPOSE_PLAN", rationale: "clear",
  plan: {
    approach: "Add added.txt, change README, remove old.txt.", steps: ["edit"], touchSet: ["*.txt", "*.md"], risks: [], alternatives: [], memoryCited: [], memoryNotApplied: [],
    criteria: [{ id: "AC1", text: "check passes", evidenceType: "command", requirementIds: ["R1"] }, { id: "AC2", text: "README changed, added.txt added, old.txt removed", evidenceType: "diff", requirementIds: ["R1"] }],
    facts: [], assumptions: [], configReferences: [], unresolvedDecisions: [],
    proposedChanges: [{ path: "added.txt", action: "create", reason: "new file" }, { path: "README.md", action: "modify", reason: "change" }, { path: "old.txt", action: "delete", reason: "remove" }],
  },
};
const COMPLETE: Action = { type: "COMPLETE", rationale: "verified", criteria: [{ id: "AC1", status: "met", evidenceRefs: [] }, { id: "AC2", status: "met", evidenceRefs: [] }] };
const IMPL: FakeTurn = { steps: [write("added.txt", "new\n"), write("README.md", "hello changed\n"), { remove: "old.txt" }, write("target/out.bin", "build output\n")], reply: "done" };
const flow = reasoner((pack) => (mode(pack) === "Clarifying" ? PLAN : !hasImplementer(pack) ? { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Implement." } : COMPLETE));

async function readyForReview(id: string, faults?: Parameters<typeof makeSupervisor>[0]["faults"]): Promise<{ o: string; sv: (f?: typeof faults) => Supervisor; task: string; sha: string; ws: string }> {
  freshHome();
  const o = origin();
  const cfg = config(as, [project(o, id)]);
  const sv = (f?: typeof faults) => makeSupervisor({ cfg, reasoner: flow, scripts: { implementer: [IMPL], reviewer: [REVIEW_OK] }, faults: f });
  const s0 = sv(faults);
  const task = await s0.createTask({ projectId: id, title: "Edit files", description: "add, modify, delete" });
  expect((await s0.run(task)).mode).toBe("AwaitingApproval");
  await s0.approve(task);
  const s = await s0.run(task);
  expect(s.mode).toBe("ReadyForReview");
  const ev = s.verifications.at(-1)!;
  return { o, sv, task, sha: ev.candidate!.artifactSha, ws: s.workspace!.path };
}

describe.runIf(IT)("workspace isolation: implementation never touches your checkout until you approve the exact artifact", () => {
  it("full flow: isolated work, exact artifact, hash-bound approval, inspected delivery, no duplicates, cleanup", async () => {
    const { o, sv, task, sha, ws } = await readyForReview("wsa");
    // Your checkout is untouched while the task runs; the work and its build output live in the workspace.
    expect(readFileSync(join(o, "README.md"), "utf8")).toBe("hello\n");
    expect(existsSync(join(o, "added.txt"))).toBe(false);
    expect(existsSync(join(o, "target"))).toBe(false);
    expect(existsSync(join(ws, "added.txt")) && existsSync(join(ws, "target/out.bin"))).toBe(true);
    // The artifact is the complete change and nothing else.
    const s = taskState(task);
    const patch = readFileSync(s.verifications.at(-1)!.candidate!.patchFile, "utf8");
    expect(patch).toMatch(/added\.txt/);
    expect(patch).toMatch(/deleted file mode[\s\S]*|old\.txt/);
    expect(patch).toMatch(/README\.md/);
    expect(patch).not.toMatch(/target\//);
    // Approval is bound to the exact artifact.
    const a = sv();
    await expect(a.accept(task)).rejects.toThrow(new RegExp(sha.slice(0, 12)));
    await expect(a.accept(task, { artifact: "0".repeat(64) })).rejects.toThrow(/does not match/i);
    await a.accept(task, { artifact: sha });
    // Delivered as uncommitted working-tree changes; your local files and history untouched.
    const h = head(o);
    expect(readFileSync(join(o, "README.md"), "utf8")).toBe("hello changed\n");
    expect(readFileSync(join(o, "added.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(o, "old.txt"))).toBe(false);
    expect(existsSync(join(o, "target"))).toBe(false);
    expect(readFileSync(join(o, ".env"), "utf8")).toBe("SECRET=local-only\n");
    expect(head(o)).toBe(h);
    const done = taskState(task);
    expect(done.mode).toBe("Done");
    expect(done.delivery?.state).toBe("applied");
    expect(existsSync(done.workspace!.root)).toBe(false);
    // Repeated delivery cannot duplicate changes.
    await expect(sv().accept(task, { artifact: sha })).rejects.toThrow();
    expect(readFileSync(join(o, "README.md"), "utf8")).toBe("hello changed\n");
  }, 300_000);

  it("refuses delivery when you changed the checkout during the task, and preserves your change", async () => {
    const { o, sv, task, sha } = await readyForReview("wsb");
    writeFileSync(join(o, "keep.txt"), "my own edit\n");
    await expect(sv().accept(task, { artifact: sha })).rejects.toThrow(/changed|conflict/i);
    expect(readFileSync(join(o, "keep.txt"), "utf8")).toBe("my own edit\n");
    expect(existsSync(join(o, "added.txt"))).toBe(false);
    expect(taskState(task).mode).toBe("ReadyForReview");
  }, 300_000);

  it("invalidates evidence when the delivery candidate changes after review", async () => {
    const { sv, task, sha, ws } = await readyForReview("wsc");
    writeFileSync(join(ws, "extra.txt"), "late change\n");
    await expect(sv().accept(task, { artifact: sha })).rejects.toThrow(/changed/i);
    expect(taskState(task).mode).toBe("Executing");
  }, 300_000);

  it("recovers an interrupted delivery without ever re-applying blindly", async () => {
    // Crash after the write-ahead record, before applying: your checkout is inspected, found unchanged, and you re-accept.
    const r1 = await readyForReview("wsd1");
    await expect(r1.sv({ crashDelivery: "after-started" }).accept(r1.task, { artifact: r1.sha })).rejects.toThrow(SimulatedCrash);
    expect(existsSync(join(r1.o, "added.txt"))).toBe(false);
    await expect(r1.sv().accept(r1.task, { artifact: r1.sha })).rejects.toThrow(/not applied|unchanged/i);
    await r1.sv().accept(r1.task, { artifact: r1.sha });
    expect(taskState(r1.task).mode).toBe("Done");
    expect(readFileSync(join(r1.o, "README.md"), "utf8")).toBe("hello changed\n");

    // Crash after applying, before recording success: inspection finds the expected state and finalizes (no second apply).
    const r2 = await readyForReview("wsd2");
    await expect(r2.sv({ crashDelivery: "after-apply" }).accept(r2.task, { artifact: r2.sha })).rejects.toThrow(SimulatedCrash);
    await r2.sv().accept(r2.task, { artifact: r2.sha });
    expect(taskState(r2.task).mode).toBe("Done");
    expect(readFileSync(join(r2.o, "README.md"), "utf8")).toBe("hello changed\n");

    // Partial or foreign state after an interruption is UNCERTAIN and left exactly as found.
    const r3 = await readyForReview("wsd3");
    await expect(r3.sv({ crashDelivery: "after-started" }).accept(r3.task, { artifact: r3.sha })).rejects.toThrow(SimulatedCrash);
    writeFileSync(join(r3.o, "added.txt"), "half\n");
    await expect(r3.sv().accept(r3.task, { artifact: r3.sha })).rejects.toThrow(/uncertain/i);
    await expect(r3.sv().accept(r3.task, { artifact: r3.sha })).rejects.toThrow(/uncertain/i);
    expect(readFileSync(join(r3.o, "added.txt"), "utf8")).toBe("half\n");
    expect(readFileSync(join(r3.o, "README.md"), "utf8")).toBe("hello\n");
    expect(taskState(r3.task).delivery?.state).toBe("uncertain");
  }, 600_000);

  it("a cancelled task leaves your checkout untouched and its workspace removable only inside its boundary", async () => {
    freshHome();
    const o = origin();
    const cfg = config(as, [project(o, "wse")]);
    const checkpoint: Action = { type: "ESCALATE", rationale: "stop", escalation: { reason: "test checkpoint", options: [] } };
    const r = reasoner((pack) => (mode(pack) === "Clarifying" ? PLAN : !hasImplementer(pack) ? { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Implement." } : checkpoint));
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [IMPL] } });
    const task = await sv.createTask({ projectId: "wse", title: "t", description: "d" });
    await sv.run(task);
    await sv.approve(task);
    await sv.run(task);
    const ws = taskState(task).workspace!;
    expect(existsSync(join(ws.path, "added.txt"))).toBe(true);
    await sv.cancel(task);
    expect(taskState(task).mode).toBe("Cancelled");
    expect(readFileSync(join(o, "README.md"), "utf8")).toBe("hello\n");
    expect(existsSync(join(o, "added.txt"))).toBe(false);
    expect(existsSync(ws.root)).toBe(true);                       // retained for inspection
    await sv.removeWorkspace(task);
    expect(existsSync(ws.root)).toBe(false);
    expect(readFileSync(join(o, "README.md"), "utf8")).toBe("hello\n");
  }, 300_000);

  it("keeps the same workspace and implementation session across a Supervisor restart and a correction", async () => {
    freshHome();
    const o = origin();
    const cfg = config(as, [project(o, "wsf")]);
    let continued = false;
    let phase = 1;
    const checkpoint: Action = { type: "ESCALATE", rationale: "stop", escalation: { reason: "test checkpoint", options: [] } };
    const r = reasoner((pack) => {
      if (mode(pack) === "Clarifying") return PLAN;
      if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Step 1." };
      if (phase === 2 && !continued) { continued = true; return { type: "CONTINUE_SESSION", rationale: "fix", instruction: "Step 2." }; }
      return checkpoint;
    });
    const turns = { implementer: [{ steps: [write("added.txt", "one\n")], reply: "one" }, { steps: [write("second.txt", "two\n")], reply: "two" }] };
    const first = makeSupervisor({ cfg, reasoner: r, scripts: turns });
    const task = await first.createTask({ projectId: "wsf", title: "t", description: "d" });
    await first.run(task);
    await first.approve(task);
    await first.run(task);                                         // turn 1, then checkpoint escalation
    const ws1 = taskState(task).workspace!.path;
    const second = makeSupervisor({ cfg, reasoner: r, scripts: turns }); // "restart": a new Supervisor process
    phase = 2;
    await second.resume(task);
    await second.run(task);                                        // correction on the same session
    const s = taskState(task);
    expect(s.workspace!.path).toBe(ws1);
    expect(s.workers.filter((w) => w.role === "implementer")).toHaveLength(1);
    expect(readFileSync(join(ws1, "added.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(ws1, "second.txt"), "utf8")).toBe("two\n");
    expect(existsSync(join(o, "added.txt")) || existsSync(join(o, "second.txt"))).toBe(false);
  }, 300_000);
});
