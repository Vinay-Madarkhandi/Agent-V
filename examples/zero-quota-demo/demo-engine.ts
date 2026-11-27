// Zero-quota demo engine (an example, not production): a disposable Agent V home ($AGENT_V_DEMO_HOME, default
// /tmp/agent-v-demo), a disposable fixture repository, a scripted Reasoner and scripted fake workers
// that run JAILED on a real Agent Server. No model, no subscription, no quota.
// Used by demo-acp.ts (the ACP front-end T3 launches) and demo-run.ts (the detached engine).
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, project, config, makeSupervisor, reasoner, mode, lastObservation, hasImplementer, VERSION_PLAN, COMPLETE_VERSION, IMPL_GOOD, REVIEW_OK } from "../../test/it/setup.ts";
import { loadConfig, paths, type SupervisorConfig } from "../../src/config.ts";
import { Journal } from "../../src/journal.ts";
import { emptyTask, reduce } from "../../src/state.ts";
import type { Supervisor } from "../../src/supervisor.ts";
import type { Action } from "../../src/actions.ts";

export const HOME = process.env.AGENT_V_DEMO_HOME ?? "/tmp/agent-v-demo";
export const CONTROL = join(HOME, "control");
/** How long the fake implementer works (so T3 can be restarted while it runs). */
export const IMPLEMENTER_MS = Number(process.env.AGENT_V_DEMO_IMPLEMENTER_MS ?? 5_000);

export function demoConfig(url: string, keyFile: string): SupervisorConfig {
  process.env.AGENT_V_HOME = HOME;
  process.env.SUPERVISOR_HOME = HOME;
  mkdirSync(CONTROL, { recursive: true });
  if (existsSync(join(HOME, "config.json")) && loadConfig().projects.length) return loadConfig();
  return config({ url, keyFile } as Parameters<typeof config>[0], [project(fixtureRepo(), "demo-fixture")]);
}

/** Stateless fixture Reasoner: decisions derive from the task's journal, so separate engine processes agree. */
const fixtureReasoner = reasoner((pack) => {
  const last = lastObservation(pack);
  const taskId = /## TASK (t-[a-z0-9]+)/.exec(pack)?.[1];
  const asked = taskId ? Journal.peek(paths.task(taskId), reduce, emptyTask).questions.length > 0 : true;
  switch (mode(pack)) {
    case "Clarifying":
      if (!asked) return { type: "ASK_USER", rationale: "The response shape is a contract decision.", questions: [{ text: "Should GET /api/version return JSON {\"version\": <app.version>}?", kind: "requirement", whyNeeded: "It determines the contract and the test." }] } as Action;
      return VERSION_PLAN(pack);
    case "Executing":
      if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "Plan approved.", engine: "fake", instruction: "Implement GET /api/version per the plan, with a MockMvc test." } as Action;
      if (last?.kind === "worker") return { type: "RUN_VERIFICATION", rationale: "Check the implementation." } as Action;
      if (last?.kind === "verification" && last.summary.includes("PASSED")) return COMPLETE_VERSION;
      if (last?.kind === "gate" && last.summary.includes("REVIEW_MISSING")) return { type: "REQUEST_REVIEW", rationale: "Independent review of the verified candidate.", engine: "fake", reviewScope: "full" } as Action;
      if (last?.kind === "review") return COMPLETE_VERSION;
      return { type: "ESCALATE", rationale: "unexpected", escalation: { reason: `unexpected observation ${last?.kind}: ${last?.summary}`, options: [] } } as Action;
  }
  return { type: "ESCALATE", rationale: "unexpected mode", escalation: { reason: `unexpected mode ${mode(pack)}`, options: [] } } as Action;
});

export function demoSupervisor(cfg: SupervisorConfig): Supervisor {
  return makeSupervisor({ cfg, reasoner: fixtureReasoner, scripts: { implementer: [{ steps: [{ sleepMs: IMPLEMENTER_MS }, ...IMPL_GOOD], reply: "Implemented the endpoint and its test." }], reviewer: [REVIEW_OK] } });
}
