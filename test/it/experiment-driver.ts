// X0 validation driver (zero quota): the existing Supervisor with a scripted FixtureReasoner and the REPLAY worker
// (the fake ACP agent applying prepared patches). It behaves differently only through what is in its context: when a
// candidate skill bundle mentioning both bounds is present, the replayed solution includes the stronger test. That is
// exactly the with/without-artifact comparison the experiment primitive must measure; it shows mechanism, not learning.
import { dirname } from "node:path";
import { paths } from "../../src/config.ts";
import { MemoryStore } from "../../src/memory.ts";
import { FixtureReasoner } from "../../src/reasoner.ts";
import { SeatbeltSandbox } from "../../src/sandbox/sandbox.ts";
import { Supervisor } from "../../src/supervisor.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { jailedAcceptanceRunner } from "../../src/project/runtime.ts";
import type { ExperimentDriver } from "../../src/experiment/run.ts";
import type { Action } from "../../src/actions.ts";
import { FAKE_AGENT } from "./harness.ts";

const SOL = () => process.env.EXPERIMENT_SOLUTIONS ?? "/nonexistent";
const modeOf = (pack: string) => /mode=(\w+)/.exec(pack)?.[1] ?? "";
const last = (pack: string) => { const sec = pack.split("## RECENT OBSERVATIONS")[1]?.split("\n## ")[0] ?? ""; const m = /^- #\d+ ([\w-]+): (.*)$/.exec(sec.split("\n").filter((l) => l.startsWith("- #")).at(-1) ?? ""); return m ? { kind: m[1], summary: m[2] } : undefined; };

const reasoner = () => new FixtureReasoner((c) => {
  const pack = c.pack;
  const strong = pack.includes("## CANDIDATE SKILL ARTIFACTS") && /both bounds/i.test(pack);
  const o = last(pack);
  switch (modeOf(pack)) {
    case "Clarifying": return {
      type: "PROPOSE_PLAN", rationale: "Small, well-specified task.",
      plan: {
        approach: "Implement Clamp.clamp and test it.", steps: ["implement clamp", "add ClampTest"],
        criteria: [{ id: "AC1", text: "clamp bounds values to [lo, hi]", evidenceType: "test", requirementIds: ["R1"] }, { id: "AC2", text: "implementation in Clamp.java", evidenceType: "diff", requirementIds: ["R1"] }],
        touchSet: ["src/main/java/**", "src/test/java/**"], facts: [], assumptions: [],
        proposedChanges: [{ path: "src/main/java/demo/Clamp.java", action: "modify", reason: "implement" }, { path: "src/test/java/demo/ClampTest.java", action: "create", reason: "test" }],
        configReferences: [], unresolvedDecisions: [], risks: [], alternatives: [], memoryCited: [], memoryNotApplied: [],
      },
    } as Action;
    case "Executing":
      if (pack.includes("Implementer session: none yet")) return { type: "DELEGATE", rationale: "approved", engine: "fake", instruction: `REPLAY ${strong ? "strong" : "weak"}: apply the prepared change.` };
      if (o?.kind === "worker") return { type: "RUN_VERIFICATION", rationale: "verify" };
      if (o?.kind === "verification" && o.summary.includes("PASSED")) return { type: "COMPLETE", rationale: "verified", criteria: [{ id: "AC1", status: "met", evidenceRefs: ["demo.ClampTest.lowerBound"] }, { id: "AC2", status: "met", evidenceRefs: ["src/main/java/demo/Clamp.java"] }] };
      return { type: "ESCALATE", rationale: "unexpected", escalation: { reason: `unexpected ${o?.kind}: ${o?.summary}`, options: [] } };
  }
  throw new Error(`unexpected mode ${modeOf(pack)}`);
});

const driver: ExperimentDriver = {
  makeSupervisor({ cfg, skills }) {
    const replay = (v: string) => ({ match: `REPLAY ${v}:`, steps: [{ shell: `git apply --whitespace=nowarn ${SOL()}/${v}.patch` }], reply: `Applied the ${v} change.` });
    const review = { steps: [], reply: 'Reviewed.\nREVIEW_RESULT: {"blocking": [], "nonBlocking": [], "coverage": {"AC1": {"tests": ["demo.ClampTest#lowerBound"], "covers": true, "why": "asserts clamping"}}}' };
    return new Supervisor({
      cfg, reasoner: reasoner(), sandbox: new SeatbeltSandbox(), adapter: new AgentServerWorker(cfg.agentServer.url, cfg.agentServer.apiKeyFile), memory: new MemoryStore(paths.memory()),
      engines: { fake: { name: "fake", acpServer: "custom", inner: [process.execPath, FAKE_AGENT], egress: [], extraReadable: [dirname(FAKE_AGENT)], envFor: (role) => ({ FAKE_ACP_SCRIPT: JSON.stringify({ turns: role === "implementer" ? [replay("strong"), replay("weak")] : [review] }) }) } },
      defaultEngine: "fake", pollMs: 300, requireReview: true, ...(skills ? { skills } : {}),
    });
  },
  makeRunner: (id) => jailedAcceptanceRunner(new SeatbeltSandbox(), id),
};
export default driver;
