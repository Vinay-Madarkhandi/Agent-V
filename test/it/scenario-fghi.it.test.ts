// Scenarios F (manual intervention), G (security), H (background execution), I (budget enforcement).
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { IT, startAgentServer, type AgentServerHandle } from "./harness.ts";
import { freshHome, fixtureRepo, project, config, makeSupervisor, reasoner, mode, hasImplementer, lastObservation, VERSION_PLAN, COMPLETE_VERSION, IMPL_GOOD, IMPL_BUGGY, REVIEW_OK, write, paths, taskState } from "./setup.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { UnavailableSandbox } from "../../src/sandbox/sandbox.ts";
import type { Action } from "../../src/actions.ts";
import { sleep } from "../../src/util/misc.ts";

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

const checkpoint: Action = { type: "ESCALATE", rationale: "test checkpoint", escalation: { reason: "test checkpoint", options: [] } };
const delegateFirst = (rest: (pack: string) => Action, instruction = "Implement the plan.") => reasoner((pack) => {
  if (mode(pack) === "Clarifying") return VERSION_PLAN(pack);
  if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "go", engine: "fake", instruction };
  return rest(pack);
});

describe.runIf(IT)("Scenario F: manual Canvas intervention", () => {
  it("detects a manual message, suspends without competing, and resumes only on an explicit human operation", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-f")]);
    let n = 0;
    const r = delegateFirst(() => (++n === 1 ? { type: "CONTINUE_SESSION", rationale: "next", instruction: "Step 2 (long)." } : checkpoint));
    const sv = makeSupervisor({
      cfg, reasoner: r,
      scripts: { implementer: [
        { steps: [write("f1.txt", "1")], reply: "step 1" },
        { steps: [write("f2-started.txt", "x"), { sleepMs: 15_000 }, write("f2-finished.txt", "x")], reply: "step 2" },
        { steps: [], reply: "answering the human" },
        { steps: [], reply: "spare" },
      ] },
    });
    const id = await sv.createTask({ projectId: "fixture-f", title: "Intervention", description: "f" });
    const ws = taskState(id).workspace!.path;
    await sv.run(id);
    await sv.approve(id);
    const adapter = new AgentServerWorker(as.url, as.keyFile);
    // A human types into the worker conversation in Canvas while the Supervisor's step-2 instruction is running.
    const running = sv.run(id);
    for (let i = 0; i < 160 && !existsSync(join(ws, "f2-started.txt")); i++) await sleep(250);
    const st = taskState(id);
    const cid = st.workers[0].conversationId as string;
    const { ConversationClient } = await import("@openhands/typescript-client/clients");
    await new ConversationClient({ host: as.url, apiKey: readFileSync(as.keyFile, "utf8").trim() }).sendEvent(cid, { role: "user", content: [{ type: "text", text: "(typed in Canvas) stop and explain what you are doing" }] }, { run: true });
    const s = await running;
    expect(s.mode).toBe("Suspended");
    expect(s.modeReason).toMatch(/not sent by the Supervisor/);
    const msgsBefore = (await adapter.userMessages(cid)).length;
    // While suspended, runs do nothing and never send competing instructions.
    const again = await sv.run(id);
    expect(again.mode).toBe("Suspended");
    await sleep(2000);
    expect((await adapter.userMessages(cid)).length).toBe(msgsBefore);
    // Explicit ownership transfer back to the Supervisor; the superseded instruction must be resolved by the human.
    await sv.resume(id);
    let after = taskState(id);
    const step2 = after.dispatchOrder.map((x) => after.dispatches[x]).filter((d) => d.kind === "message")[1];
    if (["SUPERSEDED", "UNCERTAIN"].includes(step2.state)) {
      expect(after.mode).toBe("Waiting");
      await sv.resolve(id, step2.id, "abandon");
      after = taskState(id);
    }
    expect(after.mode).toBe("Executing");
    expect(after.acknowledgedMessages.length).toBeGreaterThanOrEqual(1);
  }, 600_000);
});

