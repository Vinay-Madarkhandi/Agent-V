// Workspace lifecycle (revised D4, Option A). Each task gets a Supervisor-owned, isolated checkout;
// workers never write the human's checkout. This module owns ONLY the workspace lifecycle:
// provisioning, identity/ownership, candidate (delivery artifact), exact candidate snapshots,
// origin inspection, delivery application and boundary-checked removal. No reasoning, memory or
// orchestration lives here. See docs/SECURITY.md (invariants W-1..W-11).
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { supervisorHome } from "../config.ts";
import { exec, nowIso } from "../util/misc.ts";
import { isProtectedPath, isSensitivePath, protectedRoot } from "../security/surfaces.ts";
import { loadInventory, recordInventory, reviewSurfaces } from "../security/tree-scan.ts";

export interface WorkspaceRecord {
  taskId: string;
  /** $SUPERVISOR_HOME/workspaces/<taskId> (owner marker + repo + candidates). */
  root: string;
  /** The isolated checkout the implementer works in. */
  path: string;
  /** Realpath of the human's checkout (delivery target only). */
  originPath: string;
  /** Baseline commit: the origin HEAD at provisioning (clean origin, D4). */
  baseHead: string;
  /** Origin fingerprint at provisioning (HEAD + every non-ignored file). Delivery requires it unchanged. */
  originStateId: string;
  createdAt: string;
  /** Filesystem inventory of the workspace right after provisioning (SEC-01 detection baseline). */
  inventory?: { file: string; digest: string; entries: number; truncated: boolean };
}

export interface ManifestEntry { path: string; status: "A" | "M" | "D" | "T"; oldMode: string; newMode: string; oldBlob: string; newBlob: string }

export interface Candidate {
  baseHead: string;
  /** The delivery artifact: a binary-safe git patch of the complete intended change. */
  patch: Buffer;
  artifactSha: string;
  /** Identity bound to evidence: baseline + artifact + violations. */
  candidateId: string;
  files: ManifestEntry[];
  /** Block delivery and completion (exact paths and reasons). */
  violations: string[];
  /** Need the engineer's explicit acknowledgement at acceptance. */
  sensitive: string[];
  /** Ignored workspace content that is NOT part of the artifact (build output, caches). */
  excluded: string[];
}

