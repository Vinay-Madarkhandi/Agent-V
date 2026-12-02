import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { findSecret } from "../util/misc.ts";
import { ensureStoreIgnore } from "./store.ts";

/**
 * Memory folder for startDir, walking upward and never accepting the home directory or "/":
 * (a) nearest ancestor that already holds .agent-v/native-memory.json, (b) nearest with .git (file or dir), (c) startDir.
 */
export function resolveProjectFolder(startDir: string): string {
  let cur: string;
  try { cur = realpathSync(startDir); } catch { cur = resolve(startDir); }
  const home = (() => {
    try { return realpathSync(homedir()); } catch { return resolve(homedir()); }
  })();
  let git: string | undefined;
  let dir = cur;
  for (;;) {
    if (dir === home || dir === "/") break;
    if (existsSync(join(dir, ".agent-v", "native-memory.json"))) return dir;
    if (!git && existsSync(join(dir, ".git"))) git = dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return git ?? cur;
}

/** The memory directory, computed exactly like FolderMemory (without opening anything). */
export function storeDirFor(folder: string, storage?: string): string {
  let real: string;
  try { real = realpathSync(folder); } catch { real = resolve(folder); }
  return storage ? join(resolve(storage), createHash("sha256").update(real).digest("hex")) : join(real, ".agent-v");
}

export interface WorkingRecord {
  t: number;
  type: "prompt" | "edit" | "bash" | "signal" | "injected" | "native";
  text?: string;
  path?: string;
  cmd?: string;
  ok?: boolean;
  err?: string;
  ids?: string[];
  sessionId?: string;
  revision?: number;
  /** For native records: number of activity records covered by this checkpoint. */
  covered?: number;
  note?: string;
}

const safeId = (id: unknown) => (typeof id === "string" ? id : "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100) || "unknown";
export const workingPath = (storeDir: string, sessionId: unknown) => join(storeDir, "working", `${safeId(sessionId)}.jsonl`);

/** Written by SessionEnd; late Stop/PreCompact/PostToolUse hooks for an ended session must not recreate its buffer. */
export const endedPath = (storeDir: string, sessionId: unknown) => join(storeDir, "working", `${safeId(sessionId)}.ended`);
/** Serializes checkpoint, append and session-end work for one session. */
export const lockPath = (storeDir: string, sessionId: unknown) => join(storeDir, "working", `${safeId(sessionId)}.lock`);
export const isEnded = (storeDir: string, sessionId: unknown) => existsSync(endedPath(storeDir, sessionId));
export function markEnded(storeDir: string, sessionId: unknown): void {
  const path = endedPath(storeDir, sessionId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  ensureStoreIgnore(storeDir);
  writeFileSync(path, String(Date.now()), { mode: 0o600 });
}
export const clearEnded = (storeDir: string, sessionId: unknown) => rmSync(endedPath(storeDir, sessionId), { force: true });

/** Credentials are never stored: a secret-bearing string is replaced entirely. */
export function scrub(value: unknown, max = 300): string {
  const s = typeof value === "string" ? value : "";
  if (findSecret(s)) return "[redacted: contained a credential]";
  return s.replace(/\s+/g, " ").trim().slice(0, max);
}

export function relPath(folder: string, file: unknown): string {
  if (typeof file !== "string" || !file) return "";
  const rel = relative(folder, resolve(folder, file));
  return scrub(rel.startsWith("..") ? file : rel, 300);
}

export function appendWorking(storeDir: string, sessionId: unknown, record: Omit<WorkingRecord, "t"> & { t?: number }): void {
  const path = workingPath(storeDir, sessionId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  ensureStoreIgnore(storeDir);
  appendFileSync(path, JSON.stringify({ t: Date.now(), ...record }) + "\n", { mode: 0o600 });
}

export function readWorking(storeDir: string, sessionId: unknown): WorkingRecord[] {
  let raw: string;
  try { raw = readFileSync(workingPath(storeDir, sessionId), "utf8"); } catch { return []; }
  const out: WorkingRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === "object" && typeof r.type === "string") out.push(r);
    } catch { /* skip torn line */ }
  }
  return out;
}

export function clearWorking(storeDir: string, sessionId: unknown): void {
  rmSync(workingPath(storeDir, sessionId), { force: true });
}

const RUNNERS = [
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|typecheck|lint|check)(:\S+)?(\s|$)/,
  /^(npx|bunx|pnpm\s+dlx)\s+(-\S+\s+)*(vitest|jest|tsc|mocha|eslint|playwright)(\s|$)/,
  /^(vitest|jest|pytest|tsc|mocha|eslint)(\s|$)/,
  /^python3?\s+-m\s+pytest(\s|$)/,
  /^cargo\s+(test|build|clippy)(\s|$)/,
  /^go\s+(test|build|vet)(\s|$)/,
  /^make\s+(test|check|build)(\s|$)/,
  /^(gradle|\.\/gradlew|gradlew|mvn)\s+test(\s|$)/,
];

