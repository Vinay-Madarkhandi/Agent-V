// Evidence-based verification. All git calls are read-only (GIT_OPTIONAL_LOCKS=0
// prevents index refresh writes). Verification commands run JAILED in a
// Supervisor-owned snapshot copy, so worker code cannot disturb or forge them,
// and the evidence is bound to the content fingerprint of the exact state copied.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type { CommandEvidence, TestAnalysis, TestCaseResult, VerificationEvidence, Baseline, Plan, TaskState } from "./state.ts";
import { adapterFor, diffInventory, testFileStats, type TestFileStats, type TestMethod } from "./evidence/tests.ts";
import { readFilesAt } from "./grounding/repo-facts.ts";
import type { ProjectConfig } from "./config.ts";
import { exec, matchesAny, newId, nowIso, redact, sha256 } from "./util/misc.ts";
import { atomicWrite, ensureDir } from "./util/fs.ts";
import { isProtectedPath, isSensitivePath } from "./security/surfaces.ts";
import { loadInventory, recordInventory, reviewSurfaces } from "./security/tree-scan.ts";

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
async function git(repo: string, args: string[]): Promise<string> {
  const r = await exec(["git", ...args], { cwd: repo, env: GIT_ENV, timeoutMs: 60_000, maxBytes: 64 * 1024 * 1024 });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

const lexists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

/** Tracked + untracked (not ignored) entries that currently exist (dangling symlinks included). */
export async function contentFiles(repo: string): Promise<string[]> {
  const out = await git(repo, ["ls-files", "-co", "--exclude-standard", "-z"]);
  return [...new Set(out.split("\0").filter(Boolean))].filter((p) => lexists(join(repo, p.replace(/\/$/, "")))).sort();
}

/** A fingerprint entry that is not plain content. Never read, never copied; hashed as a marker; blocks completion. */
export interface FsAnomaly { path: string; kind: "nested-repository" | "directory" | "special-file" | "unreadable" | "vanished" }

/**
 * Hash one entry WITHOUT following symlinks and WITHOUT opening anything but regular files
 * (a FIFO would block, a directory throws EISDIR). SEC-02.
 */
function entryLine(base: string, f: string): { line: string; anomaly?: FsAnomaly["kind"] } {
  if (f.endsWith("/")) return { line: `${f}\0anomaly:nested-repository\n`, anomaly: "nested-repository" }; // git reports embedded repos as "dir/"
  const p = join(base, f);
  let st;
  try { st = lstatSync(p); } catch { return { line: `${f}\0anomaly:vanished\n`, anomaly: "vanished" }; }
  const x = st.mode & 0o111 ? "x" : "-";
  if (st.isSymbolicLink()) {
    try { return { line: `${f}\0${x}\0${sha256(`symlink:${readlinkSync(p)}`)}\n` }; } catch { return { line: `${f}\0anomaly:unreadable\n`, anomaly: "unreadable" }; }
  }
  if (st.isDirectory()) return { line: `${f}\0anomaly:directory\n`, anomaly: "directory" };
  if (!st.isFile()) return { line: `${f}\0anomaly:special-file\n`, anomaly: "special-file" };
  try { return { line: `${f}\0${x}\0${sha256(readFileSync(p))}\n` }; } catch { return { line: `${f}\0anomaly:unreadable\n`, anomaly: "unreadable" }; }
}

/** Deterministic hash of HEAD + entries. `preset` marks entries already known to be anomalies (used for snapshot copies). */
function hashEntries(base: string, files: string[], head: string, preset?: Map<string, FsAnomaly["kind"]>): { stateId: string; anomalies: FsAnomaly[] } {
  const hash = createHash("sha256").update(`HEAD ${head}\n`);
  const anomalies: FsAnomaly[] = [];
  for (const f of files) {
    const known = preset?.get(f);
    const r = known ? { line: `${f}\0anomaly:${known}\n`, anomaly: known } : entryLine(base, f);
    if (r.anomaly) anomalies.push({ path: f, kind: r.anomaly });
    hash.update(r.line);
  }
  return { stateId: hash.digest("hex"), anomalies };
}

/**
 * Content fingerprint: HEAD + (path, exec bit, sha256) of every non-ignored entry. Never throws on
 * unusual filesystem content: anomalies (embedded repos, special or unreadable files, entries that
 * vanished while hashing) are hashed as markers and reported, so they change the state id and block
 * completion instead of crashing the loop.
 */
export async function fingerprint(repo: string, head?: string): Promise<{ stateId: string; head: string; files: number; anomalies: FsAnomaly[] }> {
  const h = head ?? (await git(repo, ["rev-parse", "HEAD"])).trim();
  const files = await contentFiles(repo);
  const r = hashEntries(repo, files, h);
  return { stateId: r.stateId, head: h, files: files.length, anomalies: r.anomalies };
}

/** Refs, stash, remotes and HEAD: any difference means someone mutated git state. */
export async function refsSnapshot(repo: string): Promise<string> {
  const parts = await Promise.all([
    git(repo, ["symbolic-ref", "-q", "HEAD"]).catch(() => "detached"),
    git(repo, ["rev-parse", "HEAD"]),
    git(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]),
    git(repo, ["stash", "list"]).catch(() => ""),
    git(repo, ["config", "--local", "--get-regexp", "^(remote|branch)\\."]).catch(() => ""),
  ]);
  return parts.map((p) => p.trim()).join("\n--\n");
}


