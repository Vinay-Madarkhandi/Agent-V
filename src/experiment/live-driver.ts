// X0: the LIVE experiment driver (Claude Reasoner + Claude Code workers). Not exercised in X0 (zero quota); it exists
// so live runs use exactly the production construction. Options are paths and model aliases, never secret values:
//   adapterHome  the Supervisor home whose provisioned, verified ACP adapter workers launch from (read-only)
//   tokenFile    path of the worker token file (passed to the launcher; never read here)
//   reasonerModel, reasonerEffort
import { join } from "node:path";
import { paths } from "../config.ts";
import { MemoryStore } from "../memory.ts";
import { ClaudeCliReasoner } from "../reasoner.ts";
import { SeatbeltSandbox } from "../sandbox/sandbox.ts";
import { Supervisor } from "../supervisor.ts";
import { AgentServerWorker } from "../worker/agent-server.ts";
import { adapterDir, CLAUDE_ADAPTER } from "../worker/adapter.ts";
import { jailedAcceptanceRunner } from "../project/runtime.ts";
import type { ExperimentDriver } from "./run.ts";

const driver: ExperimentDriver = {
  makeSupervisor({ cfg, skills, options }) {
    const o = options ?? {};
    for (const k of ["adapterHome", "tokenFile", "reasonerModel"]) if (!o[k]) throw new Error(`live experiment driver needs option ${k}`);
    const dir = adapterDir(o.adapterHome, CLAUDE_ADAPTER);
    return new Supervisor({
      cfg: { ...cfg, claude: { ...cfg.claude, oauthTokenFile: o.tokenFile, reasonerModel: o.reasonerModel, reasonerEffort: o.reasonerEffort ?? "medium" } },
      reasoner: new ClaudeCliReasoner({ model: o.reasonerModel, effort: o.reasonerEffort ?? "medium", cwd: join(paths.run(), "reasoner-cwd") }),
      sandbox: new SeatbeltSandbox(),
      adapter: new AgentServerWorker(cfg.agentServer.url, cfg.agentServer.apiKeyFile),
      memory: new MemoryStore(paths.memory()),
      engines: { claude: { name: "claude", acpServer: "claude-code", inner: [process.execPath, join(dir, CLAUDE_ADAPTER.entry)], egress: [...(cfg.providerEgress.claude ?? [])], tokenFile: o.tokenFile, adapter: { dir, spec: CLAUDE_ADAPTER } } },
      defaultEngine: "claude",
      ...(skills ? { skills } : {}),
    });
  },
  makeRunner: (id) => jailedAcceptanceRunner(new SeatbeltSandbox(), id),
};
export default driver;
