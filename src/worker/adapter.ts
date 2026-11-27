// Worker ACP adapter provisioning (L9). The pinned adapter is installed ONCE per
// Supervisor home from a committed lockfile and launched directly by every worker.
// Workers never run `npx` or download an adapter.
//
//   install: release-age check of every locked package (>= 7 days, docs/DEVELOPMENT.md) →
//            `npm ci --ignore-scripts` (npm verifies every tarball against the lockfile's
//            sha512 integrity) → seal: per-file sha256 manifest, then the tree is made read-only.
//   verify:  manifest present, pinned name/version, lockfile unchanged since install,
//            every file present with its sealed digest, no extra files, nothing writable.
//            Used by the Supervisor before creating a worker and by the launcher before
//            every agent spawn (fail closed: exit 72).
//
// Inside the jail the adapter directory is readable but NOT writable (Seatbelt allows writes
// only to the repo and the worker's own directory); file modes are defence in depth.
// This module is imported by the launcher, so it depends on node built-ins only.
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";

export interface AdapterSpec {
  /** npm package that provides the ACP adapter. */
  name: string;
  /** Exact pinned version (must match the committed lockfile). */
  version: string;
  /** Committed directory holding package.json + package-lock.json for the adapter. */
  lockDir: string;
  /** Entry script, relative to the install directory. */
  entry: string;
}

export const CLAUDE_ADAPTER: AdapterSpec = {
  name: "@agentclientprotocol/claude-agent-acp",
  version: "0.99.1",
  lockDir: new URL("../../adapters/claude-agent-acp", import.meta.url).pathname,
  entry: "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
};

export const MANIFEST = ".sv-adapter-manifest.json";
export const MIN_RELEASE_AGE_DAYS = 7;

export type AdapterCode = "ADAPTER_MISSING" | "ADAPTER_CORRUPT" | "ADAPTER_LOCK_MISMATCH" | "ADAPTER_WRITABLE" | "ADAPTER_VERSION_MISMATCH";
export type AdapterCheck = { ok: true; dir: string; entryPath: string; files: number; treeDigest: string } | { ok: false; code: AdapterCode; detail: string };

interface Manifest {
  name: string;
  version: string;
  entry: string;
  lockSha256: string;
  treeDigest: string;
  files: Record<string, string>;
  sealedAt: string;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export function adapterDir(home: string, spec: AdapterSpec): string {
  return join(home, "adapters", `${spec.name.replace(/[@/]/g, "_").replace(/^_+/, "")}@${spec.version}`);
}

function walk(root: string): { files: string[]; problems: string[] } {
  const files: string[] = [];
  const problems: string[] = [];
  const rec = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) rec(p);
      else if (e.isFile()) files.push(p);
      else if (e.isSymbolicLink()) files.push(p); // hashed by link target text, never followed
      else problems.push(`unexpected file type: ${relative(root, p)}`);
    }
  };
  rec(root);
  return { files: files.sort(), problems };
}

function digestOf(root: string, file: string): string {
  const st = lstatSync(file);
  return st.isSymbolicLink() ? `link:${sha256(execFileSync("/usr/bin/readlink", [file], { encoding: "utf8" }))}` : `${st.mode & 0o111 ? "x" : "-"}:${sha256(readFileSync(file))}`;
}

function treeDigest(files: Record<string, string>): string {
  return sha256(Object.keys(files).sort().map((k) => `${k}\0${files[k]}\n`).join(""));
}

