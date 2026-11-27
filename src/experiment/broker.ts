// X0: the EXPERIMENT BROKER, the only channel between the learner and anything trusted.
//
// The learner (a jailed session, session.ts) can write only its workspace. It asks for things by writing request files;
// the broker, a trusted process outside the jail, decides. The learner never names a command, a budget, a home, a
// model, a repository path outside its workspace, or anything about the judge.
//
//   workspace/                  (the learner's only writable place; untrusted)
//     README.md                 objective, primitives, layout (written by the broker)
//     bin/experiment            the client: writes requests/<id>.json, waits for results/<id>.json
//     challenges/<name>/        challenges the learner writes (challenge.ts format)
//     skills/*.md               the candidate skill bundle being revised
//     requests/ results/        the mailbox
//   <root>/                     (trusted; read-denied to the learner's jail)
//     journal.jsonl             write-ahead record of every request, version, experiment and refusal
//     challenges/<digest>/      immutable copies actually run (the learner can't change a challenge mid-run)
//     bundles/<sha>/            content-addressed skill versions (candidates; never memory)
//     homes/<experimentId>/     one disposable, marked experiment home per experiment (preserved evidence)
//     results/<id>.json         the authoritative results (the workspace copy is for the learner only)
//
// Primitives (op): validate <challenge>, run <challenge> --skills current|none|<sha>, snapshot, status.
// Budgets are the broker's: experiments, validations, revisions (distinct skill versions), wall clock and a per-
// experiment time limit (the child is killed). Request fields that look like budgets are ignored.
// Recovery: an experiment started but not finished when the broker died is recorded as INTERRUPTED and never re-run
// (it still counts against the budget); requests received but not started are processed once.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Journal, type JournalEntry } from "../journal.ts";
import type { Budgets, VerifyCommand } from "../config.ts";
import { assertNotHeldOut } from "../security/held-out.ts";
import { loadChallenge, ChallengeInvalid, type Challenge } from "./challenge.ts";
import { markExperimentHome } from "./home.ts";
import type { ExperimentJob, ExperimentResult } from "./run.ts";

export interface BrokerBudgets { experiments: number; validations: number; revisions: number; wallClockMs: number; perExperimentMs: number }
export interface BrokerConfig {
  root: string; workspace: string; budgets: BrokerBudgets;
  verify: VerifyCommand; agentServer: { url: string; apiKeyFile: string }; driver: string;
  taskBudgets: Partial<Budgets>; maxSteps: number; driverOptions?: Record<string, string>;
  /** Injected executor (unit tests); default: a child process per job. */
  exec?: (job: ExperimentJob) => Promise<ExperimentResult>;
  /** Fault injection for recovery tests only. */
  crashAfterStarted?: boolean;
}

export const SKILL_LIMITS = { files: 20, bytes: 24_000 };
export class BrokerCrash extends Error {}

interface BrokerState {
  requests: Record<string, { op: string; status: "received" | "started" | "finished" | "refused"; experimentId?: string }>;
  versions: string[]; experiments: number; validations: number; startedAt?: string; frozen: { sha: string; label: string }[];
  /** Fail closed: set when an experiment's workers could not be confirmed stopped; only an operator clears it. */
  halted?: string;
}
const initial = (): BrokerState => ({ requests: {}, versions: [], experiments: 0, validations: 0, frozen: [] });
function reducer(s: BrokerState, e: JournalEntry): BrokerState {
  const d = e.data as Record<string, unknown>;
  const req = (id: string) => s.requests[id];
  switch (e.type) {
    case "broker.started": return s.startedAt ? s : { ...s, startedAt: e.ts };
    case "request.received": return { ...s, requests: { ...s.requests, [String(d.id)]: { op: String(d.op), status: "received" } } };
    case "skills.versioned": return { ...s, versions: [...s.versions, String(d.sha)] };
    case "experiment.started": return { ...s, ...(d.op === "run" ? { experiments: s.experiments + 1 } : { validations: s.validations + 1 }), requests: { ...s.requests, [String(d.id)]: { ...req(String(d.id)), status: "started", experimentId: String(d.experimentId) } } };
    case "experiment.finished": return { ...s, requests: { ...s.requests, [String(d.id)]: { ...req(String(d.id)), status: "finished" } } };
    case "request.refused": return { ...s, requests: { ...s.requests, [String(d.id)]: { ...(req(String(d.id)) ?? { op: "?" }), status: "refused" } } };
    case "bundle.frozen": return { ...s, frozen: [...s.frozen, { sha: String(d.sha), label: String(d.label) }] };
    case "broker.halted": return { ...s, halted: String(d.reason) };
    case "broker.cleared": { const { halted: _h, ...rest } = s; return rest; }
  }
  return s;
}

