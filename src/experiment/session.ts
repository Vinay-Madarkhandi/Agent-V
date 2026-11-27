// X0: the LEARNER session. An ordinary jailed worker conversation (Claude Code live; the scripted fake ACP agent in
// validation), created through the existing Agent Server adapter, whose repository is the learner's WORKSPACE.
// The jail (not the prompt) enforces the boundary: it may write only the workspace; the broker root, every Supervisor
// home, the Supervisor's configuration and secrets, and every held-out root are unreadable; egress is the provider only.
// No learning procedure is prescribed: one opening message (the workspace README), then, as in the paper, a
// continuation message with the remaining budgets until the turn or experiment budget is spent.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { EngineSpec } from "../orchestration/runtime.ts";
import type { SandboxProvider } from "../sandbox/sandbox.ts";
import { EgressProxy, freePort } from "../sandbox/egress-proxy.ts";
import type { WorkerAdapter } from "../worker/agent-server.ts";
import { prepareWorker, sweepWorker } from "../worker/jail.ts";
import { sleep } from "../util/misc.ts";
import { readFileSync } from "node:fs";
import { UNKNOWN } from "../core/provenance.ts";
import type { ExperimentBroker } from "./broker.ts";

export interface SessionConfig {
  broker: ExperimentBroker; adapter: WorkerAdapter; sandbox: SandboxProvider; engine: EngineSpec;
  /** Learner turns (the opening one included). */
  turns: number; pollMs: number; turnTimeoutMs: number;
  /** Extra read denials (e.g. every real Supervisor home on this machine). */
  extraReadDenied?: string[];
  log?: (m: string) => void;
}

export interface SessionResult {
  turns: number; ended: "turn-budget" | "experiment-budget" | "wall-clock" | "turn-failed" | "halted"; frozen?: { sha: string }; conversationId: string;
  /** The learner's model as its adapter reported it (relay-recorded, Stage 2b), or "unknown": never asked of the agent. */
  learnerModel: string;
}

export async function runLearnerSession(c: SessionConfig): Promise<SessionResult> {
  const b = c.broker;
  b.initWorkspace();
  const workerId = `learner-${randomUUID().slice(0, 8)}`;
  const conversationId = randomUUID();
  const proxyPort = await freePort();
  const proxy = new EgressProxy(c.engine.egress, join(b.c.root, "learner-egress.jsonl"));
  await proxy.listen(proxyPort);
  try {
    const w = prepareWorker(c.sandbox, {
      workerId, engine: c.engine.name, repo: b.c.workspace, readOnly: false, inner: c.engine.inner, proxyPort, mavenReadOnlyTail: false,
      extraReadable: c.engine.extraReadable ?? [],
      // The broker's own state is never readable to the learner. The broker's Supervisor home (which holds this worker's
      // own private directory) is covered by the standard denials (tasks, memory, configuration, secrets, locks, ...);
      // held-out roots are always denied; other real homes are passed in `extraReadDenied`.
      extraReadDenied: [b.c.root, ...(c.extraReadDenied ?? [])],
      ...(c.engine.envFor ? { extraEnv: c.engine.envFor("implementer", workerId) } : {}),
      ...(c.engine.adapter ? { adapter: c.engine.adapter } : {}),
      ...(c.engine.tokenFile ? { tokenFile: c.engine.tokenFile } : {}),
    });
    await c.adapter.create({ conversationId, acpServer: c.engine.acpServer, acpCommand: w.acpCommand, cwd: b.c.workspace, tags: { svrole: "learner", svexperiment: workerId }, title: `[EXPERIMENT LEARNER ${workerId}]` });
    let ended: SessionResult["ended"] = "turn-budget";
    let turns = 0;
    for (; turns < c.turns; turns++) {
      const st = b.status();
      if (b.j.state.halted) { ended = "halted"; break; }
      if (turns > 0 && st.experimentsLeft <= 0) { ended = "experiment-budget"; break; }
      if (st.wallClockLeftMs <= 0) { ended = "wall-clock"; break; }
      const text = turns === 0
        ? "Begin. Read README.md in your working directory: it states your objective, your primitives and your budgets."
        : `Keep working. Revise your skill artifacts further. Turns remaining: ${c.turns - turns}. Experiments remaining: ${st.experimentsLeft}. Revisions remaining: ${st.revisionsLeft}.`;
      const ok = await turn(c, conversationId, text);
      if (!ok) { ended = "turn-failed"; break; }
    }
    await b.service();
    await sweepWorker(workerId, b.c.workspace).catch(() => undefined);
    let learnerModel = UNKNOWN;
    try { const m = JSON.parse(readFileSync(join(w.runDir, "model.json"), "utf8")) as { currentModelId?: unknown }; if (typeof m.currentModelId === "string" && m.currentModelId) learnerModel = m.currentModelId.slice(0, 200); } catch { /* not reported */ }
    b.recordLearner({ workerId, conversationId, engine: c.engine.name, model: learnerModel, turns, ended });
    const frozen = b.freeze(`learner session ${workerId} (${turns} turns, ended: ${ended}; learner model ${learnerModel})`);
    return { turns, ended, conversationId, learnerModel, ...(frozen ? { frozen } : {}) };
  } finally {
    await proxy.close().catch(() => undefined);
  }
}

/** One learner turn; the broker is serviced while the learner waits on its own experiment requests. */
async function turn(c: SessionConfig, conversationId: string, text: string): Promise<boolean> {
  const nonce = randomUUID().slice(0, 12);
  await c.adapter.queue(conversationId, `[sv:${nonce}] ${text}`);
  await c.adapter.run(conversationId);
  const deadline = Date.now() + c.turnTimeoutMs;
  while (Date.now() < deadline) {
    await c.broker.service();
    const s = await c.adapter.snapshot(conversationId, { nonce });
    if (s.after?.errorCode) { c.log?.(`learner turn failed: ${s.after.errorCode} ${s.after.errorDetail ?? ""}`); return false; }
    if (s.after?.finished || (s.message && s.lastPrompted === s.message.id && !s.inflight && s.executionStatus !== "running" && s.after && (s.after.toolCalls > 0 || s.after.finalText))) return true;
    await sleep(c.pollMs);
  }
  await c.adapter.interrupt(conversationId).catch(() => undefined);
  c.log?.("learner turn timed out");
  return false;
}
