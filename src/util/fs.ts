// Durable filesystem primitives. Every authoritative write goes through these.
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  writeSync, writeFileSync, constants, statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export function ensureDir(path: string, mode = 0o700): string {
  mkdirSync(path, { recursive: true, mode });
  return path;
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {
    // Directory fsync is best effort on some filesystems.
  }
}

/** Write a file atomically: temp file + fsync + rename + directory fsync. */
export function atomicWrite(path: string, data: string, mode = 0o600): void {
  ensureDir(dirname(path));
  const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_CREAT | constants.O_WRONLY | constants.O_EXCL, mode);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

/** Append one line and fsync before returning (write-ahead semantics). */
export function appendDurable(path: string, line: string, mode = 0o600): void {
  ensureDir(dirname(path));
  const fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND, mode);
  try {
    writeSync(fd, line.endsWith("\n") ? line : line + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  atomicWrite(path, JSON.stringify(value, null, 2) + "\n");
}

// Locks live in ./lock.ts (kernel-managed O_EXLOCK). The previous pid-based lock with stale-holder
// reclamation was removed in Phase 2 (REL-10): a pid alone does not prove ownership.