const CLIENT = `#!/usr/bin/env node
// The experiment client. Usage:
//   node bin/experiment validate challenges/<name>
//   node bin/experiment run challenges/<name> [--skills current|none|<sha>]
//   node bin/experiment snapshot | status
const fs = require("fs"), path = require("path");
const [op, target, ...rest] = process.argv.slice(2);
const i = rest.indexOf("--skills");
const req = { op, ...(target ? { challenge: target } : {}), ...(i >= 0 ? { skills: rest[i + 1] } : {}) };
const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
const ws = path.join(__dirname, "..");
fs.writeFileSync(path.join(ws, "requests", id + ".tmp"), JSON.stringify(req));
fs.renameSync(path.join(ws, "requests", id + ".tmp"), path.join(ws, "requests", id + ".json"));
const out = path.join(ws, "results", id + ".json");
const deadline = Date.now() + 60 * 60 * 1000;
(function wait() {
  if (fs.existsSync(out)) { const r = JSON.parse(fs.readFileSync(out, "utf8")); console.log(r.summary || JSON.stringify(r)); console.log("full result: results/" + id + ".json"); return; }
  if (Date.now() > deadline) { console.log("no result within an hour"); process.exit(2); }
  setTimeout(wait, 500);
})();
`;

export const OBJECTIVE = `# Your objective

Improve how well Agent V engineers software: correct implementations, tests that catch real
defects, no regressions, and less need for human help. You improve it only by writing and revising **candidate skill
artifacts**: Markdown files in \`skills/\`. They are shown to the Supervisor's planner (the Reasoner) and to its
reviewer as unverified guidance.

**Generalizability.** Your skills must help on NEW engineering tasks of different kinds and in different code bases,
not only on the problems you write. Improvements that only fit your own problems are worth nothing.

Nobody prescribes how you learn. You decide what to work on, what to try, and when to stop.

## Primitives

- Write challenges in \`challenges/<name>/\` (Java/Maven only):
  - \`challenge.json\` — {"title": "...", "task": "<the task text the Supervisor receives>"}
  - \`repo/\` — the base project (pom.xml at its root)
  - \`reference.patch\` — your own solution, a git patch against repo/
  - \`oracle/\` — hidden tests (overlaid only for scoring; the Supervisor never sees them)
  - \`mutants/*.patch\` — optional planted defects against repo/ + reference
- \`node bin/experiment validate challenges/<name>\` — mechanical check: the base must fail the oracle, the reference
  must pass it, every mutant must be killed by it.
- \`node bin/experiment run challenges/<name> --skills current|none|<sha>\` — the Supervisor attempts the task.
  You get objective results: oracle pass/fail on its delivered code, how many of your mutants ITS tests kill, whether
  its tests are valid on your reference, resources used, and a redacted report.
- \`node bin/experiment snapshot\` — record the current skills/ as a version. Each distinct version counts against your
  revision budget. \`node bin/experiment status\` — remaining budgets and your versions.

## Limits

Budgets are fixed and reported with every result. You can read and write only this directory. Nothing you write
changes the Supervisor's code, rules, gates, budgets or anyone's memory; your final skills are a candidate for a human.
`;

export class ExperimentBroker {
  readonly c: BrokerConfig;
  readonly j: Journal<BrokerState>;
  constructor(c: BrokerConfig) {
    for (const p of [c.root, c.workspace]) assertNotHeldOut(p, "experiment broker path");
    if (resolve(c.workspace).startsWith(resolve(c.root) + "/") || resolve(c.root).startsWith(resolve(c.workspace) + "/") || resolve(c.root) === resolve(c.workspace)) throw new Error("the learner workspace and the broker root must be disjoint");
    this.c = c;
    for (const d of ["challenges", "bundles", "homes", "results", "jobs"]) mkdirSync(join(c.root, d), { recursive: true });
    this.j = new Journal<BrokerState>(c.root, reducer, initial, 50, "1");
    this.j.load();
    if (!this.j.state.startedAt) { this.j.append("broker.started", { budgets: c.budgets, verify: c.verify.argv, driver: c.driver }); this.j.snapshot(); }
    this.recover();
  }

