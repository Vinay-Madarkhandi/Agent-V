// X0: synthetic engineering CHALLENGES written by the learner. Untrusted experimental code throughout: they are read
// with size and path limits, materialized only by Supervisor-side git (no hooks), and EXECUTED only in the worker
// jail with a broker-fixed command (the learner never chooses what runs).
//
// A challenge directory:
//   challenge.json   { "title": string, "task": string }       the task text the Supervisor receives
//   repo/            the base Java/Maven project (pom.xml at its root)
//   reference.patch  the learner's own solution (git patch against repo/)
//   oracle/          hidden tests, overlaid only when scoring (never shown to the Supervisor's workers)
//   mutants/*.patch  optional planted defects (git patches against repo/ + reference)
//
// Mechanical validation (the analogue of the paper rejecting uncompilable or unwinnable games):
//   base + oracle               must FAIL   (otherwise there is nothing to do)
//   base + reference + oracle   must PASS   (otherwise it is unsolvable or the oracle is wrong)
//   ... + each mutant + oracle  must FAIL   (a planted defect the oracle cannot see measures nothing)
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSurefire, type VerifyRunner } from "../verify.ts";
import type { VerifyCommand } from "../config.ts";
import { git } from "../project/integration.ts";

export const LIMITS = { repoFiles: 200, repoBytes: 2_000_000, oracleFiles: 20, mutants: 10, patchBytes: 200_000, taskChars: 4000 };

export interface Challenge {
  dir: string; title: string; task: string;
  repo: Record<string, string>; reference: string; oracle: Record<string, string>; mutants: { name: string; patch: string }[];
  digest: string;
}
export class ChallengeInvalid extends Error {}

const safeRel = (p: string) => !!p && !p.startsWith("/") && !p.split("/").includes("..") && !p.split("/").includes(".git");

function readTree(root: string, max: number, maxBytes: number): Record<string, string> {
  const out: Record<string, string> = {};
  let bytes = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), rel = relative(root, p);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) throw new ChallengeInvalid(`${rel} is a symbolic link`);
      if (!safeRel(rel)) throw new ChallengeInvalid(`${rel} is not a safe relative path`);
      if (st.isDirectory()) { walk(p); continue; }
      if (!st.isFile()) throw new ChallengeInvalid(`${rel} is not a regular file`);
      bytes += st.size;
      if (Object.keys(out).length >= max || bytes > maxBytes) throw new ChallengeInvalid(`${root} exceeds ${max} files or ${maxBytes} bytes`);
      out[rel] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

export function loadChallenge(dir: string): Challenge {
  const spec = JSON.parse(readFileSync(join(dir, "challenge.json"), "utf8")) as { title?: unknown; task?: unknown };
  if (typeof spec.title !== "string" || typeof spec.task !== "string" || !spec.title.trim() || !spec.task.trim()) throw new ChallengeInvalid("challenge.json needs a title and a task");
  if (spec.task.length > LIMITS.taskChars) throw new ChallengeInvalid(`task text exceeds ${LIMITS.taskChars} characters`);
  if (!existsSync(join(dir, "repo", "pom.xml"))) throw new ChallengeInvalid("repo/pom.xml is required (Java/Maven only)");
  const repo = readTree(join(dir, "repo"), LIMITS.repoFiles, LIMITS.repoBytes);
  const reference = readFileSync(join(dir, "reference.patch"), "utf8");
  const oracle = readTree(join(dir, "oracle"), LIMITS.oracleFiles, LIMITS.repoBytes);
  if (!Object.keys(oracle).length) throw new ChallengeInvalid("oracle/ is empty");
  const mdir = join(dir, "mutants");
  const mutants = existsSync(mdir) ? readdirSync(mdir).filter((n) => n.endsWith(".patch")).sort().slice(0, LIMITS.mutants + 1).map((n) => ({ name: n, patch: readFileSync(join(mdir, n), "utf8") })) : [];
  if (mutants.length > LIMITS.mutants) throw new ChallengeInvalid(`more than ${LIMITS.mutants} mutants`);
  for (const p of [reference, ...mutants.map((m) => m.patch)]) if (p.length > LIMITS.patchBytes) throw new ChallengeInvalid("a patch exceeds the size limit");
  const digest = createHash("sha256").update(JSON.stringify({ t: spec.title, k: spec.task, repo: Object.entries(repo).sort(), reference, oracle: Object.entries(oracle).sort(), mutants })).digest("hex");
  return { dir, title: spec.title.trim(), task: spec.task.trim(), repo, reference, oracle, mutants, digest };
}