/** Verify the installed adapter. `full` re-hashes every file (about 2 s for the Claude adapter). */
export function verifyAdapter(dir: string, spec: Pick<AdapterSpec, "name" | "version" | "lockDir" | "entry">, opts: { full?: boolean } = {}): AdapterCheck {
  const mf = join(dir, MANIFEST);
  if (!existsSync(dir) || !existsSync(mf)) return { ok: false, code: "ADAPTER_MISSING", detail: `adapter ${spec.name}@${spec.version} is not provisioned at ${dir}; run \`agent-v adapter install\`` };
  let m: Manifest;
  try { m = JSON.parse(readFileSync(mf, "utf8")) as Manifest; } catch { return { ok: false, code: "ADAPTER_CORRUPT", detail: "adapter manifest is unreadable" }; }
  if (m.name !== spec.name || m.version !== spec.version || m.entry !== spec.entry) return { ok: false, code: "ADAPTER_VERSION_MISMATCH", detail: `installed ${m.name}@${m.version}, pinned ${spec.name}@${spec.version}` };
  const lock = join(spec.lockDir, "package-lock.json");
  if (!existsSync(lock) || sha256(readFileSync(lock)) !== m.lockSha256) return { ok: false, code: "ADAPTER_LOCK_MISMATCH", detail: "the committed adapter lockfile changed since installation; run `agent-v adapter install`" };
  if (treeDigest(m.files) !== m.treeDigest) return { ok: false, code: "ADAPTER_CORRUPT", detail: "adapter manifest digest mismatch" };
  const entryPath = join(dir, spec.entry);
  if (!m.files[spec.entry] || !existsSync(entryPath)) return { ok: false, code: "ADAPTER_CORRUPT", detail: `adapter entry ${spec.entry} is missing` };
  if (opts.full !== false) {
    const { files, problems } = walk(dir);
    if (problems.length) return { ok: false, code: "ADAPTER_CORRUPT", detail: problems[0] };
    const seen = new Set<string>();
    for (const f of files) {
      const rel = relative(dir, f);
      if (rel === MANIFEST) continue;
      seen.add(rel);
      const want = m.files[rel];
      if (!want) return { ok: false, code: "ADAPTER_CORRUPT", detail: `unexpected file in adapter: ${rel}` };
      const st = lstatSync(f);
      if (!st.isSymbolicLink() && st.mode & 0o222) return { ok: false, code: "ADAPTER_WRITABLE", detail: `adapter file is writable: ${rel}` };
      if (digestOf(dir, f) !== want) return { ok: false, code: "ADAPTER_CORRUPT", detail: `adapter file modified: ${rel}` };
    }
    const missing = Object.keys(m.files).find((k) => !seen.has(k));
    if (missing) return { ok: false, code: "ADAPTER_CORRUPT", detail: `adapter file missing: ${missing}` };
  }
  return { ok: true, dir, entryPath, files: Object.keys(m.files).length, treeDigest: m.treeDigest };
}

/** Record every file's digest, then make the whole tree read-only. */
export function sealAdapter(dir: string, spec: Pick<AdapterSpec, "name" | "version" | "lockDir" | "entry">): Manifest {
  const { files, problems } = walk(dir);
  if (problems.length) throw new Error(`cannot seal adapter: ${problems.join("; ")}`);
  const map: Record<string, string> = {};
  for (const f of files) {
    const rel = relative(dir, f);
    if (rel !== MANIFEST) map[rel] = digestOf(dir, f);
  }
  const m: Manifest = {
    name: spec.name, version: spec.version, entry: spec.entry,
    lockSha256: sha256(readFileSync(join(spec.lockDir, "package-lock.json"))),
    treeDigest: treeDigest(map), files: map, sealedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, MANIFEST), JSON.stringify(m));
  setReadOnly(dir);
  return m;
}

function setReadOnly(dir: string): void {
  const rec = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) rec(p);
      else if (e.isFile()) chmodSync(p, lstatSync(p).mode & 0o555);
    }
    chmodSync(d, 0o555);
  };
  rec(dir);
}

function makeWritable(dir: string): void {
  if (!existsSync(dir)) return;
  const rec = (d: string) => {
    chmodSync(d, 0o755);
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) rec(p);
      else if (e.isFile()) chmodSync(p, 0o644);
    }
  };
  rec(dir);
}

// ------------------------------------------------------------------ release age

export interface LockedPackage { name: string; version: string; integrity?: string }

