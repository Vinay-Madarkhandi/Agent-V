// X0: ONE experiment = one ordinary Supervisor task on one challenge, in a fresh disposable experiment home, with or
// without a candidate skill bundle. Runs in a child process (child.ts) so global state and crashes stay contained.
//
// The engineer's role is played by the mechanical HARNESS, and only for plan approval (journaled `by: "harness"`,
// refused outside experiment homes). Questions, escalations and anything else that would need a human end the
// experiment as `needs-human`: that is a measured human intervention, never answered by the harness.
//
// Scoring is mechanical and independent of what the Supervisor or the learner claims:
//   correctness     the learner's hidden oracle, overlaid on exactly the delivered candidate (in the jail);
//   test strength   the tests the SUPERVISOR wrote, run against the learner's reference + each planted mutant;
//   test validity   the same tests must pass on reference alone (wrong tests are reported, not rewarded);
//   resources       Reasoner calls, worker turns, verification runs, gate rejections, wall time, observed models.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, saveConfig, supervisorHome, type Budgets, type ProjectConfig, type SupervisorConfig, type VerifyCommand } from "../config.ts";
import { Journal } from "../journal.ts";
import { emptyTask, reduce, type Mode, type TaskState } from "../state.ts";
import type { Supervisor } from "../supervisor.ts";
import type { VerifyRunner } from "../verify.ts";
import { redact } from "../util/misc.ts";
import { patchPaths } from "../project/integration.ts";
import { applyPatch, loadChallenge, materializeBase, overlay, runTests, validateChallenge, type Validation } from "./challenge.ts";
import { assertExperimentHome } from "./home.ts";

export interface ExperimentJob {
  /** sweep: after a kill or crash, stop every worker the experiment home recorded or launched (child.ts). */
  op: "validate" | "run" | "sweep";
  experimentId: string;
  /** The BROKER's immutable copy of the challenge (never the learner's live workspace). */
  challengeDir: string;
  skills?: { sha: string; text: string };
  verify: VerifyCommand;
  budgets: Partial<Budgets>;
  agentServer: { url: string; apiKeyFile: string };
  maxSteps: number;
  /** Module exporting `makeSupervisor` and `makeRunner` (live: experiment/live-driver.ts; tests: a fixture driver). */
  driver: string;
  /** Driver options (live: adapter home, token file path, models). Paths only; never secret values. */
  driverOptions?: Record<string, string>;
  /** Faults for recovery tests only. */
  crash?: "after-task-created";
}

export interface ExperimentDriver {
  makeSupervisor(o: { cfg: SupervisorConfig; skills?: { sha: string; text: string }; challenge: { title: string; task: string; digest: string }; options?: Record<string, string> }): Supervisor;
  makeRunner(experimentId: string): VerifyRunner;
}

export interface ExperimentResult {
  op: "validate" | "run" | "sweep"; experimentId: string; challengeDigest: string; skills: string | "none";
  validation?: Validation;
  /** `uncertain`: an interrupted experiment whose workers could not be confirmed stopped (the broker halts). */
  outcome?: "ready-for-review" | "needs-human" | "failed" | "budget" | "error" | "uncertain";
  sweep?: { conversationsInterrupted: number; workers: { workerId: string; quiescent: boolean }[]; quiescent: boolean };
  mode?: Mode; modeReason?: string;
  correctness?: { oraclePassed: boolean; failed: string[]; tests: number };
  testStrength?: { supervisorTests: string[]; mutantsKilled: number; mutants: number; validOnReference: boolean; perMutant: { name: string; killed: boolean }[] };
  resources?: { reasonerCalls: number; workerTurns: number; verificationRuns: number; gateRejections: number; questions: number; escalations: number; wallMs: number };
  models?: { reasoner: string[]; worker: string[] };
  /** Repeated gate codes in the task (the input Learning v1 turns into procedure candidates; used by the prescribed arm). */
  gateCodes?: Record<string, number>;
  summary: string;
  taskId?: string;
  error?: string;
}

const readState = (taskDir: string): TaskState => Journal.peek(taskDir, reduce, emptyTask);

