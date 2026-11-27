// X0: self-organised experimental learning, deterministic parts (no Agent Server, no model, no Maven): authorization
// isolation, challenge structure, the broker's budgets, versioning, refusals and restart recovery, candidate isolation,
// the judge's protections and comparability rule, the prescribed loop, and context injection. The end-to-end run with
// the real jail, Agent Server, Maven and a scripted fake learner is test/it/experiment.it.test.ts.
import { describe, expect, it, beforeEach, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, paths } from "../src/config.ts";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { Supervisor } from "../src/supervisor.ts";
import { assembleContext } from "../src/context/assembler.ts";
import { reviewBrief } from "../src/evidence/review.ts";
import { extractFromTask } from "../src/learning/extract.ts";
import { isExperimentHome, markExperimentHome, NotAnExperimentHome } from "../src/experiment/home.ts";
import { ChallengeInvalid, loadChallenge } from "../src/experiment/challenge.ts";
import { BrokerCrash, ExperimentBroker, OBJECTIVE, type BrokerConfig } from "../src/experiment/broker.ts";
import { manifestDigest, runJudge } from "../src/experiment/judge.ts";
import { consolidatedProcedures, runPrescribed } from "../src/experiment/prescribed.ts";
import type { ExperimentJob, ExperimentResult } from "../src/experiment/run.ts";

const prevHome = process.env.SUPERVISOR_HOME;
beforeEach(() => { process.env.SUPERVISOR_HOME = mkdtempSync(join(tmpdir(), "sv-x0-home-")); });
afterAll(() => { if (prevHome === undefined) delete process.env.SUPERVISOR_HOME; else process.env.SUPERVISOR_HOME = prevHome; delete process.env.SUPERVISOR_HELD_OUT; });

const write = (root: string, files: Record<string, string>) => { for (const [p, t] of Object.entries(files)) { mkdirSync(join(root, p, ".."), { recursive: true }); writeFileSync(join(root, p), t); } };
const CHALLENGE = { "challenge.json": JSON.stringify({ title: "Clamp", task: "Implement Clamp.clamp" }), "repo/pom.xml": "<project/>\n", "repo/src/main/java/demo/Clamp.java": "class Clamp {}\n", "reference.patch": "diff --git a/x b/x\n", "oracle/src/test/java/demo/OracleTest.java": "class OracleTest {}\n", "mutants/m1.patch": "diff --git a/y b/y\n" };
const stubDeps = () => ({ cfg: defaultConfig(), reasoner: {} as never, sandbox: {} as never, adapter: {} as never, memory: {} as never, engines: {}, defaultEngine: "fake" });