export function lockedPackages(lockDir: string): LockedPackage[] {
  const lock = JSON.parse(readFileSync(join(lockDir, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string; integrity?: string; link?: boolean; name?: string }> };
  const out: LockedPackage[] = [];
  for (const [path, p] of Object.entries(lock.packages)) {
    if (!path || p.link) continue;
    const name = p.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    out.push({ name, version: p.version!, integrity: p.integrity });
  }
  return out;
}

export type PublishTimeLookup = (name: string, version: string) => Promise<string | undefined>;

export const registryPublishTime: PublishTimeLookup = async (name, version) => {
  const r = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}`, { headers: { accept: "application/json" } });
  if (!r.ok) return undefined;
  const doc = (await r.json()) as { time?: Record<string, string> };
  return doc.time?.[version];
};

export interface AgeReport { ok: boolean; checked: { name: string; version: string; publishedAt?: string; ageDays?: number; ok: boolean; reason?: string }[] }

/** Every locked package must have a verifiable publication time at least `minDays` old (no guessing). */
export async function checkReleaseAge(pkgs: LockedPackage[], lookup: PublishTimeLookup, now = Date.now(), minDays = MIN_RELEASE_AGE_DAYS): Promise<AgeReport> {
  const checked: AgeReport["checked"] = [];
  const queue = [...pkgs];
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      if (!p.integrity) { checked.push({ name: p.name, version: p.version, ok: false, reason: "no integrity hash in lockfile" }); continue; }
      let at: string | undefined;
      try { at = await lookup(p.name, p.version); } catch { at = undefined; }
      if (!at || Number.isNaN(Date.parse(at))) { checked.push({ name: p.name, version: p.version, ok: false, reason: "publication time could not be established" }); continue; }
      const ageDays = (now - Date.parse(at)) / 86_400_000;
      checked.push({ name: p.name, version: p.version, publishedAt: at, ageDays: Math.floor(ageDays * 10) / 10, ok: ageDays >= minDays, reason: ageDays >= minDays ? undefined : `younger than ${minDays} days` });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  checked.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
  return { ok: checked.every((c) => c.ok), checked };
}

// ------------------------------------------------------------------ install

/** Provision the pinned adapter once. Never called by workers. */
export async function installAdapter(home: string, spec: AdapterSpec, o: { lookup?: PublishTimeLookup; npm?: string; log?: (m: string) => void } = {}): Promise<{ dir: string; files: number; packages: number; age: AgeReport }> {
  const log = o.log ?? (() => undefined);
  const pkgs = lockedPackages(spec.lockDir);
  const pinned = pkgs.find((p) => p.name === spec.name);
  if (!pinned || pinned.version !== spec.version) throw new Error(`lockfile does not pin ${spec.name}@${spec.version}`);
  log(`checking release age of ${pkgs.length} locked packages (>= ${MIN_RELEASE_AGE_DAYS} days)`);
  const age = await checkReleaseAge(pkgs, o.lookup ?? registryPublishTime);
  if (!age.ok) {
    const bad = age.checked.filter((c) => !c.ok).slice(0, 10).map((c) => `${c.name}@${c.version}: ${c.reason}`);
    throw new Error(`release-age policy not satisfied: ${bad.join("; ")}`);
  }
  const dir = adapterDir(home, spec);
  const staging = `${dir}.staging-${process.pid}`;
  makeWritable(staging);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  copyFileSync(join(spec.lockDir, "package.json"), join(staging, "package.json"));
  copyFileSync(join(spec.lockDir, "package-lock.json"), join(staging, "package-lock.json"));
  log("npm ci (integrity-checked against the lockfile, install scripts disabled)");
  execFileSync(o.npm ?? "npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", `--min-release-age=${MIN_RELEASE_AGE_DAYS}`, "--cache", join(home, "adapters", ".npm-cache")], { cwd: staging, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, npm_config_update_notifier: "false" } });
  if (!existsSync(join(staging, spec.entry))) throw new Error(`adapter entry ${spec.entry} missing after install`);
  writeFileSync(join(staging, "provenance.json"), JSON.stringify({ adapter: `${spec.name}@${spec.version}`, minReleaseAgeDays: MIN_RELEASE_AGE_DAYS, checkedAt: new Date().toISOString(), packages: age.checked }, null, 2));
  const m = sealAdapter(staging, spec);
  const check = verifyAdapter(staging, spec);
  if (!check.ok) throw new Error(`sealed adapter failed verification: ${check.detail}`);
  if (existsSync(dir)) { makeWritable(dir); rmSync(dir, { recursive: true, force: true }); }
  chmodSync(staging, 0o755);
  renameSync(staging, dir);
  chmodSync(dir, 0o555);
  log(`sealed ${Object.keys(m.files).length} files at ${dir}`);
  return { dir, files: Object.keys(m.files).length, packages: pkgs.length, age };
}