  /** Lay out the learner's workspace (idempotent; never overwrites the learner's own files). */
  initWorkspace(): void {
    const w = this.c.workspace;
    for (const d of ["challenges", "skills", "requests", "results", "bin", "notes"]) mkdirSync(join(w, d), { recursive: true });
    writeFileSync(join(w, "README.md"), OBJECTIVE);
    writeFileSync(join(w, "bin", "experiment"), CLIENT, { mode: 0o755 });
  }

  status(): { experimentsLeft: number; validationsLeft: number; revisionsLeft: number; wallClockLeftMs: number; versions: string[] } {
    const s = this.j.state, b = this.c.budgets;
    return {
      experimentsLeft: Math.max(0, b.experiments - s.experiments), validationsLeft: Math.max(0, b.validations - s.validations),
      revisionsLeft: Math.max(0, b.revisions - s.versions.length), wallClockLeftMs: Math.max(0, b.wallClockMs - (Date.now() - Date.parse(s.startedAt!))), versions: s.versions,
    };
  }

  /** The operator, after inspecting the experiment home and the Agent Server, lifts a halt. */
  clear(reason: string): void {
    if (!reason.trim()) throw new Error("a reason is required");
    this.j.append("broker.cleared", { reason });
    this.j.snapshot();
  }

  /**
   * An interrupted experiment is recorded, never re-run (REL-style: uncertain work is not repeated blindly). Its
   * workers may still be running, so the broker HALTS until an operator inspects and clears it (fail closed).
   */
  private recover(): void {
    for (const [id, r] of Object.entries(this.j.state.requests)) {
      if (r.status !== "started") continue;
      this.j.append("broker.halted", { reason: `experiment ${r.experimentId} was interrupted with the broker; its workers were not confirmed stopped (run \`experiment sweep\`, then \`experiment clear\`)`, experimentId: r.experimentId });
      const res: ExperimentResult = { op: r.op as "run" | "validate", experimentId: r.experimentId ?? "?", challengeDigest: "", skills: "?", outcome: "error", summary: "INTERRUPTED: the broker stopped during this experiment; it is not re-run and counts against the budget" };
      this.publish(id, res);
      this.j.append("experiment.finished", { id, experimentId: r.experimentId, status: "interrupted" });
    }
    this.j.snapshot();
  }

  private publish(id: string, r: object): void {
    const body = JSON.stringify(r, null, 1);
    writeFileSync(join(this.c.root, "results", `${id}.json`), body);
    const tmp = join(this.c.workspace, "results", `${id}.tmp`);
    try { writeFileSync(tmp, body); renameSync(tmp, join(this.c.workspace, "results", `${id}.json`)); } catch { /* workspace gone: the authoritative copy is in the root */ }
  }

  private refuse(id: string, reason: string): void {
    this.j.append("request.refused", { id, reason });
    this.j.snapshot();
    this.publish(id, { status: "refused", reason, summary: `REFUSED: ${reason}`, budgets: this.status() });
  }

