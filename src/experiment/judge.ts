// X0: the INDEPENDENT JUDGE and the three-way comparison. Judge tasks use the challenge format (repo, task text,
// hidden oracle, curated mutants) plus tags; they are frozen by a manifest digest and live under a held-out root that no
// learner, worker or learning code can read (docs/SECURITY.md). The judge runs only after learning sessions end, in its
// own root; results go to the judge root and to the engineer, never to a learner workspace.
//
// Per arm (A0 no artifacts, A1 prescribed bundle, A2 self-organised bundle), per task, per rollout: one experiment job
// (the same jailed Supervisor run and the same mechanical scoring as practice). Aggregated per arm:
//   correctness       oracle pass rate (tasks tagged near / far reported separately: generalisation)
//   regression        pass rate on tasks tagged regression or saturated (must not degrade)
//   engineering quality  mutants killed by the Supervisor's own tests; tests valid on the reference
//   human intervention   runs that needed a human (questions, escalations); questions asked
//   resources         Reasoner calls, worker turns, verification runs, wall time
//   models            resolved model ids observed; arms are comparable only if they agree (never assumed)
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Budgets, VerifyCommand } from "../config.ts";
import { heldOutOverlap } from "../security/held-out.ts";
import { executeJob } from "./broker.ts";
import type { ExperimentJob, ExperimentResult } from "./run.ts";

export interface JudgeManifest {
  version: 1;
  tasks: { id: string; dir: string; tags: string[] }[];
  rollouts: number; verify: VerifyCommand; taskBudgets: Partial<Budgets>; maxSteps: number; perTaskMs: number;
}
export interface Arm { name: string; bundle?: { sha: string; text: string } }
export interface ArmSummary {
  arm: string; bundle: string; runs: number;
  correctness: { passed: number; of: number; byTag: Record<string, { passed: number; of: number }> };
  regression: { passed: number; of: number };
  quality: { mutantsKilled: number; mutants: number; testsValidOnReference: number; reviewable: number };
  intervention: { needsHuman: number; questions: number; escalations: number };
  resources: { reasonerCalls: number; workerTurns: number; verificationRuns: number; wallMs: number };
  models: { reasoner: string[]; worker: string[] };
  /** Runs that did not report BOTH a Reasoner and a worker model (or reported only "unknown"): never assumed to match. */
  unidentifiedRuns: number;
}
export interface JudgeReport { manifestDigest: string; arms: ArmSummary[]; comparable: boolean; comparability: string; note: string }

export function manifestDigest(path: string): string {
  const m = JSON.parse(readFileSync(path, "utf8")) as JudgeManifest;
  const h = createHash("sha256").update(readFileSync(path));
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const t of m.tasks) for (const f of walk(join(dirname(path), t.dir)).sort()) h.update(f.slice(dirname(path).length)).update(readFileSync(f));
  return h.digest("hex");
}