/** True when the command runs a test/build/typecheck/lint tool and is not a pipeline (whose exit code is the last stage's). */
export function isVerification(cmd: string): boolean {
  if (/(?<!\|)\|(?!\|)/.test(cmd)) return false;
  return cmd.split(/&&|;/).some(segment => {
    const program = segment.trim().replace(/^(\w+=\S*\s+)+/, "");
    return RUNNERS.some(re => re.test(program));
  });
}
const isActivity = (r: WorkingRecord) => r.type === "prompt" || r.type === "edit" || r.type === "bash" || r.type === "signal";

export interface RecoveryPair { failed: string; err: string; fixed: string; files: string[] }

export interface WorkingSummary {
  prompts: number;
  firstPrompt: string;
  activity: number;
  editedFiles: string[];
  bashCount: number;
  failedCount: number;
  signals: string[];
  verification?: { cmd: string; ok: boolean; editedAfter: boolean };
  recoveries: RecoveryPair[];
  text: string;
}

/** Pure digest of one session's working memory. */
export function summarize(records: WorkingRecord[], projects: string[] = []): WorkingSummary {
  const prompts = records.filter(r => r.type === "prompt");
  const bashes = records.filter(r => r.type === "bash");
  const editedFiles = [...new Set(records.filter(r => r.type === "edit" && r.path).map(r => r.path!))];
  const signals = records.filter(r => r.type === "signal" && r.text).map(r => r.text!);

  let verification: WorkingSummary["verification"];
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type === "bash" && r.cmd && isVerification(r.cmd)) {
      verification = { cmd: r.cmd, ok: r.ok !== false, editedAfter: records.slice(i + 1).some(x => x.type === "edit") };
      break;
    }
  }

  const recoveries: RecoveryPair[] = [];
  const used = new Set<number>(), seen = new Set<string>();
  const key = (cmd: string) => cmd.trim().split(/\s+/).slice(0, 2).join(" ");
  for (let i = 0; i < records.length && recoveries.length < 5; i++) {
    const f = records[i];
    if (f.type !== "bash" || f.ok !== false || !f.cmd || seen.has(f.cmd)) continue;
    for (let j = i + 1; j < records.length; j++) {
      const g = records[j];
      if (g.type !== "bash" || g.ok === false || !g.cmd || used.has(j) || key(g.cmd) !== key(f.cmd)) continue;
      used.add(j); seen.add(f.cmd);
      const files = [...new Set(records.slice(i + 1, j).filter(x => x.type === "edit" && x.path).map(x => x.path!))].slice(0, 10);
      recoveries.push({ failed: f.cmd, err: f.err ?? "", fixed: g.cmd, files });
      break;
    }
  }

  const failedCount = bashes.filter(b => b.ok === false).length;
  const parts = [`Claude Code session (auto-captured): ${prompts.length} prompt${prompts.length === 1 ? "" : "s"}.`];
  if (editedFiles.length) parts.push(`Edited ${editedFiles.length} file${editedFiles.length === 1 ? "" : "s"}: ${editedFiles.slice(0, 8).join(", ")}${editedFiles.length > 8 ? ", ..." : ""}.`);
  if (bashes.length) parts.push(`Ran ${bashes.length} command${bashes.length === 1 ? "" : "s"} (${failedCount} failed).`);
  if (verification) parts.push(`Last verification \`${verification.cmd}\` ${verification.ok ? "passed" : "failed"}${verification.editedAfter ? "; files edited afterwards" : ""}.`);
  if (signals.length) parts.push(`${signals.length} possible user correction${signals.length === 1 ? "" : "s"} noted.`);
  if (projects.length) parts.push(`Projects: ${projects.slice(0, 6).join(", ")}.`);
  return {
    prompts: prompts.length, firstPrompt: prompts[0]?.text ?? "", activity: records.filter(isActivity).length,
    editedFiles, bashCount: bashes.length, failedCount, signals, verification, recoveries, text: parts.join(" "),
  };
}