const MARKER = ".sv-workspace.json";
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = GIT_ENV, maxBytes = 256 * 1024 * 1024): Promise<string> {
  // Supervisor-side git never runs hooks or fsmonitor, whatever any config says.
  const r = await exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env, timeoutMs: 300_000, maxBytes });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim().slice(0, 400)}`);
  return r.stdout;
}

/** Binary-safe git output (patches). */
async function gitBuffer(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<Buffer> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolveP, reject) => {
    const c = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    c.stdout.on("data", (d: Buffer) => out.push(d));
    c.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolveP(Buffer.concat(out)) : reject(new Error(`git ${args.join(" ")} failed: ${err.slice(0, 400)}`))));
  });
}

/** $SUPERVISOR_HOME/workspaces (created 0700; returned as a real path so containment checks are exact). */
export function workspacesRoot(): string {
  const d = join(supervisorHome(), "workspaces");
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return realpathSync(d);
}

const inside = (child: string, parent: string) => { const r = relative(parent, child); return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && r !== ".."); };

// ------------------------------------------------------------------ provisioning

/**
 * Isolated checkout of the origin's committed HEAD: own object copies (no hardlinks), own refs and
 * config, no hooks, no remote, no untracked/ignored/local files. The origin must be clean (D4).
 */
export async function provisionWorkspace(taskId: string, origin: string, opts: { inventoryFile?: string } = {}): Promise<WorkspaceRecord> {
  if (!/^[A-Za-z0-9_.-]+$/.test(taskId)) throw new Error(`invalid task id ${taskId}`);
  const originPath = realpathSync(origin);
  const st = await git(originPath, ["status", "--porcelain", "-uall"]);
  if (st.trim()) throw new Error(`working tree of ${originPath} is not clean; commit or stash your changes first (D4)`);
  const baseHead = (await git(originPath, ["rev-parse", "HEAD"])).trim();
  const { fingerprint } = await import("../verify.ts");
  const originStateId = (await fingerprint(originPath)).stateId;
  const root = join(workspacesRoot(), taskId);
  if (inside(root, originPath) || inside(originPath, root)) throw new Error("refusing a workspace inside the origin checkout (or the origin inside the workspace area)");
  if (existsSync(root)) rmSync(root, { recursive: true, force: true }); // a half-provisioned previous attempt (no workspace.created yet)
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // Marker first: an interrupted provisioning is recognisable (state "provisioning") and removable.
  writeFileSync(join(root, MARKER), JSON.stringify({ taskId, originPath, createdAt: nowIso(), state: "provisioning" }), { mode: 0o600 });
  const path = join(root, "repo");
  await git(root, ["clone", "--quiet", "--no-hardlinks", "--no-checkout", "--no-tags", "--template=", originPath, path]);
  await git(path, ["checkout", "--quiet", "--detach", baseHead]);
  await git(path, ["remote", "remove", "origin"]).catch(() => undefined);
  const rec: WorkspaceRecord = { taskId, root, path, originPath, baseHead, originStateId, createdAt: nowIso() };
  writeFileSync(join(root, MARKER), JSON.stringify({ taskId, originPath, createdAt: rec.createdAt, state: "ready" }), { mode: 0o600 });
  if (opts.inventoryFile) { mkdirSync(dirname(opts.inventoryFile), { recursive: true }); rec.inventory = recordInventory(path, opts.inventoryFile); }
  return rec;
}

// ------------------------------------------------------------------ candidate

const MODE_SYMLINK = "120000";
const MODE_GITLINK = "160000";

/**
 * The delivery artifact from the workspace, computed through a TEMPORARY index (the worker-visible
 * index is never touched): `add -A` (tracked changes, deletions, untracked non-ignored files), then a
 * binary patch against the baseline commit. Ignored content is excluded and reported. Protected
 * surfaces, symlinks, gitlinks (nested repositories) and filesystem violations block the candidate.
 */
export async function buildCandidate(ws: WorkspaceRecord): Promise<Candidate> {
  const tmpIndex = join(ws.root, `.candidate-index-${process.pid}`);
  rmSync(tmpIndex, { force: true });
  const env = { ...GIT_ENV, GIT_INDEX_FILE: tmpIndex };
  try {
    await git(ws.path, ["read-tree", ws.baseHead], env);
    const stagingErrors: string[] = [];
    // Special files and other unstageable entries make `add` fail: never fatal, always a violation.
    await git(ws.path, ["add", "-A", "--ignore-errors", "--", "."], env).catch((e: Error) => { stagingErrors.push(`workspace content could not be staged: ${e.message.slice(0, 300)}`); });
    const raw = await git(ws.path, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", ws.baseHead], env);
    const patch = await gitBuffer(ws.path, ["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", ws.baseHead], env);
    const files = parseRaw(raw);
    const violations: string[] = [];
    const sensitive: string[] = [];
    for (const f of files) {
      if (isProtectedPath(f.path)) violations.push(`${protectedRoot(f.path)}: protected host-executed surface cannot be delivered`);
      if (f.newMode === MODE_SYMLINK) violations.push(`${f.path}: symlinks are not supported in delivery artifacts`);
      if (f.newMode === MODE_GITLINK) violations.push(`${f.path}: nested repository (gitlink) cannot be delivered`);
      if (isSensitivePath(f.path)) sensitive.push(`${f.path}: build or execution definition ${f.status === "D" ? "deleted" : f.status === "A" ? "added" : "changed"}`);
      if (f.newMode === "100755" && f.oldMode !== "100755") sensitive.push(`${f.path}: new executable file`);
    }
    // Filesystem review of the whole workspace (independent of git ignore rules): special files, escaping
    // symlinks, protected surfaces in ignored places, unreadable entries. Ignored regular files are not
    // sensitive here: they are excluded from the artifact and never reach the origin.
    const visible = new Set((await git(ws.path, ["ls-files", "-co", "--exclude-standard", "-z"])).split("\0").filter(Boolean));
    const surfaces = reviewSurfaces(ws.path, loadInventory(ws.inventory?.file, ws.inventory?.digest), visible);
    const excluded: string[] = [];
    for (const s of surfaces.sensitive) {
      if (/ignored file\(s\) written during the task/.test(s)) excluded.push(`${s.split(":")[0]} excluded from delivery (ignored build output or caches)`);
      else if (/no trustworthy baseline inventory/.test(s)) sensitive.push(s);
      // symlink / executable notes are covered by the manifest above
    }
    for (const v of [...surfaces.violations, ...stagingErrors]) violations.push(v);
    const uniqueViolations = [...new Set(violations)].sort();
    const artifactSha = sha256(patch);
    return {
      baseHead: ws.baseHead, patch, artifactSha, files,
      candidateId: sha256(`candidate\nbase ${ws.baseHead}\nartifact ${artifactSha}\nviolations ${uniqueViolations.join("\n")}`),
      violations: uniqueViolations, sensitive: [...new Set(sensitive)].sort(), excluded: excluded.sort(),
    };
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

function parseRaw(raw: string): ManifestEntry[] {
  const parts = raw.split("\0");
  const out: ManifestEntry[] = [];
  for (let i = 0; i < parts.length - 1; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])/.exec(parts[i]);
    if (!m) continue;
    out.push({ oldMode: m[1], newMode: m[2], oldBlob: m[3], newBlob: m[4], status: m[5] as ManifestEntry["status"], path: parts[i + 1] });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function saveArtifact(dir: string, c: Candidate): { patchFile: string; manifestFile: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const patchFile = join(dir, `${c.artifactSha}.patch`);
  const manifestFile = join(dir, `${c.artifactSha}.json`);
  writeFileSync(patchFile, c.patch, { mode: 0o600 });
  writeFileSync(manifestFile, JSON.stringify({ baseHead: c.baseHead, artifactSha: c.artifactSha, candidateId: c.candidateId, files: c.files, violations: c.violations, sensitive: c.sensitive, excluded: c.excluded }, null, 2), { mode: 0o600 });
  return { patchFile, manifestFile };
}

// ------------------------------------------------------------------ exact candidate snapshot

/**
 * A fresh, no-hardlink clone of the workspace at the baseline with exactly the artifact applied
 * (`git apply --index`). The patch is re-derived from the snapshot and must hash identically:
 * verification and review therefore see precisely what would be delivered. Cached per candidateId.
 */
export async function materializeCandidate(ws: WorkspaceRecord, c: Candidate, keep = 2): Promise<string> {
  const dir = join(ws.root, "candidates", c.candidateId.slice(0, 32));
  const path = join(dir, "repo");
  const ok = join(dir, ".complete");
  if (existsSync(ok)) return path;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await git(dir, ["clone", "--quiet", "--no-hardlinks", "--no-checkout", "--no-tags", "--template=", ws.path, path]);
  await git(path, ["checkout", "--quiet", "--detach", c.baseHead]);
  await git(path, ["remote", "remove", "origin"]).catch(() => undefined);
  if (c.patch.length) {
    const pf = join(dir, "artifact.patch");
    writeFileSync(pf, c.patch, { mode: 0o600 });
    await git(path, ["apply", "--index", "--binary", "--whitespace=nowarn", pf]);
    rmSync(pf, { force: true });
  }
  const rederived = await gitBuffer(path, ["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", c.baseHead], GIT_ENV);
  if (sha256(rederived) !== c.artifactSha) throw new Error("candidate snapshot does not reproduce the delivery artifact exactly; refusing to verify it");
  writeFileSync(ok, c.candidateId);
  const root = join(ws.root, "candidates");
  const all = readdirSync(root).map((n) => ({ n, t: statSync(join(root, n)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const d of all.slice(keep)) rmSync(join(root, d.n), { recursive: true, force: true });
  return path;
}

// ------------------------------------------------------------------ origin inspection and delivery

export interface OriginState { realpath: string; head: string; stateId: string; changes: string[] }

export async function inspectOrigin(ws: WorkspaceRecord): Promise<OriginState> {
  const realpath = realpathSync(ws.originPath);
  const head = (await git(realpath, ["rev-parse", "HEAD"])).trim();
  const { fingerprint } = await import("../verify.ts");
  const stateId = (await fingerprint(realpath)).stateId;
  const changes = (await git(realpath, ["status", "--porcelain", "-uall"])).split("\n").filter(Boolean);
  return { realpath, head, stateId, changes };
}

/** Fingerprint the origin WOULD have after applying the candidate (= the exact candidate snapshot's). */
export async function expectedDelivered(snapshot: string): Promise<string> {
  const { fingerprint } = await import("../verify.ts");
  return (await fingerprint(snapshot)).stateId;
}

/** `git apply --check` then `git apply` to the working tree only (never the index, refs or history). */
export async function applyToOrigin(originPath: string, patchFile: string, opts: { checkOnly?: boolean } = {}): Promise<void> {
  await git(originPath, ["apply", "--check", "--binary", "--whitespace=nowarn", patchFile]);
  if (!opts.checkOnly) await git(originPath, ["apply", "--binary", "--whitespace=nowarn", patchFile]);
}

// ------------------------------------------------------------------ removal

/**
 * Remove a task workspace. Refuses unless `root` is exactly $SUPERVISOR_HOME/workspaces/<taskId>,
 * carries this task's owner marker, and neither contains nor is inside the origin (W-10).
 */
export function removeWorkspace(ws: WorkspaceRecord): void {
  const base = workspacesRoot();
  const root = resolve(ws.root);
  if (!existsSync(root)) return;
  const real = realpathSync(root);
  if (real !== join(base, ws.taskId) || dirname(real) !== base) throw new Error(`refusing to remove ${ws.root}: not this task's workspace directory`);
  let marker: { taskId?: string } = {};
  try { marker = JSON.parse(readFileSync(join(real, MARKER), "utf8")); } catch { /* missing */ }
  if (marker.taskId !== ws.taskId) throw new Error(`refusing to remove ${ws.root}: owner marker does not match task ${ws.taskId}`);
  const origin = (() => { try { return realpathSync(ws.originPath); } catch { return resolve(ws.originPath); } })();
  if (inside(origin, real) || inside(real, origin)) throw new Error(`refusing to remove ${ws.root}: overlaps the origin checkout`);
  rmSync(real, { recursive: true, force: true });
}

/**
 * Remove workspaces orphaned by an interrupted task creation: no task journal exists for them and they are
 * older than `minAgeMs`. Each removal goes through the same boundary checks (owner marker, never the origin).
 */
export function gcOrphanWorkspaces(taskExists: (taskId: string) => boolean, minAgeMs = 10 * 60_000): string[] {
  const removed: string[] = [];
  const base = workspacesRoot();
  for (const taskId of readdirSync(base)) {
    if (taskExists(taskId)) continue;
    try {
      const marker = JSON.parse(readFileSync(join(base, taskId, MARKER), "utf8")) as { taskId: string; originPath: string; createdAt: string };
      if (Date.now() - Date.parse(marker.createdAt) < minAgeMs) continue;
      removeWorkspace({ taskId, root: join(base, taskId), path: join(base, taskId, "repo"), originPath: marker.originPath, baseHead: "", originStateId: "", createdAt: marker.createdAt });
      removed.push(taskId);
    } catch { /* not ours or not removable: leave it */ }
  }
  return removed;
}