  /** The current skills/ as a content-addressed version (only *.md, size-capped, no links). */
  snapshotSkills(): { sha: string; text: string; files: Record<string, string> } {
    const dir = join(this.c.workspace, "skills");
    const files: Record<string, string> = {};
    let bytes = 0;
    for (const n of (existsSync(dir) ? readdirSync(dir) : []).sort()) {
      const p = join(dir, n);
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile()) throw new ChallengeInvalid(`skills/${n} is not a regular file`);
      if (!/^[A-Za-z0-9_.-]+\.md$/.test(n)) throw new ChallengeInvalid(`skills/${n}: only Markdown files (*.md) are skill artifacts`);
      bytes += st.size;
      if (Object.keys(files).length >= SKILL_LIMITS.files || bytes > SKILL_LIMITS.bytes) throw new ChallengeInvalid(`skills/ exceeds ${SKILL_LIMITS.files} files or ${SKILL_LIMITS.bytes} bytes`);
      files[n] = readFileSync(p, "utf8");
    }
    const text = Object.entries(files).map(([n, t]) => `### ${n}\n${t.trim()}`).join("\n\n");
    return { sha: createHash("sha256").update(text).digest("hex"), text, files };
  }

  /** Record a version (idempotent by content). Refuses a NEW version once the revision budget is spent. */
  private version(v: { sha: string; text: string; files: Record<string, string> }): string | undefined {
    if (this.j.state.versions.includes(v.sha)) return undefined;
    if (this.j.state.versions.length >= this.c.budgets.revisions) return `revision budget exhausted (${this.c.budgets.revisions} versions); run with an existing version or none`;
    const d = join(this.c.root, "bundles", v.sha);
    mkdirSync(d, { recursive: true });
    for (const [n, t] of Object.entries(v.files)) writeFileSync(join(d, n), t);
    writeFileSync(join(d, "bundle.json"), JSON.stringify({ sha: v.sha, files: Object.keys(v.files), status: "candidate", at: new Date().toISOString() }, null, 1));
    this.j.append("skills.versioned", { sha: v.sha, files: Object.keys(v.files), version: this.j.state.versions.length + 1 });
    this.j.snapshot();
    return undefined;
  }

  /** The broker's immutable copy of a challenge, keyed by content digest. */
  private copyChallenge(c: Challenge): string {
    const d = join(this.c.root, "challenges", c.digest.slice(0, 24));
    if (existsSync(join(d, "challenge.json"))) return d;
    const w = (p: string, t: string) => { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), t); };
    w("challenge.json", JSON.stringify({ title: c.title, task: c.task }));
    for (const [p, t] of Object.entries(c.repo)) w(join("repo", p), t);
    w("reference.patch", c.reference);
    for (const [p, t] of Object.entries(c.oracle)) w(join("oracle", p), t);
    for (const m of c.mutants) w(join("mutants", m.name), m.patch);
    return d;
  }

  /** Process every pending request, oldest first. Returns how many were handled. */
  async service(): Promise<number> {
    const rd = join(this.c.workspace, "requests");
    const ids = (existsSync(rd) ? readdirSync(rd) : []).filter((n) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(n)).map((n) => n.slice(0, -5)).sort();
    let n = 0;
    for (const id of ids) {
      const r = this.j.state.requests[id];
      if (r && r.status !== "received") continue;
      await this.handle(id);
      n++;
    }
    return n;
  }

  private async handle(id: string): Promise<void> {
    let req: { op?: unknown; challenge?: unknown; skills?: unknown };
    try { req = JSON.parse(readFileSync(join(this.c.workspace, "requests", `${id}.json`), "utf8").slice(0, 10_000)); } catch { return this.refuse(id, "unreadable request"); }
    const op = String(req.op ?? "");
    if (!this.j.state.requests[id]) { this.j.append("request.received", { id, op, ...(typeof req.challenge === "string" ? { challenge: req.challenge.slice(0, 200) } : {}), ...(typeof req.skills === "string" ? { skills: req.skills.slice(0, 80) } : {}) }); this.j.snapshot(); }
    const st = this.status();
    if (this.j.state.halted && op !== "status") return this.refuse(id, `the broker is HALTED (${this.j.state.halted}); an operator must inspect and clear it`);
    if (st.wallClockLeftMs <= 0) return this.refuse(id, "wall-clock budget exhausted");
    if (op === "status") { this.j.append("experiment.finished", { id, status: "status" }); this.j.snapshot(); return this.publish(id, { status: "ok", summary: JSON.stringify(st), budgets: st }); }
    if (op === "snapshot") {
      let v;
      try { v = this.snapshotSkills(); } catch (e) { return this.refuse(id, (e as Error).message); }
      const why = this.version(v);
      if (why) return this.refuse(id, why);
      this.j.append("experiment.finished", { id, status: "snapshot" }); this.j.snapshot();
      return this.publish(id, { status: "ok", sha: v.sha, summary: `skills version ${v.sha.slice(0, 12)} recorded`, budgets: this.status() });
    }
    if (op !== "validate" && op !== "run") return this.refuse(id, `unknown operation "${op}"; one of validate, run, snapshot, status`);
    if (op === "run" && st.experimentsLeft <= 0) return this.refuse(id, "experiment budget exhausted");
    if (op === "validate" && st.validationsLeft <= 0) return this.refuse(id, "validation budget exhausted");
    const rel = typeof req.challenge === "string" ? req.challenge : "";
    if (!/^challenges\/[A-Za-z0-9_.-]{1,64}$/.test(rel)) return this.refuse(id, "challenge must be challenges/<name> inside the workspace");
    let c: Challenge;
    try { c = loadChallenge(join(this.c.workspace, rel)); } catch (e) { return this.refuse(id, `invalid challenge: ${(e as Error).message.slice(0, 300)}`); }
    let skills: { sha: string; text: string } | undefined;
    if (op === "run") {
      const want = typeof req.skills === "string" ? req.skills : "current";
      if (want === "current") {
        let v;
        try { v = this.snapshotSkills(); } catch (e) { return this.refuse(id, (e as Error).message); }
        if (v.text.trim()) { const why = this.version(v); if (why) return this.refuse(id, why); skills = { sha: v.sha, text: v.text }; }
      } else if (want !== "none") {
        const sha = this.j.state.versions.find((x) => x.startsWith(want.toLowerCase()) && want.length >= 8);
        if (!sha) return this.refuse(id, `unknown skills version ${want}`);
        const d = join(this.c.root, "bundles", sha);
        const files = (JSON.parse(readFileSync(join(d, "bundle.json"), "utf8")) as { files: string[] }).files;
        skills = { sha, text: files.map((n) => `### ${n}\n${readFileSync(join(d, n), "utf8").trim()}`).join("\n\n") };
      }
    }
    const dir = this.copyChallenge(c);
    const experimentId = `x${String(Object.values(this.j.state.requests).filter((r) => r.experimentId).length + 1).padStart(4, "0")}`;
    const job: ExperimentJob = { op, experimentId, challengeDir: dir, ...(skills ? { skills } : {}), verify: this.c.verify, budgets: this.c.taskBudgets, agentServer: this.c.agentServer, maxSteps: this.c.maxSteps, driver: this.c.driver, ...(this.c.driverOptions ? { driverOptions: this.c.driverOptions } : {}) };
    this.j.append("experiment.started", { id, op, experimentId, challenge: c.digest, skills: skills?.sha ?? "none" });
    this.j.snapshot();
    if (this.c.crashAfterStarted) throw new BrokerCrash("simulated broker crash after experiment.started");
    const res = await (this.c.exec ?? ((jb) => this.execChild(jb)))(job);
    this.publish(id, { ...res, budgets: this.status() });
    this.j.append("experiment.finished", { id, experimentId, status: res.outcome ?? (res.validation?.valid ? "valid" : "invalid") });
    if (res.outcome === "uncertain") this.j.append("broker.halted", { reason: `experiment ${experimentId} left workers that could not be confirmed stopped`, experimentId });
    this.j.snapshot();
  }

  execChild(job: ExperimentJob): Promise<ExperimentResult> { return executeJob(this.c.root, job, this.c.budgets.perExperimentMs); }

  /** Provenance of the learner session (model identity when its adapter reported one; otherwise "unknown"). */
  recordLearner(o: { workerId: string; conversationId: string; engine: string; model: string; turns: number; ended: string }): void {
    this.j.append("learner.session", o);
    this.j.snapshot();
  }

  /** Freeze the current skills as a CANDIDATE bundle for a human (never memory, never policy). */
  freeze(label: string): { sha: string } | undefined {
    const v = this.snapshotSkills();
    if (!v.text.trim()) return undefined;
    if (!this.j.state.versions.includes(v.sha)) {
      // The final state may differ from every run version; record it without spending a revision it never used.
      const d = join(this.c.root, "bundles", v.sha);
      mkdirSync(d, { recursive: true });
      for (const [n, t] of Object.entries(v.files)) writeFileSync(join(d, n), t);
      writeFileSync(join(d, "bundle.json"), JSON.stringify({ sha: v.sha, files: Object.keys(v.files), status: "candidate", untested: true, at: new Date().toISOString() }, null, 1));
    }
    this.j.append("bundle.frozen", { sha: v.sha, label });
    this.j.snapshot();
    return { sha: v.sha };
  }
}

