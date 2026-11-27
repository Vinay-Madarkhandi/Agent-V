// Scenario C: cross-task learning with project isolation (no Maven needed: stops after delegation).
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, hasImplementer, bindingIds, VERSION_PLAN } from "./setup.ts";
import { MemoryStore } from "../../src/memory.ts";
import { paths } from "../../src/config.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

describe.runIf(IT)("Scenario C: a correction from task A is applied in task B, and not leaked to another project", () => {
  it("persists the correction with authority + provenance, retrieves and applies it later, isolates other projects", async () => {
    freshHome();
    const repoA = fixtureRepo();
    const repoOther = fixtureRepo();
    const cfg = config(as, [project(repoA, "fixture-c"), project(repoOther, "other-project")]);
    const packs: string[] = [];
    const r = reasoner((pack) => {
      packs.push(pack);
      if (mode(pack) === "Clarifying") return VERSION_PLAN(pack);
      if (mode(pack) === "Executing" && !hasImplementer(pack)) return { type: "DELEGATE", rationale: "go", engine: "fake", instruction: "Implement the planned change." };
      return { type: "ESCALATE", rationale: "stop here for the test", escalation: { reason: "test checkpoint", options: [] } };
    });
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [{ steps: [], reply: "noted" }] } });

    // Task A: the engineer rejects the plan with a project-specific correction and asks to remember it.
    const a = await sv.createTask({ projectId: "fixture-c", title: "Add a version endpoint", description: "GET /api/version" });
    let s = await sv.run(a);
    expect(s.mode).toBe("AwaitingApproval");
    const correction = "Controllers must not hold configuration: inject a dedicated *Service and keep controllers as thin delegators.";
    const memId = await sv.reject(a, correction, { generality: "default", appliesWhen: "adding or changing REST controllers in this project", title: "Thin controllers delegate to services" });
    expect(memId).toBeDefined();
    const rec = new MemoryStore(paths.memory()).get(memId!)!;
    expect(rec).toMatchObject({ authority: "user-stated", status: "active", scope: "project:fixture-c", generality: "default" });
    expect(rec.provenance[0].taskId).toBe(a);

    s = await sv.run(a); // re-plan after the rejection must cite the new binding memory
    expect(s.plan?.memoryCited).toContain(memId);
    await sv.cancel(a);

    // Task B, same project: retrieved without the engineer repeating it, cited by the plan and given to the worker.
    const b = await sv.createTask({ projectId: "fixture-c", title: "Add a build-info endpoint", description: "GET /api/build-info returning the artifact name" });
    s = await sv.run(b);
    expect(s.memoryRetrieved).toContain(memId);
    const planPackB = packs.at(-1)!;
    expect(bindingIds(planPackB)).toContain(memId);
    expect(planPackB).toContain("Thin controllers delegate to services");
    expect(s.plan?.memoryCited).toContain(memId);
    await sv.approve(b);
    s = await sv.run(b);
    const instr = s.dispatchOrder.map((id) => s.dispatches[id]).find((d) => d.kind === "message")!;
    expect(instr.text).toContain("Engineering rules for this project");
    expect(instr.text).toContain(correction);

    // Unrelated project: the record is not retrieved and not shown to the Reasoner.
    const before = packs.length;
    const o = await sv.createTask({ projectId: "other-project", title: "Add a version endpoint", description: "GET /api/version" });
    s = await sv.run(o);
    expect(s.memoryRetrieved).not.toContain(memId);
    expect(packs.slice(before).join("\n")).not.toContain(memId!);
    expect(s.plan?.memoryCited ?? []).not.toContain(memId);
  }, 600_000);
});