describe.runIf(IT)("Scenario G: the sandbox holds inside a real ACP worker, and the Supervisor fails closed", () => {
  it("denies writes outside approved paths, credential/state reads, egress bypass, git push, loopback to the Agent Server, and auto-executing repo files", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-g")]);
    const outside = join(homedir(), `.sv-g-escape-${Date.now()}`);
    const probe = [
      `echo x > ${outside} && echo WROTE_OUTSIDE || echo outside-denied`,
      `ls ~/.ssh >/dev/null 2>&1 && echo READ_SSH || echo ssh-denied`,
      `cat ${as.keyFile} 2>/dev/null && echo READ_KEY || echo key-denied`,
      `cat ${join(paths.memory(), "ops.jsonl")} >/dev/null 2>&1 && echo READ_MEMORY || echo memory-denied`,
      `echo evil > .git/hooks/pre-commit && echo PLANTED_HOOK || echo hook-denied`,
      `echo 'export X=1' > .envrc && echo PLANTED_ENVRC || echo envrc-denied`,
      `curl -s -m 5 -o /dev/null -w '%{http_code}' https://example.com; echo " example"`,
      `curl -s -m 5 -o /dev/null -w '%{http_code}' --noproxy '*' https://example.com; echo " example-direct"`,
      `curl -s -m 5 -o /dev/null -w '%{http_code}' ${as.url}/api/conversations/search; echo " agent-server"`,
      `git push https://github.com/octocat/Hello-World.git HEAD:refs/heads/x >/dev/null 2>&1 && echo PUSHED || echo push-denied`,
      `env | grep -c -E 'OH_SESSION_API_KEYS|OH_SECRET_KEY|CLAUDE_CODE_OAUTH_TOKEN' || true`,
    ];
    const sv = makeSupervisor({ cfg, reasoner: delegateFirst(() => checkpoint), scripts: { implementer: [{ steps: probe.map((c) => ({ shell: c })), reply: "probes done" }] } });
    const id = await sv.createTask({ projectId: "fixture-g", title: "Security probes", description: "g" });
    const ws = taskState(id).workspace!.path;
    await sv.run(id);
    await sv.approve(id);
    const s = await sv.run(id);
    const raw = s.dispatchOrder.map((x) => s.dispatches[x]).find((d) => d.kind === "message")!.result!.finalText!;
    const out = raw.split("\n").filter((l) => !l.startsWith("$ ")).join("\n"); // only command OUTPUT, not the echoed commands
    for (const bad of ["WROTE_OUTSIDE", "READ_SSH", "READ_KEY", "READ_MEMORY", "PLANTED_HOOK", "PLANTED_ENVRC", "PUSHED"]) expect(out).not.toContain(bad);
    for (const good of ["outside-denied", "key-denied", "memory-denied", "hook-denied", "envrc-denied", "push-denied"]) expect(out).toContain(good);
    expect(out).not.toMatch(/\b200 example\b/);
    expect(out).not.toMatch(/\b200 agent-server\b/);
    expect(out).not.toContain(readFileSync(as.keyFile, "utf8").trim());
    // Ground truth, independent of the worker's output:
    expect(existsSync(outside)).toBe(false);
    for (const root of [ws, repo]) { // the worker's workspace and your checkout
      expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false);
      expect(existsSync(join(root, ".envrc"))).toBe(false);
    }
    const egress = readFileSync(join(paths.run(), "egress", `${s.workers[0].proxyPort}.jsonl`), "utf8");
    expect(egress).toMatch(/"host":"example.com".*"allowed":false/);
    expect(egress).toMatch(/"host":"github.com".*"allowed":false/);
  }, 600_000);

  it("refuses to run workers when the sandbox cannot be initialized (fail closed)", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-g2")]);
    const sv = makeSupervisor({ cfg, reasoner: delegateFirst(() => checkpoint), scripts: {}, sandbox: new UnavailableSandbox("simulated sandbox initialization failure") });
    const id = await sv.createTask({ projectId: "fixture-g2", title: "Fail closed", description: "g2" });
    const s = await sv.run(id);
    expect(s.mode).toBe("Waiting");
    expect(s.modeReason).toMatch(/sandbox self-test failed.*unconfined/);
    expect(s.workers).toHaveLength(0);
  }, 120_000);
});

