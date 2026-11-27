// Zero-quota demo from the command line (no T3 needed). The Supervisor plans, asks a question, waits for YOUR plan
// approval, delegates to a jailed scripted worker, verifies with Maven, gets an independent review and waits for YOUR
// acceptance of the exact artifact: the same lifecycle as live work, with a scripted Reasoner instead of a model.
//
//   node examples/zero-quota-demo/demo.ts new  <agentServerUrl> <agentServerKeyFile>     create the demo task
//   node examples/zero-quota-demo/demo.ts run  <taskId> <agentServerUrl> <agentServerKeyFile>   advance it
//
// Your decisions use the ordinary CLI against the demo home, e.g.:
//   AGENT_V_HOME=/tmp/agent-v-demo agent-v status <taskId>
//   AGENT_V_HOME=/tmp/agent-v-demo agent-v answer <taskId> <questionId> "Yes"
//   AGENT_V_HOME=/tmp/agent-v-demo agent-v approve <taskId> --plan <N>
//   AGENT_V_HOME=/tmp/agent-v-demo agent-v accept <taskId> --artifact <sha>
import { HOME, demoConfig, demoSupervisor } from "./demo-engine.ts";

const [cmd, a, b, c] = process.argv.slice(2);
const next = (id: string, mode: string) => ({
  Waiting: `answer the question: AGENT_V_HOME=${HOME} agent-v status ${id}   then   … answer ${id} <questionId> "<answer>"`,
  AwaitingApproval: `review and approve the plan: AGENT_V_HOME=${HOME} agent-v status ${id}   then   … approve ${id} --plan <N>`,
  ReadyForReview: `inspect and accept the artifact: AGENT_V_HOME=${HOME} agent-v report ${id}   then   … accept ${id} --artifact <sha>`,
  Done: "done: the artifact was delivered to the demo repository and an episode was recorded in the demo home's memory",
} as Record<string, string>)[mode] ?? "";
if (cmd === "new" && a && b) {
  const sv = demoSupervisor(demoConfig(a, b));
  const id = await sv.createTask({ projectId: "demo-fixture", title: "Add a version endpoint", description: "Add GET /api/version returning the application version, with meaningful tests." });
  process.stdout.write(`created ${id} in ${HOME}\nnext: node examples/zero-quota-demo/demo.ts run ${id} ${a} ${b}\n`);
} else if (cmd === "run" && a && b && c) {
  const s = await demoSupervisor(demoConfig(b, c)).run(a);
  process.stdout.write(`${a} → ${s.mode}${s.modeReason ? ` (${s.modeReason})` : ""}\n${next(a, s.mode)}\n`);
} else {
  process.stderr.write("usage: demo.ts new <agentServerUrl> <keyFile> | demo.ts run <taskId> <agentServerUrl> <keyFile>\n");
  process.exitCode = 2;
}