export async function changedFiles(repo: string): Promise<string[]> {
  const out = await git(repo, ["status", "--porcelain", "-uall", "-z"]);
  const files: string[] = [];
  const entries = out.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    files.push(e.slice(3));
    if (e[0] === "R" || e[0] === "C") i++; // rename source follows
  }
  return [...new Set(files)].sort();
}

// ------------------------------------------------------------ test integrity
// Stage 0: test weakening is judged with the SAME static analysis the evidence gate uses (evidence/tests.ts):
// comments and string literals do not count, assertion APIs are recognized by the adapter, and disabled
// means annotation-disabled or unconditionally aborted. Files no adapter handles are not assessed.

export async function baselineFor(repo: string, project: ProjectConfig, inventoryFile?: string): Promise<Baseline> {
  const fp = await fingerprint(repo);
  const testStats: Record<string, TestFileStats> = {};
  for (const f of (await contentFiles(repo)).filter((f) => matchesAny(f, project.testGlobs))) {
    const s = testFileStats(f, readFileSync(join(repo, f), "utf8"));
    if (s) testStats[f] = s;
  }
  const tree = inventoryFile ? (ensureDir(dirname(inventoryFile)), recordInventory(repo, inventoryFile)) : undefined;
  return { stateId: fp.stateId, head: fp.head, refs: await refsSnapshot(repo), testStats, at: nowIso(), ...(tree ? { tree } : {}) };
}

/** Possible weakening of the baseline's tests in `repo` (pure apart from reading files; exported for tests). */
export function testWeakeningOf(repo: string, baseline: Baseline): string[] {
  // A baseline recorded before Stage 0 holds counts from a different heuristic: comparing them would be
  // meaningless, so the check fails closed instead (a retry records a fresh baseline).
  if (!baseline.testStats) return ["the task baseline predates the unified test analysis, so test weakening cannot be assessed; retry the task to record a new baseline"];
  const out: string[] = [];
  for (const [f, b] of Object.entries(baseline.testStats)) {
    if (!existsSync(join(repo, f))) { out.push(`deleted test file ${f}`); continue; }
    const s = testFileStats(f, readFileSync(join(repo, f), "utf8")) ?? { tests: 0, asserts: 0, disabled: 0 };
    if (s.tests < b.tests) out.push(`${f}: tests ${b.tests} → ${s.tests}`);
    if (s.asserts < b.asserts) out.push(`${f}: assertions ${b.asserts} → ${s.asserts}`);
    if (s.disabled > b.disabled) out.push(`${f}: disabled or aborted tests ${b.disabled} → ${s.disabled}`);
  }
  return out;
}