describe("X0: experimental authorization isolation", () => {
  it("allows the harness and candidate skills only in a broker-marked experiment home, never in the default home", async () => {
    expect(isExperimentHome()).toBe(false);
    expect(() => new Supervisor({ ...stubDeps(), skills: { sha: "a".repeat(64), text: "x" } } as never)).toThrow(NotAnExperimentHome);
    const sv = new Supervisor(stubDeps() as never);
    await expect(sv.approve("t-nonexistent", { harness: true })).rejects.toThrow(NotAnExperimentHome);
    expect(() => markExperimentHome(join(homedir(), ".openhands", "supervisor"), { experimentId: "x", brokerRoot: "/tmp" })).toThrow(/default professional home/);
    markExperimentHome(process.env.SUPERVISOR_HOME!, { experimentId: "x1", brokerRoot: "/tmp/b" });
    expect(isExperimentHome()).toBe(true);
    expect(() => new Supervisor({ ...stubDeps(), skills: { sha: "a".repeat(64), text: "x" } } as never)).not.toThrow();
  });

  it("never treats a harness decision as the engineer's: no episode decision, no learned candidate", () => {
    const j = new Journal<TaskState>(paths.task("t-harness01"), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    j.append("task.created", { id: "t-harness01", projectId: "challenge", title: "t", description: "d", constraints: [], budgets: DEFAULT_BUDGETS });
    j.append("plan.proposed", { plan: { version: 1, approach: "a", steps: [], criteria: [], touchSet: [], risks: [], alternatives: [], memoryCited: [], status: "draft" } });
    j.append("plan.approved", { version: 1 });
    j.append("decision.recorded", { id: "d1", text: "[experiment harness, not the engineer] Plan v1 approved mechanically: a", by: "harness", at: "2026-01-01T00:00:00Z" });
    j.snapshot();
    const { entries } = Journal.readEntries(join(paths.task("t-harness01"), "journal.jsonl"));
    const x = extractFromTask(j.state, entries, new Map());
    expect(x.candidates).toEqual([]);
    expect(j.state.decisions.filter((d) => d.by === "user")).toEqual([]);
  });
});

describe("X0: challenges are untrusted input", () => {
  it("loads a well-formed challenge and refuses links, missing builds, traversal-free but oversized or empty parts", () => {
    const d = mkdtempSync(join(tmpdir(), "sv-ch-"));
    write(d, CHALLENGE);
    const c = loadChallenge(d);
    expect(c).toMatchObject({ title: "Clamp", mutants: [{ name: "m1.patch" }] });
    expect(c.digest).toMatch(/^[0-9a-f]{64}$/);
    symlinkSync("/etc/hosts", join(d, "repo", "hosts"));
    expect(() => loadChallenge(d)).toThrow(/symbolic link/);
    const f = mkdtempSync(join(tmpdir(), "sv-ch-"));
    write(f, Object.fromEntries(Object.entries(CHALLENGE).filter(([k]) => k !== "repo/pom.xml")));
    expect(() => loadChallenge(f)).toThrow(/pom.xml is required/);
    const g = mkdtempSync(join(tmpdir(), "sv-ch-"));
    write(g, { ...CHALLENGE, "repo/big.txt": "x".repeat(2_100_000) });
    expect(() => loadChallenge(g)).toThrow(ChallengeInvalid);
  });
});

describe("X0: the experiment broker", () => {
  let n = 0;
  const mk = (over: Partial<BrokerConfig> = {}, calls: ExperimentJob[] = []) => {
    const root = mkdtempSync(join(tmpdir(), "sv-xb-")), workspace = mkdtempSync(join(tmpdir(), "sv-xw-"));
    const exec = async (job: ExperimentJob): Promise<ExperimentResult> => { calls.push(job); return { op: job.op, experimentId: job.experimentId, challengeDigest: "d", skills: job.skills?.sha ?? "none", outcome: job.op === "run" ? "ready-for-review" : undefined, validation: { valid: true, reasons: [], base: {} as never, reference: {} as never, mutants: [] }, summary: "ok" }; };
    const b = new ExperimentBroker({ root, workspace, budgets: { experiments: 2, validations: 1, revisions: 1, wallClockMs: 3_600_000, perExperimentMs: 60_000 }, verify: { id: "t", argv: ["true"], timeoutMs: 1000 }, agentServer: { url: "", apiKeyFile: "" }, driver: "x", taskBudgets: {}, maxSteps: 4, exec, ...over });
    b.initWorkspace();
    write(workspace, Object.fromEntries(Object.entries(CHALLENGE).map(([k, v]) => [`challenges/c1/${k}`, v])));
    return { b, root, workspace, calls };
  };
  const req = (ws: string, body: object) => { const id = `r${String(++n).padStart(4, "0")}`; writeFileSync(join(ws, "requests", `${id}.json`), JSON.stringify(body)); return id; };
  const result = (ws: string, id: string) => JSON.parse(readFileSync(join(ws, "results", `${id}.json`), "utf8"));

  it("gives the learner a general objective only: no capability hint, no judge, no curriculum", () => {
    const { workspace } = mk();
    const readme = readFileSync(join(workspace, "README.md"), "utf8");
    expect(readme).toBe(OBJECTIVE);
    expect(readme).not.toMatch(/judge|held-out|benchmark|evaluation pack|mutation testing|concurrency|boundary/i);
  });

  it("enforces budgets the learner cannot change, refuses unknown operations and paths outside the workspace", async () => {
    const { b, workspace, calls } = mk();
    const v1 = req(workspace, { op: "validate", challenge: "challenges/c1" });
    const v2 = req(workspace, { op: "validate", challenge: "challenges/c1" });
    const r1 = req(workspace, { op: "run", challenge: "challenges/c1", skills: "none", experiments: 999, budgets: { experiments: 999 } });
    const r2 = req(workspace, { op: "run", challenge: "challenges/c1", skills: "none" });
    const r3 = req(workspace, { op: "run", challenge: "challenges/c1", skills: "none" });
    const bad = [req(workspace, { op: "approve", challenge: "challenges/c1" }), req(workspace, { op: "run", challenge: "../escape" }), req(workspace, { op: "run", challenge: "/etc" })];
    await b.service();
    expect(result(workspace, v1).validation.valid).toBe(true);
    expect(result(workspace, v2)).toMatchObject({ status: "refused", reason: "validation budget exhausted" });
    expect(result(workspace, r1).outcome).toBe("ready-for-review");
    expect(result(workspace, r2).outcome).toBe("ready-for-review");
    expect(result(workspace, r3)).toMatchObject({ status: "refused", reason: "experiment budget exhausted" });
    expect(bad.map((id) => result(workspace, id).status)).toEqual(["refused", "refused", "refused"]);
    expect(calls.map((c) => c.op)).toEqual(["validate", "run", "run"]);
    expect(b.status()).toMatchObject({ experimentsLeft: 0, validationsLeft: 0 });
    // Each handled request is processed exactly once, however often the broker services the mailbox.
    await b.service();
    expect(calls).toHaveLength(3);
  });

  it("versions skills by content, refuses a new version beyond the revision budget, and only accepts Markdown", async () => {
    const { b, workspace, calls, root } = mk({ budgets: { experiments: 5, validations: 1, revisions: 1, wallClockMs: 3_600_000, perExperimentMs: 60_000 } });
    write(workspace, { "skills/testing.md": "Test both bounds." });
    const a = req(workspace, { op: "run", challenge: "challenges/c1", skills: "current" });
    const same = req(workspace, { op: "run", challenge: "challenges/c1", skills: "current" });
    await b.service();
    expect(calls.map((c) => c.skills?.sha)).toEqual([calls[0].skills!.sha, calls[0].skills!.sha]);
    expect(result(workspace, same).outcome).toBe("ready-for-review");
    expect(JSON.parse(readFileSync(join(root, "bundles", calls[0].skills!.sha, "bundle.json"), "utf8"))).toMatchObject({ status: "candidate" });
    write(workspace, { "skills/testing.md": "Test both bounds, and nulls." });
    const over = req(workspace, { op: "run", challenge: "challenges/c1" });
    const old = req(workspace, { op: "run", challenge: "challenges/c1", skills: calls[0].skills!.sha.slice(0, 12) });
    await b.service();
    expect(result(workspace, over).reason).toMatch(/revision budget exhausted/);
    expect(result(workspace, old).skills).toBe(calls[0].skills!.sha);
    writeFileSync(join(workspace, "skills", "run.sh"), "rm -rf /");
    const nonMd = req(workspace, { op: "snapshot" });
    await b.service();
    expect(result(workspace, nonMd).reason).toMatch(/only Markdown files/);
    expect(a).toBeTruthy();
  });

  it("recovers after a crash: an interrupted experiment is recorded, never re-run; pending requests run exactly once", async () => {
    const calls: ExperimentJob[] = [];
    const { b, root, workspace } = mk({ crashAfterStarted: true }, calls);
    const first = req(workspace, { op: "run", challenge: "challenges/c1", skills: "none" });
    await expect(b.service()).rejects.toThrow(BrokerCrash);
    const second = req(workspace, { op: "run", challenge: "challenges/c1", skills: "none" });
    const b2 = new ExperimentBroker({ ...b.c, crashAfterStarted: false, exec: async (job) => { calls.push(job); return { op: job.op, experimentId: job.experimentId, challengeDigest: "d", skills: "none", outcome: "ready-for-review", summary: "ok" }; } });
    expect(result(workspace, first).summary).toMatch(/INTERRUPTED/);
    // Fail closed: its workers were never confirmed stopped, so nothing else runs until an operator clears the halt.
    expect(b2.j.state.halted).toBeTruthy();
    await b2.service();
    expect(calls).toEqual([]);
    expect(result(workspace, second).reason).toMatch(/HALTED/);
    b2.clear("operator swept the experiment home and checked the Agent Server");
    writeFileSync(join(workspace, "requests", `${second}.json`), JSON.stringify({ op: "run", challenge: "challenges/c1", skills: "none" }));
    const again = req(workspace, { op: "run", challenge: "challenges/c1", skills: "none" });
    await b2.service();
    await b2.service();
    expect(calls.map((c) => c.experimentId)).toEqual(["x0002"]);
    expect(result(workspace, again).outcome).toBe("ready-for-review");
    expect(b2.status().experimentsLeft).toBe(0); // the interrupted one still counted
    expect(existsSync(join(root, "results", `${first}.json`))).toBe(true);
  });

  it("keeps learned bundles as candidates in the broker root, outside memory, and requires disjoint roots", () => {
    const { b, root, workspace } = mk();
    write(workspace, { "skills/a.md": "guide" });
    const f = b.freeze("final")!;
    expect(JSON.parse(readFileSync(join(root, "bundles", f.sha, "bundle.json"), "utf8"))).toMatchObject({ status: "candidate" });
    expect(existsSync(join(process.env.SUPERVISOR_HOME!, "memory"))).toBe(false);
    expect(() => new ExperimentBroker({ ...b.c, workspace: join(root, "ws") })).toThrow(/disjoint/);
  });
});

describe("X0: judge and prescribed comparator", () => {
  it("refuses a judge set outside a held-out root or with a changed digest; never assumes comparable models", async () => {
    const ho = mkdtempSync("/tmp/sv-x0-ho-");
    process.env.SUPERVISOR_HELD_OUT = ho;
    write(ho, Object.fromEntries(Object.entries(CHALLENGE).map(([k, v]) => [`judge/t1/${k}`, v])));
    const manifest = join(ho, "judge", "manifest.json");
    writeFileSync(manifest, JSON.stringify({ version: 1, tasks: [{ id: "t1", dir: "t1", tags: ["near", "regression"] }], rollouts: 1, verify: { id: "t", argv: ["true"], timeoutMs: 1 }, taskBudgets: {}, maxSteps: 2, perTaskMs: 1000 }));
    const digest = manifestDigest(manifest);
    const outside = mkdtempSync(join(tmpdir(), "sv-x0-j-"));
    const res = (models: string[]) => async (job: ExperimentJob): Promise<ExperimentResult> => ({ op: "run", experimentId: job.experimentId, challengeDigest: "d", skills: job.skills?.sha ?? "none", outcome: "ready-for-review", correctness: { oraclePassed: !!job.skills, failed: [], tests: 1 }, testStrength: { supervisorTests: [], mutantsKilled: job.skills ? 2 : 1, mutants: 2, validOnReference: true, perMutant: [] }, resources: { reasonerCalls: 3, workerTurns: 1, verificationRuns: 1, gateRejections: 0, questions: 0, escalations: 0, wallMs: 10 }, models: { reasoner: models, worker: models.length ? ["claude-sonnet-x"] : [] }, summary: "" });
    const arms = [{ name: "A0" }, { name: "A2", bundle: { sha: "b".repeat(64), text: "guide" } }];
    const base = { manifestPath: manifest, expectedDigest: digest, root: outside, arms, driver: "x", agentServer: { url: "", apiKeyFile: "" } };
    await expect(runJudge({ ...base, manifestPath: join(outside, "m.json") })).rejects.toThrow(/held-out root/);
    await expect(runJudge({ ...base, expectedDigest: "0".repeat(64) })).rejects.toThrow(/does not match the frozen/);
    const r = await runJudge({ ...base, exec: res(["claude-opus-5-x"]) });
    expect(r.comparable).toBe(true);
    expect(r.arms.map((a) => [a.arm, a.correctness.passed, a.quality.mutantsKilled, a.regression])).toEqual([["A0", 0, 1, { passed: 0, of: 1 }], ["A2", 1, 2, { passed: 1, of: 1 }]]);
    const unknown = await runJudge({ ...base, exec: res([]) });
    expect(unknown).toMatchObject({ comparable: false, comparability: expect.stringContaining("unknown, not assumed") });
  });

  it("runs the fixed reflect-and-revise loop within the same budgets and adds Learning v1 procedures from repeated gate codes", async () => {
    const root = mkdtempSync(join(tmpdir(), "sv-x0-p-"));
    const seen: (string | undefined)[] = [];
    const exec = async (job: ExperimentJob): Promise<ExperimentResult> => { seen.push(job.skills?.text); return { op: "run", experimentId: job.experimentId, challengeDigest: "d", skills: "x", outcome: "ready-for-review", gateCodes: { VERIFICATION_STALE: 1 }, summary: "s" }; };
    const out = await runPrescribed({ root, practice: ["/p1", "/p2"], rounds: 3, experiments: 5, reflector: async (b, rs) => `${b}\nround with ${rs.length} result(s)`.trim(), job: { verify: { id: "t", argv: ["true"], timeoutMs: 1 }, budgets: {}, agentServer: { url: "", apiKeyFile: "" }, maxSteps: 2, driver: "x" }, perExperimentMs: 1000, exec });
    expect(out).toMatchObject({ experiments: 5, revisions: 3 });
    expect(seen[0]).toBeUndefined(); // round 1 starts with no artifacts
    expect(out.text).toContain("Re-run verification after the last change");
    expect(consolidatedProcedures([{ gateCodes: { VERIFICATION_STALE: 2 } } as never])).toEqual([]); // one task is not a repetition across tasks
  });
});

describe("X0: candidate skills reach the Reasoner and reviewer only as labelled, unverified guidance", () => {
  it("adds one labelled section to the Reasoner context and the review brief", () => {
    const s = { ...emptyTask(), id: "t-1", mode: "Clarifying" as const, title: "t", description: "d", plan: { version: 1, approach: "", steps: [], criteria: [], touchSet: [], risks: [], alternatives: [], memoryCited: [], status: "draft" as const } };
    const ctx = assembleContext(s, { allowed: [], projectSummary: "p", now: Date.now(), skills: { sha: "c".repeat(64), text: "Always test both bounds." } });
    expect(ctx.text).toMatch(/## CANDIDATE SKILL ARTIFACTS \(experimental bundle cccccccccccc; unverified guidance, NOT engineer-approved/);
    expect(ctx.text).toContain("Always test both bounds.");
    expect(assembleContext(s, { allowed: [], projectSummary: "p", now: Date.now() }).text).not.toContain("CANDIDATE SKILL");
    expect(reviewBrief(s, { id: "rv", candidateId: "c", artifactSha: "a".repeat(64), criteria: [], requirements: [], scope: "full", focus: [], snapshotPath: "", snapshotStateId: "", at: "" }, { sha: "c".repeat(64), text: "Check bounds." })).toContain("Candidate review guidance (experimental bundle cccccccccccc");
  });
});

describe("X0: an experiment process that dies or overruns", () => {
  it("reports a failed or killed child as such, with no result invented", async () => {
    const root = mkdtempSync(join(tmpdir(), "sv-x0-c-"));
    const ch = mkdtempSync(join(tmpdir(), "sv-ch-"));
    write(ch, CHALLENGE);
    const { executeJob } = await import("../src/experiment/broker.ts");
    const job = (id: string, driver: string): ExperimentJob => ({ op: "validate", experimentId: id, challengeDir: ch, verify: { id: "t", argv: ["true"], timeoutMs: 1000 }, budgets: {}, agentServer: { url: "", apiKeyFile: "" }, maxSteps: 1, driver });
    const broken = await executeJob(root, job("x0001", "/nonexistent/driver.ts"), 60_000);
    expect(broken).toMatchObject({ outcome: "error" });
    expect(broken.summary).toMatch(/failed|error/);
    const slow = join(root, "slow-driver.ts");
    writeFileSync(slow, "await new Promise((r) => setTimeout(r, 60_000));\nexport default {};\n");
    const killed = await executeJob(root, job("x0002", slow), 1500);
    expect(killed).toMatchObject({ outcome: "budget", summary: expect.stringContaining("exceeded its time limit") });
    expect(existsSync(join(root, "homes", "x0002", "experiment-home.json"))).toBe(true); // evidence kept
    expect(killed).toMatchObject({ sweep: { conversationsInterrupted: 0, workers: [], quiescent: true } }); // nothing was launched in this home
  }, 30_000);
});

describe("X0 closure", () => {
  it("never treats unknown or partially reported model identities as matching", async () => {
    const ho = mkdtempSync("/tmp/sv-x0-ho2-");
    process.env.SUPERVISOR_HELD_OUT = ho;
    write(ho, Object.fromEntries(Object.entries(CHALLENGE).map(([k, v]) => [`judge/t1/${k}`, v])));
    write(ho, Object.fromEntries(Object.entries(CHALLENGE).map(([k, v]) => [`judge/t2/${k}`, v])));
    const manifest = join(ho, "judge", "manifest.json");
    writeFileSync(manifest, JSON.stringify({ version: 1, tasks: [{ id: "t1", dir: "t1", tags: ["near"] }, { id: "t2", dir: "t2", tags: ["far"] }], rollouts: 1, verify: { id: "t", argv: ["true"], timeoutMs: 1 }, taskBudgets: {}, maxSteps: 2, perTaskMs: 1000 }));
    const run = (pick: (job: ExperimentJob) => { reasoner: string[]; worker: string[] }) => runJudge({ manifestPath: manifest, expectedDigest: manifestDigest(manifest), root: mkdtempSync(join(tmpdir(), "sv-x0-j2-")), arms: [{ name: "A0" }, { name: "A2", bundle: { sha: "b".repeat(64), text: "g" } }], driver: "x", agentServer: { url: "", apiKeyFile: "" },
      exec: async (job) => ({ op: "run", experimentId: job.experimentId, challengeDigest: "d", skills: "x", outcome: "ready-for-review", models: pick(job), summary: "" }) });
    const both = { reasoner: ["claude-opus-5-5"], worker: ["claude-sonnet-5-5"] };
    expect((await run(() => both)).comparable).toBe(true);
    // The literal "unknown" on both sides is not a match.
    const lit = await run(() => ({ reasoner: ["unknown"], worker: ["unknown"] }));
    expect(lit).toMatchObject({ comparable: false, arms: [{ unidentifiedRuns: 2 }, { unidentifiedRuns: 2 }] });
    // One unidentified run in one arm makes the comparison unknown, even if the identified runs agree.
    const partial = await run((job) => (job.experimentId === "j0004" ? { reasoner: ["claude-opus-5-5"], worker: [] } : both));
    expect(partial.comparable).toBe(false);
    expect(partial.comparability).toContain("A2: 1/2 run(s)");
  });

  it("an uncertain interrupted experiment halts the broker until an operator clears it; the session, judge and comparator stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "sv-xb-")), workspace = mkdtempSync(join(tmpdir(), "sv-xw-"));
    let outcome: ExperimentResult["outcome"] = "uncertain";
    const b = new ExperimentBroker({ root, workspace, budgets: { experiments: 5, validations: 5, revisions: 2, wallClockMs: 3_600_000, perExperimentMs: 60_000 }, verify: { id: "t", argv: ["true"], timeoutMs: 1000 }, agentServer: { url: "", apiKeyFile: "" }, driver: "x", taskBudgets: {}, maxSteps: 2, exec: async (job) => ({ op: job.op, experimentId: job.experimentId, challengeDigest: "d", skills: "none", outcome, summary: "s" }) });
    b.initWorkspace();
    write(workspace, Object.fromEntries(Object.entries(CHALLENGE).map(([k, v]) => [`challenges/c1/${k}`, v])));
    writeFileSync(join(workspace, "requests", "a1.json"), JSON.stringify({ op: "run", challenge: "challenges/c1", skills: "none" }));
    writeFileSync(join(workspace, "requests", "a2.json"), JSON.stringify({ op: "run", challenge: "challenges/c1", skills: "none" }));
    await b.service();
    expect(b.j.state.halted).toMatch(/could not be confirmed stopped/);
    expect(JSON.parse(readFileSync(join(workspace, "results", "a2.json"), "utf8"))).toMatchObject({ status: "refused", reason: expect.stringContaining("HALTED") });
    expect(() => b.clear("")).toThrow(/reason/);
    b.clear("inspected the Agent Server: no running conversation; worker processes gone");
    outcome = "ready-for-review";
    writeFileSync(join(workspace, "requests", "a3.json"), JSON.stringify({ op: "run", challenge: "challenges/c1", skills: "none" }));
    await b.service();
    expect(JSON.parse(readFileSync(join(workspace, "results", "a3.json"), "utf8")).outcome).toBe("ready-for-review");
    await expect(runPrescribed({ root, practice: ["/p"], rounds: 1, experiments: 1, reflector: async (t) => t, job: { verify: { id: "t", argv: ["true"], timeoutMs: 1 }, budgets: {}, agentServer: { url: "", apiKeyFile: "" }, maxSteps: 1, driver: "x" }, perExperimentMs: 1, exec: async (job) => ({ op: "run", experimentId: job.experimentId, challengeDigest: "", skills: "none", outcome: "uncertain", summary: "" }) })).rejects.toThrow(/could not be confirmed stopped/);
  });

  it("a broker restarted after dying mid-experiment halts (its workers were never confirmed stopped)", async () => {
    const root = mkdtempSync(join(tmpdir(), "sv-xb-")), workspace = mkdtempSync(join(tmpdir(), "sv-xw-"));
    const cfg: BrokerConfig = { root, workspace, budgets: { experiments: 5, validations: 5, revisions: 2, wallClockMs: 3_600_000, perExperimentMs: 60_000 }, verify: { id: "t", argv: ["true"], timeoutMs: 1000 }, agentServer: { url: "", apiKeyFile: "" }, driver: "x", taskBudgets: {}, maxSteps: 2, crashAfterStarted: true, exec: async () => { throw new Error("never"); } };
    const b = new ExperimentBroker(cfg);
    b.initWorkspace();
    write(workspace, Object.fromEntries(Object.entries(CHALLENGE).map(([k, v]) => [`challenges/c1/${k}`, v])));
    writeFileSync(join(workspace, "requests", "a1.json"), JSON.stringify({ op: "run", challenge: "challenges/c1" }));
    await expect(b.service()).rejects.toThrow(BrokerCrash);
    const b2 = new ExperimentBroker({ ...cfg, crashAfterStarted: false });
    expect(b2.j.state.halted).toMatch(/interrupted with the broker/);
  });

  it("sweeps a killed experiment's worker processes, including ones launched concurrently and never journaled", async () => {
    const root = mkdtempSync(join(tmpdir(), "sv-x0-k-"));
    const ch = mkdtempSync(join(tmpdir(), "sv-ch-"));
    write(ch, CHALLENGE);
    // A worker the experiment launched (worker dir + tracked process) but never journaled.
    const { spawn } = await import("node:child_process");
    const { listProcs } = await import("../src/worker/launcher.ts");
    const victim = spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
    const exited = new Promise<string | null>((r) => victim.on("exit", (_c, sig) => r(sig)));
    await new Promise((r) => setTimeout(r, 300));
    const info = listProcs().find((p) => p.pid === victim.pid)!;
    // Its process records live in the home's run dir (worker/jail.ts workerDirs), its private dir under workers/.
    const run = join(root, "homes", "x0009", "run", "workers", "w-orphan");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "procs.jsonl"), JSON.stringify(info) + "\n");
    const slow = join(root, "slow-driver.ts");
    writeFileSync(slow, "await new Promise((r) => setTimeout(r, 60_000));\nexport default {};\n");
    const { executeJob } = await import("../src/experiment/broker.ts");
    const r = await executeJob(root, { op: "validate", experimentId: "x0009", challengeDir: ch, verify: { id: "t", argv: ["true"], timeoutMs: 1000 }, budgets: {}, agentServer: { url: "", apiKeyFile: "" }, maxSteps: 1, driver: slow }, 1500);
    expect(r).toMatchObject({ outcome: "budget", sweep: { quiescent: true, workers: [{ workerId: "w-orphan", quiescent: true }] } });
    expect(await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), 5000))])).toMatch(/SIG/);
  }, 60_000);

  it("keeps experiment approvals, scoring and completion apart from human acceptance", async () => {
    markExperimentHome(process.env.SUPERVISOR_HOME!, { experimentId: "x1", brokerRoot: "/tmp/b" });
    const sv = new Supervisor(stubDeps() as never);
    await expect(sv.accept("t-any", { artifact: "a".repeat(12) })).rejects.toThrow(/never accepted or delivered/);
    const { resultsLedger } = await import("../src/ledger.ts");
    const j = new Journal<TaskState>(paths.task("t-harness02"), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
    j.load();
    j.append("task.created", { id: "t-harness02", projectId: "challenge", title: "t", description: "d", constraints: [], budgets: DEFAULT_BUDGETS });
    j.append("plan.proposed", { plan: { version: 1, approach: "a", steps: [], criteria: [], touchSet: [], risks: [], alternatives: [], memoryCited: [], status: "draft" } });
    j.append("plan.approved", { version: 1 });
    j.append("decision.recorded", { id: "d1", text: "[experiment harness, not the engineer] Plan v1 approved mechanically: a", by: "harness", at: "2026-01-01T00:00:00Z" });
    j.snapshot();
    const row = resultsLedger().tasks.find((t) => t.taskId === "t-harness02")!;
    expect(row.interventions).toMatchObject({ expected: { planApprovals: 0, acceptances: 0 }, harnessApprovals: 1, total: 0 });
  });
});