export async function runExperiment(job: ExperimentJob, d: ExperimentDriver): Promise<ExperimentResult> {
  assertExperimentHome("an experiment");
  const home = supervisorHome();
  const c = loadChallenge(job.challengeDir);
  const base: ExperimentResult = { op: job.op, experimentId: job.experimentId, challengeDigest: c.digest, skills: job.skills?.sha ?? "none", summary: "" };
  const runner = d.makeRunner(job.experimentId);
  const work = join(home, "work");
  if (job.op === "validate") {
    const v = await validateChallenge(c, runner, job.verify, work);
    return { ...base, validation: v, summary: v.valid ? `valid: base fails the oracle, the reference passes, ${v.mutants.length} mutant(s) killed` : `INVALID: ${v.reasons.join("; ")}` };
  }
  // A run always re-validates first: an invalid challenge never costs a Supervisor task.
  const v = await validateChallenge(c, runner, job.verify, work);
  if (!v.valid) return { ...base, validation: v, outcome: "error", summary: `INVALID challenge, not run: ${v.reasons.join("; ")}` };
  const repo = realpathSync(await materializeBase(c, join(home, "repos", "challenge")));
  const project: ProjectConfig = { id: "challenge", path: repo, kind: "fixture", verify: [job.verify], egress: [], forbiddenPaths: ["pom.xml", ".mvn/**"], testGlobs: ["src/test/**/*.java"], mavenReadOnlyTail: true, jvmAttach: false };
  const cfg: SupervisorConfig = { ...defaultConfig(), agentServer: job.agentServer, projects: [project], budgets: { ...defaultConfig().budgets, ...job.budgets } };
  saveConfig(cfg); // no `learning` key: Learning v1 is never enabled in an experiment home
  const sv = d.makeSupervisor({ cfg, ...(job.skills ? { skills: job.skills } : {}), challenge: { title: c.title, task: c.task, digest: c.digest }, ...(job.driverOptions ? { options: job.driverOptions } : {}) });
  const started = Date.now();
  const taskId = await sv.createTask({ projectId: project.id, title: c.title, description: c.task });
  if (job.crash === "after-task-created") process.exit(70);
  let s: TaskState = readState(join(home, "tasks", taskId));
  for (let i = 0; i < job.maxSteps; i++) {
    s = await sv.run(taskId);
    if (s.mode === "AwaitingApproval" && s.plan?.status === "draft") { await sv.approve(taskId, { harness: true, expect: { planVersion: s.plan.version } }); continue; }
    break;
  }
  s = readState(join(home, "tasks", taskId));
  const entries = Journal.readEntries(join(home, "tasks", taskId, "journal.jsonl"), { repair: false }).entries;
  const models = { reasoner: [] as string[], worker: [] as string[] };
  const gateCodes: Record<string, number> = {};
  for (const e of entries) {
    const dd = e.data as { role?: "reasoner" | "worker"; resolved?: string; problems?: { code: string }[] };
    if (e.type === "model.observed" && dd.role && dd.resolved && !models[dd.role].includes(dd.resolved)) models[dd.role].push(dd.resolved);
    if (e.type === "gate.rejected") for (const p of dd.problems ?? []) gateCodes[p.code] = (gateCodes[p.code] ?? 0) + 1;
  }
  const resources = {
    reasonerCalls: s.used.reasonerCalls, workerTurns: s.used.workerTurns, verificationRuns: s.used.verificationRuns,
    gateRejections: entries.filter((e) => e.type === "gate.rejected").length,
    questions: entries.filter((e) => e.type === "questions.asked").length,
    escalations: entries.filter((e) => e.type === "mode.changed" && (e.data as { mode: string }).mode === "Waiting").length,
    wallMs: Date.now() - started,
  };
  const outcome: ExperimentResult["outcome"] = s.mode === "ReadyForReview" ? "ready-for-review" : s.mode === "Waiting" ? "needs-human" : ["Failed", "Cancelled"].includes(s.mode) ? "failed" : s.mode === "AwaitingApproval" ? "budget" : "failed";
  const out: ExperimentResult = { ...base, validation: v, outcome, mode: s.mode, modeReason: s.modeReason, resources, models, gateCodes, taskId, summary: "" };
  const cand = s.verifications.at(-1)?.candidate;
  if (outcome === "ready-for-review" && cand && existsSync(cand.patchFile)) {
    const patch = readFileSync(cand.patchFile, "utf8");
    const dir = join(work, "scored");
    await materializeBase(c, dir);
    if (patch.trim()) await applyPatch(dir, patch, "candidate");
    const tests = Object.fromEntries(patchPaths(patch).filter((p) => p.startsWith("src/test/") && existsSync(join(dir, p))).map((p) => [p, readFileSync(join(dir, p), "utf8")]));
    overlay(dir, c.oracle);
    const o = await runTests(runner, job.verify, dir);
    out.correctness = { oraclePassed: o.ok, failed: o.failed, tests: o.tests };
    // The Supervisor's own tests against the learner's reference, then against each planted defect.
    const refDir = join(work, "tests-on-reference");
    await materializeBase(c, refDir);
    await applyPatch(refDir, c.reference, "reference");
    overlay(refDir, tests);
    const onRef = Object.keys(tests).length ? await runTests(runner, job.verify, refDir) : undefined;
    const perMutant: { name: string; killed: boolean }[] = [];
    for (const m of c.mutants) {
      const md = join(work, `tests-on-${m.name}`);
      await materializeBase(c, md);
      await applyPatch(md, c.reference, "reference");
      await applyPatch(md, m.patch, m.name);
      overlay(md, tests);
      perMutant.push({ name: m.name, killed: Object.keys(tests).length > 0 && !(await runTests(runner, job.verify, md)).ok });
    }
    out.testStrength = { supervisorTests: Object.keys(tests), mutantsKilled: perMutant.filter((m) => m.killed).length, mutants: perMutant.length, validOnReference: !!onRef?.ok, perMutant };
  }
  const report = redact(s.report ?? "").slice(0, 3000);
  out.summary = [
    `outcome ${outcome} (mode ${s.mode}${s.modeReason ? `: ${redact(s.modeReason).slice(0, 200)}` : ""})`,
    out.correctness ? `oracle ${out.correctness.oraclePassed ? "PASSED" : `FAILED (${out.correctness.failed.join(", ")})`}` : "oracle not run (no reviewable candidate)",
    out.testStrength ? `Supervisor tests killed ${out.testStrength.mutantsKilled}/${out.testStrength.mutants} planted mutants; valid on reference: ${out.testStrength.validOnReference}` : "",
    `resources: ${JSON.stringify(resources)}`,
    Object.keys(gateCodes).length ? `gate rejections by code: ${JSON.stringify(gateCodes)}` : "",
    report ? `Supervisor report (redacted):\n${report}` : "",
  ].filter(Boolean).join("\n");
  return out;
}

