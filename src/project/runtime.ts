// Project orchestration (Stage 4a): production wiring. The Supervisor itself is the task engine (no other execution
// engine), and the project acceptance suite runs in the same worker jail as task verification: worker-written code
// is never executed on the host, and the acceptance runner cannot read the project directory (where the suite and the
// project journal live) or any held-out root.
import { createHash } from "node:crypto";
import type { SandboxProvider } from "../sandbox/sandbox.ts";
import type { Supervisor } from "../supervisor.ts";
import type { VerifyRunner } from "../verify.ts";
import { prepareWorker } from "../worker/jail.ts";
import { exec } from "../util/misc.ts";
import { projectDir, type TaskEngine } from "./orchestrator.ts";

export const supervisorEngine = (sv: Supervisor): TaskEngine => ({
  createTask: (o) => sv.createTask(o),
  run: async (id) => { const s = await sv.run(id); return { mode: s.mode, modeReason: s.modeReason }; },
});

/** Acceptance commands in the jail, offline: the proxy port is closed, so only the read-only Maven tail is available. */
export function jailedAcceptanceRunner(sandbox: SandboxProvider, projectId: string): VerifyRunner {
  const workerId = `acc-${createHash("sha256").update(projectId).digest("hex").slice(0, 10)}`;
  return {
    run: async (argv, cwd, timeoutMs, extraEnv) => {
      const w = prepareWorker(sandbox, { workerId, engine: "fake", repo: cwd, readOnly: false, inner: [], proxyPort: 9, mavenReadOnlyTail: true, extraReadDenied: [projectDir(projectId)] });
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", ...w.spec.env, ...(extraEnv ?? {}) };
      const r = await exec([...sandbox.wrap(w.spec.sandboxArtifact, []), ...argv], { cwd, env, timeoutMs, maxBytes: 8 * 1024 * 1024 });
      return { code: r.code, timedOut: r.timedOut, durationMs: r.durationMs, output: `${r.stdout}\n${r.stderr}` };
    },
  };
}
