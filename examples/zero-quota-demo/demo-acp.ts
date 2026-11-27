// Zero-quota demo: the ACP front-end T3 Code launches as its "Local ACP command". It is the same front-end as
// `agent-v acp` (decisions stay in the CLI), wired to the demo engine: a scripted Reasoner and scripted, jailed
// fake workers, so the whole Supervisor runs end to end with no model and no subscription. The engine runs as a
// DETACHED process (demo-run.ts), exactly like the real `agent-v run`, so T3 can be restarted mid-task.
//
//   node --no-warnings examples/zero-quota-demo/demo-acp.ts <agentServerUrl> <agentServerKeyFile>
//
// stdout carries ACP only; diagnostics go to stderr.
import { join } from "node:path";
import { SupervisorCommands } from "../../src/commands/commands.ts";
import { detachedRunDriver, serveAcpStdio } from "../../src/acp/agent.ts";
import { CONTROL, HOME, demoConfig, demoSupervisor } from "./demo-engine.ts";

const [url, keyFile] = process.argv.slice(2);
if (!url || !keyFile) { process.stderr.write("usage: demo-acp.ts <agentServerUrl> <agentServerKeyFile>\n"); process.exit(2); }
const cfg = demoConfig(url, keyFile);
const runner = join(import.meta.dirname, "demo-run.ts");
const driver = detachedRunDriver(runner, (taskId) => ["--no-warnings", runner, taskId, url, keyFile]);
process.stderr.write(`demo: Supervisor home ${HOME}, control workspace ${CONTROL}, Agent Server ${url}\n`);
await serveAcpStdio({ commands: new SupervisorCommands(demoSupervisor(cfg), cfg, driver), controlDir: CONTROL, dashboardUrl: process.env.SUPERVISOR_DASHBOARD_URL, decisionForms: process.env.AGENT_V_DEMO_DECISION_FORMS === "1" });