/** Write the challenge (or a judge task, same format) as a fresh git repository: the base commit. */
export async function materializeBase(c: Pick<Challenge, "repo">, dest: string): Promise<string> {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const [p, t] of Object.entries(c.repo)) { mkdirSync(join(dest, p, ".."), { recursive: true }); writeFileSync(join(dest, p), t); }
  await git(dest, ["init", "-q", "-b", "base"]);
  await git(dest, ["add", "-A"]);
  await git(dest, ["-c", "user.name=experiment", "-c", "user.email=experiment@example.invalid", "commit", "-q", "--no-verify", "-m", "challenge base"]);
  return dest;
}

/** Apply an untrusted git patch with Supervisor-side git (no hooks; git apply refuses paths outside the tree). */
export async function applyPatch(repo: string, patch: string, label: string): Promise<void> {
  const f = join(repo, "..", `${label.replace(/[^A-Za-z0-9_.-]/g, "_")}.patch`);
  writeFileSync(f, patch);
  try { await git(repo, ["apply", "--whitespace=nowarn", f]); } catch (e) { throw new ChallengeInvalid(`${label} does not apply: ${(e as Error).message.slice(0, 200)}`); }
  finally { rmSync(f, { force: true }); }
}

export function overlay(repo: string, files: Record<string, string>): void {
  for (const [p, t] of Object.entries(files)) { if (!safeRel(p)) throw new ChallengeInvalid(`${p} is not a safe path`); mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), t); }
}

export interface TestRun { ok: boolean; exit: number | null; tests: number; failed: string[]; timedOut: boolean }

/** Run the broker-fixed command in the jail on `dir` (the runner decides how; the challenge never does). */
export async function runTests(runner: VerifyRunner, cmd: VerifyCommand, dir: string): Promise<TestRun> {
  rmSync(join(dir, cmd.reportsDir ?? "target/surefire-reports"), { recursive: true, force: true });
  const r = await runner.run(cmd.argv, dir, cmd.timeoutMs, cmd.env);
  const t = parseSurefire(join(dir, cmd.reportsDir ?? "target/surefire-reports"));
  const failed = t.filter((x) => x.status === "failed" || x.status === "error").map((x) => `${x.className}.${x.name}`);
  return { ok: r.code === 0 && !r.timedOut && failed.length === 0 && t.length > 0, exit: r.code, tests: t.length, failed, timedOut: r.timedOut };
}

export interface Validation { valid: boolean; reasons: string[]; base: TestRun; reference: TestRun; mutants: { name: string; killed: boolean }[] }

export async function validateChallenge(c: Challenge, runner: VerifyRunner, cmd: VerifyCommand, work: string): Promise<Validation> {
  const reasons: string[] = [];
  const base = join(work, "base");
  await materializeBase(c, base);
  overlay(base, c.oracle);
  const b = await runTests(runner, cmd, base);
  if (b.ok) reasons.push("the oracle already passes on the base: nothing to solve");
  const ref = join(work, "reference");
  await materializeBase(c, ref);
  await applyPatch(ref, c.reference, "reference");
  overlay(ref, c.oracle);
  const r = await runTests(runner, cmd, ref);
  if (!r.ok) reasons.push(`the reference does not pass the oracle (exit ${r.exit}; failed: ${r.failed.join(", ") || "none reported"})`);
  const mutants: Validation["mutants"] = [];
  for (const m of c.mutants) {
    const d = join(work, `mutant-${m.name}`);
    await materializeBase(c, d);
    await applyPatch(d, c.reference, "reference");
    await applyPatch(d, m.patch, m.name);
    overlay(d, c.oracle);
    const x = await runTests(runner, cmd, d);
    mutants.push({ name: m.name, killed: !x.ok });
    if (x.ok) reasons.push(`mutant ${m.name} is not detected by the oracle`);
  }
  return { valid: reasons.length === 0, reasons, base: b, reference: r, mutants };
}
