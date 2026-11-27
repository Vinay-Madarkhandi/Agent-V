// Zero-quota demo: the detached engine process (the demo's equivalent of `agent-v run <task>`).
//   node --no-warnings examples/zero-quota-demo/demo-run.ts <taskId> <agentServerUrl> <agentServerKeyFile>
import { demoConfig, demoSupervisor } from "./demo-engine.ts";

const [taskId, url, keyFile] = process.argv.slice(2);
const sv = demoSupervisor(demoConfig(url, keyFile));
const s = await sv.run(taskId);
process.stdout.write(`${new Date().toISOString()} ${taskId} → ${s.mode}${s.modeReason ? ` (${s.modeReason})` : ""}\n`);
