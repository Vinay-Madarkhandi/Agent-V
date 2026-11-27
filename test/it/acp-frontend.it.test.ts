// Phase 2 proof of concept, end to end (zero quota): an ACP client (the official SDK's) talks to the Engineering
// Supervisor front-end; the engine runs with a fixture Reasoner; workers are jailed fake ACP agents on the REAL
// Agent Server; verification is the real jailed Maven build; review is a scripted reviewer worker.
// Shown: conversational task creation, repository-grounded planning, clarification, exact plan approval,
// autonomous execution, progress, verification and review, a front-end restart mid-execution (no worker restart,
// no duplicate instruction), session restoration, and exact artifact acceptance into the disposable fixture.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { client, type ClientContext } from "@agentclientprotocol/sdk";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, lastObservation, hasImplementer, VERSION_PLAN, COMPLETE_VERSION, IMPL_GOOD, REVIEW_OK } from "./setup.ts";
import { SupervisorCommands, type Driver } from "../../src/commands/commands.ts";
import { supervisorAcpAgent } from "../../src/acp/agent.ts";
import { listTasks, taskDetail } from "../../src/api/read-model.ts";
import type { Action } from "../../src/actions.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

type Form = { message: string; requestedSchema: { properties: Record<string, unknown> } };

describe.runIf(IT)("Agent V over ACP, end to end with the real Agent Server and fake workers", () => {
  it("creates, clarifies, plans, approves exactly, executes, survives a front-end restart, verifies, reviews and accepts the exact artifact", async () => {
    const home = freshHome();
    const control = join(home, "control");
    mkdirSync(control);
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-acp")]);
    let asked = false;
    const r = reasoner((pack) => {
      const last = lastObservation(pack);
      switch (mode(pack)) {
        case "Clarifying":
          if (!asked) { asked = true; return { type: "ASK_USER", rationale: "The response shape is a contract decision.", questions: [{ text: "Should GET /api/version return JSON {\"version\": <app.version>}?", kind: "requirement", whyNeeded: "It determines the contract and the test." }] } as Action; }
          return VERSION_PLAN(pack);
        case "Executing":
          if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "Plan approved.", engine: "fake", instruction: "Implement GET /api/version per the plan, with a MockMvc test." } as Action;
          if (last?.kind === "worker") return { type: "RUN_VERIFICATION", rationale: "Check the implementation." } as Action;
          if (last?.kind === "verification" && last.summary.includes("PASSED")) return COMPLETE_VERSION;
          if (last?.kind === "gate" && last.summary.includes("REVIEW_MISSING")) return { type: "REQUEST_REVIEW", rationale: "Independent review of the verified candidate.", engine: "fake", reviewScope: "full" } as Action;
          if (last?.kind === "review") return COMPLETE_VERSION;
          return { type: "ESCALATE", rationale: "unexpected", escalation: { reason: `unexpected observation ${last?.kind}: ${last?.summary}`, options: [] } } as Action;
      }
      throw new Error(`unexpected mode ${mode(pack)}`);
    });
    // The implementer pauses so the front-end can be restarted while it works.
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [{ steps: [{ sleepMs: 4000 }, ...IMPL_GOOD], reply: "Implemented the endpoint and its test." }], reviewer: [REVIEW_OK] } });
    // Engine runs independently of any front-end (as the detached `supervisor run` does in production).
    const running = new Map<string, Promise<unknown>>();
    const driver: Driver = (id) => {
      if (running.has(id)) return "already-running";
      running.set(id, sv.run(id).catch((e) => console.error("engine:", e)).finally(() => running.delete(id)));
      return "started";
    };
    const commands = new SupervisorCommands(sv, cfg, driver);
    const frontEnd = () => supervisorAcpAgent({ commands, controlDir: control, dashboardUrl: "http://127.0.0.1:8000/supervisor", pollMs: 200, stallMs: 120_000, decisionForms: true });

    const updates: Record<string, unknown>[] = [];
    const forms: Form[] = [];
    const connect = <T>(respond: (f: Form) => unknown, op: (ctx: ClientContext) => Promise<T>) =>
      client()
        .onNotification("session/update", ({ params }) => { updates.push((params as { update: Record<string, unknown> }).update); })
        .onRequest("elicitation/create", async ({ params }) => { forms.push(params as unknown as Form); return respond(params as unknown as Form) as never; })
        .connectWith(frontEnd(), async (ctx) => { await ctx.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } } as never); return op(ctx); });
    const human = (f: Form) => {
      const p = f.requestedSchema.properties;
      if ("project" in p) return { action: "accept", content: { project: "fixture-acp" } };
      if ("answer" in p) return { action: "accept", content: { answer: "Yes: {\"version\": \"<app.version>\"} from application.properties." } };
      if ("correction" in p) return { action: "accept", content: { decision: "approve" } };
      if ("confirm" in p) { const sha = /`([0-9a-f]{64})`/.exec(f.message)![1]; return { action: "accept", content: { decision: "accept", confirm: sha.slice(0, 12) } }; }
      throw new Error(`unexpected form ${f.message.slice(0, 60)}`);
    };
    const prompt = (ctx: ClientContext, sessionId: string, text: string) => ctx.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] } as never) as Promise<{ stopReason: string }>;

    // 1. Conversation 1: create, clarify, approve; then the client goes away while the implementer works.
    let sid = "";
    await connect(human, async (ctx) => {
      sid = ((await ctx.request("session/new", { cwd: control, mcpServers: [] } as never)) as { sessionId: string }).sessionId;
      const turn = prompt(ctx, sid, "Add a version endpoint\nAdd GET /api/version returning the application version, with meaningful tests.");
      // Wait until the implementer's instruction is being executed (journal: dispatch PROMPTING).
      for (let i = 0; i < 600; i++) {
        const t = listTasks()[0];
        const st = t ? taskDetail(t.id)?.state : undefined;
        if (st && Object.values(st.dispatches).some((d) => d.role === "implementer" && d.kind === "message" && d.state === "PROMPTING")) break;
        await new Promise((res) => setTimeout(res, 100));
      }
      await ctx.notify("session/cancel", { sessionId: sid } as never); // T3's Stop: stops following, never the engine
      expect((await turn).stopReason).toBe("cancelled");
    });
    const id = listTasks()[0].id;
    const formKinds = forms.map((f) => Object.keys(f.requestedSchema.properties)[0]);
    expect(formKinds).toEqual(["project", "answer", "decision"]);
    expect(forms[2].message).toMatch(/Plan identity: v1 · [0-9a-f]{16}/);
    expect(forms[2].message).toMatch(/AC1/);

    // 2. A new front-end process and connection restore the same conversation and finish the task.
    await connect(human, async (ctx) => {
      await ctx.request("session/load", { sessionId: sid, cwd: control, mcpServers: [] } as never);
      expect((await prompt(ctx, sid, "/decide")).stopReason).toBe("end_turn");
    });
    await Promise.all(running.values());

    const s = taskDetail(id)!.state!;
    expect(listTasks()).toHaveLength(1);
    expect(s.mode).toBe("Done");
    expect(s.delivery).toMatchObject({ state: "applied" });
    expect(s.verifications.at(-1)!.passed).toBe(true);
    // The restart neither restarted the worker nor duplicated an instruction.
    expect(s.workers.filter((w) => w.role === "implementer")).toHaveLength(1);
    const implMessages = s.dispatchOrder.map((d) => s.dispatches[d]).filter((d) => d.role === "implementer" && d.kind === "message");
    expect(implMessages).toHaveLength(1);
    expect(implMessages[0].state).toBe("COMPLETED");
    // The exact artifact was delivered into the disposable fixture's working tree (Git untouched).
    expect(readFileSync(join(repo, "src/main/java/com/example/fixture/VersionController.java"), "utf8")).toContain("/api/version");
    // The conversation showed the meaningful progress and linked the dashboard.
    const all = updates.map((u) => (u.sessionUpdate === "agent_message_chunk" ? String((u.content as { text: string }).text) : u.sessionUpdate === "tool_call" ? String(u.title) : "")).join("\n");
    for (const expected of ["Requirement R1", "Repository facts discovered", "Plan v1 proposed", "Worker allocated: implementer", "Verification", "PASSED", "Review", "Conversation restored", "Status: Done"]) expect(all).toContain(expected);
    expect(all).toContain(`http://127.0.0.1:8000/supervisor/tasks/${id}`);
    expect(forms.filter((f) => "confirm" in f.requestedSchema.properties)).toHaveLength(1);
  }, 600_000);
});