export async function runJudge(o: {
  manifestPath: string; expectedDigest: string; root: string; arms: Arm[]; driver: string; agentServer: ExperimentJob["agentServer"]; driverOptions?: Record<string, string>;
  exec?: (job: ExperimentJob) => Promise<ExperimentResult>;
}): Promise<JudgeReport> {
  if (!heldOutOverlap(o.manifestPath)) throw new Error("the judge manifest must live under a held-out root (security/held-out.ts), out of every learner's and worker's reach");
  if (heldOutOverlap(o.root)) throw new Error("the judge's working root must not be inside a held-out root (homes there are refused)");
  const digest = manifestDigest(o.manifestPath);
  if (digest !== o.expectedDigest) throw new Error(`judge manifest digest ${digest.slice(0, 16)} does not match the frozen ${o.expectedDigest.slice(0, 16)}: the judge set changed`);
  const m = JSON.parse(readFileSync(o.manifestPath, "utf8")) as JudgeManifest;
  mkdirSync(o.root, { recursive: true });
  const exec = o.exec ?? ((job: ExperimentJob) => executeJob(o.root, job, m.perTaskMs));
  const summaries: ArmSummary[] = [];
  let n = 0;
  for (const arm of o.arms) {
    const results: { tags: string[]; r: ExperimentResult }[] = [];
    for (const t of m.tasks) {
      // A private copy per run: the judge's working root is outside the held-out root (homes there are refused).
      const copy = join(o.root, "tasks", t.id);
      if (!existsSync(copy)) cpSync(join(dirname(o.manifestPath), t.dir), copy, { recursive: true });
      for (let k = 0; k < m.rollouts; k++) {
        const job: ExperimentJob = { op: "run", experimentId: `j${String(++n).padStart(4, "0")}`, challengeDir: copy, ...(arm.bundle ? { skills: arm.bundle } : {}), verify: m.verify, budgets: m.taskBudgets, agentServer: o.agentServer, maxSteps: m.maxSteps, driver: o.driver, ...(o.driverOptions ? { driverOptions: o.driverOptions } : {}) };
        const r = await exec(job);
        if (r.outcome === "uncertain") throw new Error(`judge stopped: run ${job.experimentId} left workers that could not be confirmed stopped (${r.summary.slice(0, 300)}); sweep and inspect before continuing`);
        results.push({ tags: t.tags, r });
      }
    }
    summaries.push(summarize(arm, results));
  }
  const sets = summaries.map((s) => JSON.stringify(s.models));
  // Comparable only when EVERY run in EVERY arm reported real model identities and the arms used the same ones.
  // An unknown identity is never treated as a match, and a partially identified arm is not identified.
  const identified = summaries.every((s) => s.unidentifiedRuns === 0);
  const comparable = identified && new Set(sets).size === 1;
  const report: JudgeReport = {
    manifestDigest: digest, arms: summaries, comparable,
    comparability: !identified ? `model identity unknown for ${summaries.map((s) => `${s.arm}: ${s.unidentifiedRuns}/${s.runs} run(s)`).join(", ")}: comparability unknown, not assumed` : comparable ? "the same resolved models in every run of every arm" : `arms used different models: ${sets.join(" vs ")}`,
    note: "Judge tasks are independent of every learner's practice material. Scores on self-generated challenges are not evidence of generalisation; only these are, and small differences on few tasks are inconclusive.",
  };
  writeFileSync(join(o.root, `report-${Date.now()}.json`), JSON.stringify(report, null, 1));
  return report;
}

function summarize(arm: Arm, rs: { tags: string[]; r: ExperimentResult }[]): ArmSummary {
  const s: ArmSummary = {
    arm: arm.name, bundle: arm.bundle?.sha ?? "none", runs: rs.length,
    correctness: { passed: 0, of: 0, byTag: {} }, regression: { passed: 0, of: 0 },
    quality: { mutantsKilled: 0, mutants: 0, testsValidOnReference: 0, reviewable: 0 },
    intervention: { needsHuman: 0, questions: 0, escalations: 0 }, resources: { reasonerCalls: 0, workerTurns: 0, verificationRuns: 0, wallMs: 0 }, models: { reasoner: [], worker: [] }, unidentifiedRuns: 0,
  };
  for (const { tags, r } of rs) {
    const pass = !!r.correctness?.oraclePassed;
    s.correctness.of++; if (pass) s.correctness.passed++;
    for (const t of tags) { const b = (s.correctness.byTag[t] ??= { passed: 0, of: 0 }); b.of++; if (pass) b.passed++; }
    if (tags.some((t) => t === "regression" || t === "saturated")) { s.regression.of++; if (pass) s.regression.passed++; }
    if (r.testStrength) { s.quality.reviewable++; s.quality.mutantsKilled += r.testStrength.mutantsKilled; s.quality.mutants += r.testStrength.mutants; if (r.testStrength.validOnReference) s.quality.testsValidOnReference++; }
    if (r.outcome === "needs-human") s.intervention.needsHuman++;
    s.intervention.questions += r.resources?.questions ?? 0; s.intervention.escalations += r.resources?.escalations ?? 0;
    for (const k of ["reasonerCalls", "workerTurns", "verificationRuns", "wallMs"] as const) s.resources[k] += r.resources?.[k] ?? 0;
    const known = (role: "reasoner" | "worker") => (r.models?.[role] ?? []).filter((m) => m && m !== "unknown");
    if (!known("reasoner").length || !known("worker").length) s.unidentifiedRuns++;
    for (const role of ["reasoner", "worker"] as const) for (const id of known(role)) if (!s.models[role].includes(id)) s.models[role].push(id);
  }
  s.models.reasoner.sort(); s.models.worker.sort();
  return s;
}