/** Child-process entry: `node child.ts <job.json> <result.json>` with SUPERVISOR_HOME set to a marked experiment home. */
/**
 * After a kill or crash: interrupt every worker conversation the home's journals recorded, and stop every worker
 * process tree the home launched (worker dirs exist BEFORE their conversation is created, so a worker launched
 * concurrently with the kill is still found). Quiescent only if every worker is confirmed stopped.
 */
export async function sweepExperimentHome(agentServer: ExperimentJob["agentServer"]): Promise<NonNullable<ExperimentResult["sweep"]>> {
  assertExperimentHome("an experiment sweep");
  const home = supervisorHome();
  const { readdirSync } = await import("node:fs");
  const { sweepWorker } = await import("../worker/jail.ts");
  const { AgentServerWorker } = await import("../worker/agent-server.ts");
  const conv = new Set<string>();
  const tasks = join(home, "tasks");
  for (const t of existsSync(tasks) ? readdirSync(tasks) : []) {
    for (const e of Journal.readEntries(join(tasks, t, "journal.jsonl"), { repair: false }).entries) if (e.type === "worker.created") conv.add(String((e.data as { conversationId: string }).conversationId));
  }
  let interrupted = 0;
  if (agentServer.url) { const a = new AgentServerWorker(agentServer.url, agentServer.apiKeyFile); for (const id of conv) { try { await a.interrupt(id); interrupted++; } catch { /* idle or gone: its processes are swept below */ } } }
  const workers: { workerId: string; quiescent: boolean }[] = [];
  // Every worker the home knows of, by either of its directories (private dir, or run dir with its process records).
  const ls = (d: string) => (existsSync(d) ? readdirSync(d) : []);
  for (const id of [...new Set([...ls(join(home, "workers")), ...ls(join(home, "run", "workers"))])].sort()) {
    try { workers.push({ workerId: id, quiescent: (await sweepWorker(id, home)).quiescent }); } catch { workers.push({ workerId: id, quiescent: false }); }
  }
  return { conversationsInterrupted: interrupted, workers, quiescent: workers.every((w) => w.quiescent) };
}

export async function childMain(jobFile: string, resultFile: string): Promise<void> {
  const job = JSON.parse(readFileSync(jobFile, "utf8")) as ExperimentJob;
  if (job.op === "sweep") {
    let r: ExperimentResult;
    try { const sweep = await sweepExperimentHome(job.agentServer); r = { op: "sweep", experimentId: job.experimentId, challengeDigest: "", skills: "none", sweep, outcome: sweep.quiescent ? "budget" : "uncertain", summary: "" }; }
    catch (e) { r = { op: "sweep", experimentId: job.experimentId, challengeDigest: "", skills: "none", outcome: "uncertain", summary: `sweep failed: ${redact((e as Error).message).slice(0, 300)}` }; }
    writeFileSync(resultFile, JSON.stringify(r, null, 1));
    return;
  }
  const d = (await import(job.driver)) as { default: ExperimentDriver } & ExperimentDriver;
  const driver: ExperimentDriver = d.default ?? d;
  let r: ExperimentResult;
  try { r = await runExperiment(job, driver); }
  catch (e) { r = { op: job.op, experimentId: job.experimentId, challengeDigest: "", skills: job.skills?.sha ?? "none", outcome: "error", error: redact((e as Error).message).slice(0, 1000), summary: `experiment error: ${redact((e as Error).message).slice(0, 500)}` }; }
  writeFileSync(resultFile, JSON.stringify(r, null, 1));
}