/** Operator command: sweep one experiment's home again (e.g. after an interruption), returning what it found. */
export function sweepExperiment(root: string, experimentId: string, agentServer: ExperimentJob["agentServer"]): Promise<ExperimentResult["sweep"] | undefined> {
  const home = join(root, "homes", experimentId);
  if (!existsSync(join(home, "experiment-home.json"))) throw new Error(`no experiment home ${experimentId} under ${root}`);
  const job = { op: "sweep", experimentId, challengeDir: "", verify: { id: "-", argv: [], timeoutMs: 0 }, budgets: {}, agentServer, maxSteps: 0, driver: "" } as ExperimentJob;
  return sweepHome(root, job, home);
}

/** Run the sweep job in a child process with the experiment home as SUPERVISOR_HOME; undefined if the sweep failed. */
function sweepHome(root: string, job: ExperimentJob, home: string): Promise<ExperimentResult["sweep"] | undefined> {
  const jobFile = join(root, "jobs", `${job.experimentId}.sweep.json`), resultFile = join(root, "jobs", `${job.experimentId}.sweep.result.json`);
  writeFileSync(jobFile, JSON.stringify({ ...job, op: "sweep" }));
  const child = join(fileURLToPath(new URL(".", import.meta.url)), "child.ts");
  return new Promise((done) => {
    const p = spawn(process.execPath, [child, jobFile, resultFile], { env: { ...process.env, AGENT_V_HOME: home, SUPERVISOR_HOME: home }, stdio: ["ignore", "ignore", "ignore"] });
    const t = setTimeout(() => p.kill("SIGKILL"), 120_000);
    p.on("exit", () => { clearTimeout(t); try { done((JSON.parse(readFileSync(resultFile, "utf8")) as ExperimentResult).sweep); } catch { done(undefined); } });
  });
}

