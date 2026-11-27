// Filesystem scan of a checkout for SEC-01 detection. It walks the REAL tree (not `git ls-files`), so
// worker-edited .gitignore files cannot hide anything, never follows symlinks, and never opens special
// files. A baseline inventory recorded at approval lets later scans distinguish pre-existing content
// (e.g. the repository's own .github/) from what changed during the task.
import { lstatSync, readdirSync, readlinkSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isProtectedPath, isSensitivePath, protectedRoot } from "./surfaces.ts";

export type EntryType = "file" | "symlink" | "fifo" | "socket" | "device" | "other";
export interface TreeEntry { type: EntryType; mode: number; size: number; mtimeMs: number; target?: string }
export interface TreeScan { entries: Record<string, TreeEntry>; errors: string[]; truncated: boolean }

export const DEFAULT_SCAN_LIMIT = 300_000;

/** Every non-directory entry below `repo` except the top-level `.git/` (the Supervisor's own git state). */
export function scanTree(repo: string, limit = DEFAULT_SCAN_LIMIT): TreeScan {
  const entries: Record<string, TreeEntry> = {};
  const errors: string[] = [];
  let count = 0;
  let truncated = false;
  const walk = (dir: string) => {
    if (truncated) return;
    let names: string[];
    try { names = readdirSync(dir); } catch { errors.push(relative(repo, dir) || "."); return; }
    for (const n of names.sort()) {
      if (++count > limit) { truncated = true; return; }
      const abs = join(dir, n);
      const rel = relative(repo, abs).split(sep).join("/");
      if (rel === ".git") continue;
      let st;
      try { st = lstatSync(abs); } catch { errors.push(rel); continue; }
      if (st.isDirectory()) { walk(abs); continue; }
      const type: EntryType = st.isFile() ? "file" : st.isSymbolicLink() ? "symlink" : st.isFIFO() ? "fifo" : st.isSocket() ? "socket" : st.isCharacterDevice() || st.isBlockDevice() ? "device" : "other";
      const e: TreeEntry = { type, mode: st.mode & 0o7777, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
      if (type === "symlink") { try { e.target = readlinkSync(abs); } catch { errors.push(rel); } }
      entries[rel] = e;
    }
  };
  walk(repo);
  return { entries, errors: errors.sort(), truncated };
}

export function recordInventory(repo: string, file: string): { file: string; digest: string; entries: number; truncated: boolean } {
  const scan = scanTree(repo);
  const text = JSON.stringify(scan);
  writeFileSync(file, text, { mode: 0o600 });
  return { file, digest: createHash("sha256").update(text).digest("hex"), entries: Object.keys(scan.entries).length, truncated: scan.truncated };
}

/** The recorded baseline, or undefined if missing or tampered with (digest mismatch). */
export function loadInventory(file: string | undefined, digest: string | undefined): TreeScan | undefined {
  if (!file || !digest) return undefined;
  try {
    const text = readFileSync(file, "utf8");
    if (createHash("sha256").update(text).digest("hex") !== digest) return undefined;
    return JSON.parse(text) as TreeScan;
  } catch { return undefined; }
}

const sig = (e: TreeEntry | undefined) => (e ? `${e.type}:${e.mode}:${e.size}:${e.mtimeMs}:${e.target ?? ""}` : "");

export interface SurfaceReview {
  /** Block completion and acceptance; escalate to the engineer. */
  violations: string[];
  /** Allowed, but acceptance requires the engineer's explicit acknowledgement. */
  sensitive: string[];
}

/**
 * Compare the checkout with the baseline inventory. `visible` = files git reports (tracked + untracked,
 * not ignored); anything else that changed is ignored content (build output, caches, dependencies).
 * Without a trustworthy baseline every surface counts as changed: fail closed.
 */
export function reviewSurfaces(repo: string, baseline: TreeScan | undefined, visible: Set<string>, limit = DEFAULT_SCAN_LIMIT): SurfaceReview {
  const now = scanTree(repo, limit);
  const violations: string[] = [];
  const sensitive: string[] = [];
  if (now.truncated) violations.push(`filesystem scan incomplete (more than ${limit} entries): host-executed surfaces cannot be verified`);
  for (const rel of now.errors) violations.push(`${rel}: could not be inspected (unreadable)`);
  if (!baseline) sensitive.push("no trustworthy baseline inventory: every pre-existing file is treated as changed");
  const ignoredDirs = new Map<string, number>();
  const realRepo = resolve(repo);
  for (const [rel, e] of Object.entries(now.entries)) {
    const before = baseline?.entries[rel];
    if (sig(before) === sig(e)) continue; // unchanged since approval
    if (isProtectedPath(rel)) violations.push(`${protectedRoot(rel)}: host-executed surface ${before ? "modified" : "created"} (git metadata/hooks, env activation, build wrapper, IDE/agent/CI configuration)`);
    if (e.type === "fifo" || e.type === "socket" || e.type === "device" || e.type === "other") violations.push(`${rel}: special file (${e.type})`);
    if (e.type === "symlink") {
      const t = e.target ?? "";
      const dest = isAbsolute(t) ? resolve(t) : resolve(realRepo, rel, "..", t);
      if (isAbsolute(t) || !(dest === realRepo || dest.startsWith(realRepo + sep))) violations.push(`${rel}: symlink escapes the repository (→ ${t})`);
      else sensitive.push(`${rel}: new or changed symlink (→ ${t})`);
    }
    if (e.type === "file") {
      if (isSensitivePath(rel)) sensitive.push(`${rel}: build or execution definition changed`);
      if (e.mode & 0o111 && (!before || !(before.mode & 0o111))) sensitive.push(`${rel}: new executable file`);
      if (!visible.has(rel)) {
        const top = rel.includes("/") ? `${rel.split("/")[0]}/` : rel;
        ignoredDirs.set(top, (ignoredDirs.get(top) ?? 0) + 1);
      }
    }
  }
  if (baseline) for (const rel of Object.keys(baseline.entries)) if (!now.entries[rel] && isProtectedPath(rel)) violations.push(`${protectedRoot(rel)}: host-executed surface deleted`);
  for (const [top, n] of [...ignoredDirs].sort()) {
    sensitive.push(`${top}: ${n} ignored file(s) written during the task (build output or caches; host tools such as an incremental build or your IDE may run them). Clean them (e.g. \`mvn clean\`) before running host tools if you did not expect them.`);
  }
  return { violations: [...new Set(violations)], sensitive: [...new Set(sensitive)] };
}