// ME-10: build definitions at ANY depth (modules), and every common way to skip or narrow tests.
const isBuildFile = (f: string) => /(^|\/)(pom\.xml|build\.gradle(\.kts)?|gradle\.properties|\.mvn\/maven\.config|\.mvn\/jvm\.config)$/.test(f);
const SKIP_RE = /skipTests|maven\.test\.skip|testFailureIgnore|-DskipTests|-Dtest=|<skip>\s*true|<test>[^<]*<\/test>|<exclude>[^<]*Test|<excludes>|<groups>|<excludedGroups>|failIfNoTests|exclude\s*['"(].*Test|enabled\s*=\s*false|onlyIf\s*\{\s*false/i;

export async function integrity(repo: string, project: ProjectConfig, plan: Plan | undefined, baseline: Baseline | undefined, candidateSurfaces?: { violations: string[]; sensitive: string[] }) {
  const changed = await changedFiles(repo);
  const touch = plan?.touchSet ?? [];
  const scopeViolations = changed.filter((f) => !matchesAny(f, touch));
  // Stage 0: one classifier for host-executed surfaces (security/surfaces.ts, any depth) plus the project's own list.
  const forbiddenChanges = changed.filter((f) => isProtectedPath(f) || matchesAny(f, project.forbiddenPaths));
  const testWeakening: string[] = [];
  if (baseline) {
    testWeakening.push(...testWeakeningOf(repo, baseline));
    for (const f of changed.filter(isBuildFile)) {
      const diff = await git(repo, ["diff", "HEAD", "--", f]).catch(() => "");
      const added = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
      if (added.some((l) => SKIP_RE.test(l))) testWeakening.push(`${f}: adds test-skipping configuration`);
    }
  }
  // SEC-01: host-executed surfaces, nested repos, escaping symlinks and special files, from a real
  // filesystem walk (independent of .gitignore), compared with the approval-time inventory.
  // A candidate snapshot carries its own authoritative classification (built from the artifact manifest and
  // the workspace scan); comparing its fresh checkout against an mtime inventory would be meaningless.
  const surfaces = candidateSurfaces ?? reviewSurfaces(repo, loadInventory(baseline?.tree?.file, baseline?.tree?.digest), new Set(await contentFiles(repo)));
  const sensitiveChanges = [...new Set([...changed.filter(isSensitivePath).map((f) => `${f}: build or execution definition changed`), ...surfaces.sensitive])];
  return { changed, scopeViolations, forbiddenChanges, testWeakening, securityViolations: surfaces.violations, sensitiveChanges };
}

// ------------------------------------------------------------ snapshot copy + jailed run

/**
 * Copy exactly the fingerprinted content (no .git, no ignored build output) into dest. Symlinks are
 * copied as links (never followed); anomalies (embedded repos, special or unreadable files) are NOT copied.
 */
export async function snapshotCopy(repo: string, dest: string): Promise<{ files: string[]; anomalies: FsAnomaly[] }> {
  const files = await contentFiles(repo);
  const anomalies: FsAnomaly[] = [];
  for (const f of files) {
    const probe = entryLine(repo, f);
    if (probe.anomaly) { anomalies.push({ path: f, kind: probe.anomaly }); continue; }
    const src = join(repo, f);
    const to = join(dest, f);
    mkdirSync(dirname(to), { recursive: true });
    try {
      if (lstatSync(src).isSymbolicLink()) symlinkSync(readlinkSync(src), to);
      else copyFileSync(src, to);
    } catch { anomalies.push({ path: f, kind: "vanished" }); }
  }
  return { files, anomalies };
}

/** Fingerprint of a snapshot copy, computed the same way; anomalies seen in the source are hashed as the same markers. */
export function fingerprintCopy(dir: string, files: string[], head: string, anomalies: FsAnomaly[] = []): string {
  return hashEntries(dir, files, head, new Map(anomalies.map((a) => [a.path, a.kind]))).stateId;
}

export function parseSurefire(dir: string): TestCaseResult[] {
  if (!existsSync(dir)) return [];
  const out: TestCaseResult[] = [];
  for (const f of readdirSync(dir).filter((n) => n.startsWith("TEST-") && n.endsWith(".xml"))) {
    const xml = readFileSync(join(dir, f), "utf8");
    const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) {
      const attrs = m[1];
      // XML allows either quote style. A test case without a readable identity is not counted as anything.
      const name = /\bname=(["'])(.*?)\1/.exec(attrs)?.[2];
      const className = /\bclassname=(["'])(.*?)\1/.exec(attrs)?.[2];
      if (!name || !className) continue;
      const body = m[3] ?? "";
      const status = /<failure\b/.test(body) ? "failed" : /<error\b/.test(body) ? "error" : /<skipped\b/.test(body) ? "skipped" : "passed";
      out.push({ className, name: name.replace(/\(\)$/, ""), status });
    }
  }
  return out;
}

/**
 * Static test analysis of the verified snapshot against the baseline commit (its HEAD), plus what actually
 * executed. Undefined when no adapter applies (then [test] criteria fail closed in the gate).
 */
export async function analyseTests(repo: string, project: ProjectConfig, results: TestCaseResult[]): Promise<TestAnalysis | undefined> {
  if (!project.testGlobs.length) return undefined;
  const isTest = (f: string) => matchesAny(f, project.testGlobs);
  const candFiles = (await contentFiles(repo)).filter(isTest);
  const adapter = adapterFor(candFiles);
  if (!adapter) return undefined;
  const parse = (files: { path: string; content: string }[]): TestMethod[] => files.filter((f) => adapter.handles(f.path)).flatMap((f) => adapter.parse(f.path, f.content));
  const cand = parse(candFiles.filter((f) => adapter.handles(f)).map((f) => { try { return { path: f, content: readFileSync(join(repo, f), "utf8") }; } catch { return { path: f, content: "" }; } }));
  const base = parse(await readFilesAt(repo, "HEAD", isTest).catch(() => []));
  const { changes, deleted } = diffInventory(base, cand);
  const ran = new Set(results.filter((r) => r.status !== "skipped").map((r) => adapter.resultId(r)));
  return {
    adapter: adapter.name,
    methods: cand.slice(0, 2000).map((m) => ({ id: m.id, path: m.path, line: m.line, disabled: m.disabled, assertions: m.assertions })),
    changes, deleted,
    executed: ran.size,
    skipped: results.filter((r) => r.status === "skipped").map((r) => adapter.resultId(r)),
    newNotExecuted: cand.filter((m) => !m.disabled && changes[m.id] !== "unchanged" && !ran.has(m.id)).map((m) => m.id),
  };
}

export interface VerifyRunner {
  /** Run argv inside the verification sandbox with cwd = snapshot dir. */
  run(argv: string[], cwd: string, timeoutMs: number, env?: Record<string, string>): Promise<{ code: number | null; timedOut: boolean; durationMs: number; output: string }>;
}

export async function verify(o: {
  repo: string; project: ProjectConfig; task: TaskState; evidenceDir: string; snapshotRoot: string; runner: VerifyRunner;
  /** Repository whose refs are compared with the baseline (the workspace; a candidate snapshot is a fresh clone). */
  refsRepo?: string;
  /** Bind the evidence to an exact delivery candidate (repo = its materialized snapshot). */
  bind?: { candidate: NonNullable<VerificationEvidence["candidate"]>; surfaces: { violations: string[]; sensitive: string[] } };
}): Promise<VerificationEvidence> {
  const id = newId("ev");
  const before = await fingerprint(o.repo);
  const dest = ensureDir(join(o.snapshotRoot, id, "repo"));
  const copy = await snapshotCopy(o.repo, dest);
  const copyState = fingerprintCopy(dest, copy.files, before.head, copy.anomalies);
  const after = await fingerprint(o.repo);
  const stable = before.stateId === after.stateId && copyState === before.stateId;
  // Security review BEFORE running anything: an unsafe checkout is never built, even in the jail (fail closed).
  const integ = await integrity(o.repo, o.project, o.task.plan, o.task.baseline, o.bind?.surfaces);
  const securityViolations = [...new Set([...before.anomalies.map((a) => `${a.path}: ${a.kind} (fingerprint anomaly)`), ...integ.securityViolations])];
  // D5: test reports may only come from THIS jailed run. Reports already present in the candidate (e.g. a worker
  // committed TEST-*.xml under a non-ignored report directory) are fabricated evidence: removed, flagged, and the
  // verification fails closed (nothing is run on a candidate that tried to forge its results).
  for (const c of o.project.verify) {
    if (!c.reportsDir) continue;
    const pre = join(dest, c.reportsDir);
    if (existsSync(pre)) {
      securityViolations.push(`${c.reportsDir}: test reports are present in the candidate (fabricated evidence is never read)`);
      rmSync(pre, { recursive: true, force: true });
    }
  }
  const commands: CommandEvidence[] = [];
  if (stable && !securityViolations.length) {
    for (const c of o.project.verify) {
      const r = await o.runner.run(c.argv, dest, c.timeoutMs, c.env);
      const outputFile = join(o.evidenceDir, id, `${c.id}.log`);
      const text = redact(r.output);
      atomicWrite(outputFile, text);
      commands.push({ id: c.id, argv: c.argv, exit: r.code, timedOut: r.timedOut, durationMs: r.durationMs, outputFile, outputTail: text.slice(-3000) });
      if (r.code !== 0) break;
    }
  }
  const tests = o.project.verify.flatMap((c) => (c.reportsDir ? parseSurefire(join(dest, c.reportsDir)) : []));
  const testAnalysis = await analyseTests(o.repo, o.project, tests);
  const refsNow = await refsSnapshot(o.refsRepo ?? o.repo);
  const diffStat = (await git(o.repo, ["diff", "--stat", "HEAD"]).catch(() => "")).trim();
  const ev: VerificationEvidence = {
    id,
    stateId: `${stable ? "" : "unstable:"}${o.bind ? o.bind.candidate.candidateId : before.stateId}`,
    ...(o.bind ? { candidate: o.bind.candidate } : {}),
    at: nowIso(),
    commands,
    tests,
    // ME-10: a zero exit code is not test evidence. If the candidate has tests, some must have run, and every
    // new or changed test must have run (an excluded new test is the classic false completion).
    passed: stable && !securityViolations.length && commands.length === o.project.verify.length && commands.every((c) => c.exit === 0 && !c.timedOut) && tests.every((t) => t.status === "passed" || t.status === "skipped")
      && !(testAnalysis && testAnalysis.methods.length > 0 && testAnalysis.executed === 0) && !testAnalysis?.newNotExecuted.length,
    ...(testAnalysis ? { testAnalysis } : {}),
    changedFiles: integ.changed,
    diffStat: diffStat + (integ.changed.length ? `\nchanged (incl. untracked): ${integ.changed.join(", ")}` : ""),
    refsEqualBaseline: o.task.baseline ? refsNow === o.task.baseline.refs : true,
    integrity: { scopeViolations: integ.scopeViolations, forbiddenChanges: integ.forbiddenChanges, testWeakening: integ.testWeakening, securityViolations, sensitiveChanges: integ.sensitiveChanges },
  };
  atomicWrite(join(o.evidenceDir, id, "evidence.json"), JSON.stringify({ ...ev, unstable: !stable, copyState }, null, 2));
  return ev;
}

// ------------------------------------------------------------ completion gate
// Enforcement lives in evidence/gate.ts (Phase 3: collection, interpretation and enforcement are separate).
export { classifyRef, completionGate, evidenceCatalog, gateSignature, validReviewFor, type EvidenceCatalog, type EvidenceRecord, type GateCode, type GateInput, type GateProblem, type RefKind } from "./evidence/gate.ts";