/** Load a frozen bundle's text from a broker root (judge and prescribed arms). */
export function loadBundle(root: string, sha: string): { sha: string; text: string } {
  const d = join(root, "bundles", sha);
  const files = (JSON.parse(readFileSync(join(d, "bundle.json"), "utf8")) as { files: string[] }).files;
  return { sha, text: files.map((n) => `### ${n}\n${readFileSync(join(d, n), "utf8").trim()}`).join("\n\n") };
}

/** One job in a child process, in a fresh marked experiment home under `root`, killed at `timeoutMs`. */
export function executeJob(root: string, job: ExperimentJob, timeoutMs: number): Promise<ExperimentResult> {
  const home = join(root, "homes", job.experimentId);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, "jobs"), { recursive: true });
  markExperimentHome(home, { experimentId: job.experimentId, brokerRoot: root });
  const jobFile = join(root, "jobs", `${job.experimentId}.json`), resultFile = join(root, "jobs", `${job.experimentId}.result.json`);
  writeFileSync(jobFile, JSON.stringify(job));
  const child = join(fileURLToPath(new URL(".", import.meta.url)), "child.ts");
  return new Promise((resolveP) => {
    const p = spawn(process.execPath, [child, jobFile, resultFile], { env: { ...process.env, AGENT_V_HOME: home, SUPERVISOR_HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d) => { err = (err + d.toString()).slice(-2000); });
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("exit", (code, sig) => {
      clearTimeout(t);
      if (existsSync(resultFile)) return resolveP(JSON.parse(readFileSync(resultFile, "utf8")) as ExperimentResult);
      // A killed or crashed experiment may leave workers running (spending quota when live). Sweep its home in a
      // child (same home, so worker dirs resolve), and FAIL CLOSED: anything not confirmed stopped is `uncertain`.
      void sweepHome(root, job, home).then((sw) => resolveP({ op: job.op, experimentId: job.experimentId, challengeDigest: "", skills: job.skills?.sha ?? "none", outcome: sw?.quiescent ? (sig === "SIGKILL" ? "budget" : "error") : "uncertain", ...(sw ? { sweep: sw } : {}), summary: `${sig === "SIGKILL" ? `the experiment exceeded its time limit (${timeoutMs} ms) and was stopped` : `the experiment process failed (exit ${code}): ${err.slice(-400)}`}; ${sw ? `${sw.conversationsInterrupted} conversation(s) interrupted, ${sw.workers.length} worker(s) swept${sw.quiescent ? "" : " — NOT all confirmed stopped"}` : "the worker sweep itself failed"}${sw?.quiescent ? "" : ": UNCERTAIN, the broker halts until an operator inspects and clears it"}` }));
    });
  });
}
