// Scenario A (complete task) + B (false completion claim rejected, corrective instruction).
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, lastObservation, hasImplementer, VERSION_PLAN, COMPLETE_VERSION, IMPL_BUGGY, IMPL_FIX, REVIEW_OK, paths } from "./setup.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

describe.runIf(IT)("Scenario A + B: complete task with a false completion claim", () => {
  it("analyzes, asks, plans, gets approval, implements, rejects a false 'done', corrects in the same session, verifies, reviews, and reaches ReadyForReview", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-a")]);
    let askedOnce = false;
    const r = reasoner((pack) => {
      const last = lastObservation(pack);
      switch (mode(pack)) {
        case "Clarifying":
          if (!askedOnce) {
            askedOnce = true;
            return { type: "ASK_USER", rationale: "Response shape is ambiguous.", questions: [{ text: "Should GET /api/version return JSON {\"version\": <app.version>}?", kind: "requirement", whyNeeded: "Determines the contract and the test." }] };
          }
          return VERSION_PLAN(pack);
        case "Executing":
          if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "Plan approved.", engine: "fake", instruction: "Implement GET /api/version per the plan, with a MockMvc test." };
          // B: naively trust the worker's "all done" claim the first time; the gate must refuse.
          if (last?.kind === "worker" && last.summary.includes("All done")) return COMPLETE_VERSION;
          if (last?.kind === "gate") return { type: "CONTINUE_SESSION", rationale: "Verification failed: the endpoint returns 0.0.0.", instruction: "VersionControllerTest fails: /api/version returns 0.0.0. Return the configured app.version via VersionService." };
          if (last?.kind === "worker") return { type: "RUN_VERIFICATION", rationale: "Check the fix." };
          if (last?.kind === "verification" && last.summary.includes("PASSED")) return COMPLETE_VERSION;
          return { type: "ESCALATE", rationale: "unexpected", escalation: { reason: `unexpected observation ${last?.kind}: ${last?.summary}`, options: [] } };
      }
      throw new Error(`unexpected mode ${mode(pack)}`);
    });
    const sv = makeSupervisor({
      cfg, reasoner: r,
      scripts: { implementer: [{ steps: IMPL_BUGGY, reply: "Implemented the endpoint and tests. All done!" }, { steps: IMPL_FIX, reply: "Fixed: the controller now returns the configured version." }], reviewer: [REVIEW_OK] },
    });

    const id = await sv.createTask({ projectId: "fixture-a", title: "Add a version endpoint", description: "Add GET /api/version returning the application version, with meaningful tests." });
    let s = await sv.run(id);
    expect(s.mode).toBe("Waiting");
    expect(s.questions).toHaveLength(1);

    await sv.answer(id, s.questions[0].id, "Yes: {\"version\": \"<app.version>\"} from application.properties.");
    s = await sv.run(id);
    expect(s.mode).toBe("AwaitingApproval");
    expect(s.plan?.criteria.map((c) => c.id)).toEqual(["AC1", "AC2", "AC3"]);

    await sv.approve(id);
    s = await sv.run(id);
    // B: the false claim was rejected by the evidence gate and a corrective instruction followed.
    const gateRejections = s.observations.filter((o) => o.kind === "gate");
    expect(gateRejections.length).toBeGreaterThanOrEqual(1);
    expect(gateRejections[0].summary).toMatch(/did not pass|AC1/);
    if (s.mode !== "ReadyForReview") console.log("DEBUG", s.modeReason, "\n" + s.observations.map((o) => `${o.kind}: ${o.summary}`).join("\n"));
    expect(s.mode).toBe("ReadyForReview");

    // Same logical session for the implementer: one implementer conversation, two instructions.
    const impl = s.workers.filter((w) => w.role === "implementer");
    expect(impl).toHaveLength(1);
    const implDispatches = s.dispatchOrder.map((d) => s.dispatches[d]).filter((d) => d.kind === "message" && d.role === "implementer");
    expect(implDispatches).toHaveLength(2);
    expect(new Set(implDispatches.map((d) => d.conversationId)).size).toBe(1);
    expect(implDispatches.every((d) => d.state === "COMPLETED")).toBe(true);
    const snap = await new AgentServerWorker(as.url, as.keyFile).snapshot(impl[0].conversationId);
    expect(snap.acpSessionId).toBeTruthy();

    // Independent verification bound to the final state; review is pure.
    const v = s.verifications.at(-1)!;
    expect(v.passed).toBe(true);
    expect(v.tests.map((t) => `${t.className}.${t.name}`)).toContain("com.example.fixture.VersionControllerTest.returnsConfiguredVersion");
    expect(s.verifications.some((x) => !x.passed)).toBe(true);
    expect(s.reviews.at(-1)?.purityOk).toBe(true);
    expect(s.report).toContain("Ready for review");
    expect(existsSync(join(paths.task(id), "evidence", v.id, "mvn-test.log"))).toBe(true);

    // Revised D4: the work lives in the isolated workspace until you approve the exact artifact.
    expect(existsSync(join(repo, "src/main/java/com/example/fixture/VersionController.java"))).toBe(false);
    await sv.accept(id, { artifact: v.candidate!.artifactSha });
    const done = JSON.parse(readFileSync(join(paths.task(id), "task.json"), "utf8")).state;
    expect(done.mode).toBe("Done");
    expect(readFileSync(join(repo, "src/main/java/com/example/fixture/VersionController.java"), "utf8")).toContain("service.version()");
  }, 900_000);
});