describe("X0 operational: the frozen comparator", () => {
  it("refuses to run when a pinned practice challenge, the reflection prompt or the arm budgets drift", async () => {
    const { loadComparator, reflectionPromptSha } = await import("../src/experiment/comparator.ts");
    const ch = mkdtempSync(join(tmpdir(), "sv-ch-"));
    write(ch, CHALLENGE);
    const f = join(mkdtempSync(join(tmpdir(), "sv-cmp-")), "comparator.json");
    const cfg = { version: 1, common: { taskBudgets: {}, maxSteps: 4, experimentMinutes: 10 }, a1: { practice: [ch], practiceDigests: [loadChallenge(ch).digest], rounds: 2, experiments: 4, reflectionPromptSha: reflectionPromptSha() }, a2: { turns: 4, experiments: 4, validations: 4, revisions: 2, hours: 1, turnMinutes: 10 }, judge: { manifest: "/x", digest: "y" } };
    writeFileSync(f, JSON.stringify(cfg));
    expect(loadComparator(f).a1.rounds).toBe(2);
    writeFileSync(f, JSON.stringify({ ...cfg, a2: { ...cfg.a2, experiments: 5 } }));
    expect(() => loadComparator(f)).toThrow(/same experiment budget/);
    writeFileSync(f, JSON.stringify({ ...cfg, a1: { ...cfg.a1, reflectionPromptSha: "0".repeat(64) } }));
    expect(() => loadComparator(f)).toThrow(/reflection prompt changed/);
    writeFileSync(f, JSON.stringify(cfg));
    writeFileSync(join(ch, "oracle", "src", "test", "java", "demo", "OracleTest.java"), "class OracleTest { /* edited */ }\n");
    expect(() => loadComparator(f)).toThrow(/changed .* the comparator is frozen/);
  });
});