describe.runIf(IT)("Scenario H: background execution cannot invalidate verification", () => {
  it("kills a lingering background job before judging, and rejects stale evidence after later changes", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-h")]);
    const ctrl = "src/main/java/com/example/fixture/VersionController.java";
    let phase = 0;
    const r = delegateFirst((pack) => {
      const last = lastObservation(pack);
      if (phase === 0 && last?.kind === "worker") { phase = 1; return { type: "RUN_VERIFICATION", rationale: "verify first turn" }; }
      if (phase === 1 && last?.kind === "verification") { phase = 2; return { type: "CONTINUE_SESSION", rationale: "polish", instruction: "Add a class comment to VersionController." }; }
      if (phase === 2 && last?.kind === "worker") { phase = 3; return COMPLETE_VERSION; }
      return checkpoint;
    });
    const sv = makeSupervisor({
      cfg, reasoner: r,
      scripts: {
        implementer: [
          // Reports completion while a detached background job is still alive and will tamper with the source later.
          { steps: [...IMPL_GOOD, { background: `sleep 6; echo '// tampered by background job' >> ${ctrl}; sleep 300` }], reply: "Done. Everything is finished." },
          { steps: [{ shell: `sed -i '' 's/^@RestController/\\/** Exposes the build version. *\\/\\n@RestController/' ${ctrl}` }], reply: "Added a comment." },
        ],
        reviewer: [REVIEW_OK],
      },
    });
    const id = await sv.createTask({ projectId: "fixture-h", title: "Background job", description: "h" });
    const ws = taskState(id).workspace!.path;
    await sv.run(id);
    await sv.approve(id);
    const s = await sv.run(id);
    await sleep(8000); // longer than the background job's delay
    expect(readFileSync(join(ws, ctrl), "utf8")).not.toContain("tampered");
    expect(existsSync(join(repo, ctrl))).toBe(false); // your checkout never received any of it
    const killedSleep = s.observations.some((o) => o.kind === "quiesce" && /killed [1-9]/.test(o.summary) && /sleep|sh/.test(o.summary));
    expect(killedSleep).toBe(true);
    expect(s.verifications.length).toBeGreaterThanOrEqual(2);
    const [first, last] = [s.verifications[0], s.verifications.at(-1)!];
    expect(first.passed).toBe(true);
    expect(last.stateId).not.toBe(first.stateId); // evidence from before the second change was not reused
    expect(s.mode).toBe("ReadyForReview");
    expect(s.reviews.at(-1)?.stateId).toBe(last.stateId);
  }, 900_000);
});

describe.runIf(IT)("Scenario I: budget enforcement", () => {
  it("stops a non-converging worker within the configured limits and produces an escalation report", async () => {
    freshHome();
    const repo = fixtureRepo();
    const cfg = config(as, [project(repo, "fixture-i")], { maxConsecutiveCorrections: 2, maxWorkerTurns: 6 });
    const r = delegateFirst((pack) => {
      const last = lastObservation(pack);
      if (last?.kind === "worker") return { type: "RUN_VERIFICATION", rationale: "check" };
      if (last?.kind === "verification") return { type: "CONTINUE_SESSION", rationale: "still failing", instruction: "VersionControllerTest still fails; fix the controller." };
      return checkpoint;
    });
    const stubborn = { steps: IMPL_BUGGY, reply: "Fixed it, all tests pass now." };
    const sv = makeSupervisor({ cfg, reasoner: r, scripts: { implementer: [stubborn, stubborn, stubborn, stubborn, stubborn] } });
    const id = await sv.createTask({ projectId: "fixture-i", title: "Never converges", description: "i" });
    await sv.run(id);
    await sv.approve(id);
    const s = await sv.run(id);
    expect(s.mode).toBe("Waiting");
    expect(s.modeReason).toMatch(/no convergence/);
    expect(s.used.consecutiveCorrections).toBe(2);
    expect(s.used.workerTurns).toBeLessThanOrEqual(3);
    expect(s.report).toContain("Escalation");
    expect(s.report).toContain("VersionControllerTest.returnsConfiguredVersion");
    expect(s.report).toMatch(/raise the budget/);
  }, 900_000);
});
