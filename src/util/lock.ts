// Kernel-managed exclusive locks (REL-10). A lock is an open file descriptor carrying BSD O_EXLOCK
// (flock semantics): the kernel grants it atomically to exactly one open file description and
// releases it when the holder closes it or the process dies (even on SIGKILL). There is no stale-lock
// reclamation, no pid guessing and the lock file is never deleted, so there is no delete-then-create
// race and a still-running holder can never be revoked. The file content (pid, token, purpose) is
// informational only. Linux uses util-linux flock on the inherited open file description.
import { closeSync, constants, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

const O_EXLOCK = 0x20; // <fcntl.h> on Darwin/BSD; not exported by Node

export class LockHeldError extends Error {
  readonly path: string;
  readonly holder?: { pid?: number; purpose?: string; token?: string; at?: string };
  constructor(path: string) {
    let holder: LockHeldError["holder"];
    try { holder = JSON.parse(readFileSync(path, "utf8")); } catch { holder = undefined; }
    super(`lock ${path} is held${holder?.pid ? ` (pid ${holder.pid}, ${holder.purpose ?? "?"})` : ""}`);
    this.path = path;
    this.holder = holder;
  }
}

export interface FileLock { readonly path: string; readonly token: string; release(): void }

export function acquireFileLock(path: string, info: { purpose: string }): FileLock {
  const linux = process.platform === "linux";
  if (!linux && process.platform !== "darwin" && process.platform !== "freebsd") throw new Error("unsupported platform for kernel file locks");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | (linux ? 0 : O_EXLOCK), 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EAGAIN" || code === "EWOULDBLOCK") throw new LockHeldError(path);
    throw e;
  }
  const token = randomUUID();
  try {
    if (linux) {
      // fd 3 in the child shares our open file description, so we retain the lock on exit.
      const result = spawnSync("flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
      if (result.error) throw result.error;
      if (result.status === 75) throw new LockHeldError(path);
      if (result.status !== 0) throw new Error("flock failed: " + result.stderr.toString());
    }
    ftruncateSync(fd, 0);
    writeSync(fd, JSON.stringify({ ...info, pid: process.pid, token, at: new Date().toISOString() }), 0);
    fsyncSync(fd);
  } catch (error) { closeSync(fd); throw error; }
  let released = false;
  return { path, token, release() { if (!released) { released = true; closeSync(fd); } } };
}

/** Run `fn` under the lock, waiting up to `waitMs` for a short critical section held elsewhere. */
export function withFileLock<T>(path: string, purpose: string, fn: () => T, waitMs = 10_000): T {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let lock: FileLock;
    try { lock = acquireFileLock(path, { purpose }); } catch (e) {
      if (!(e instanceof LockHeldError) || Date.now() > deadline) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      continue;
    }
    try { return fn(); } finally { lock.release(); }
  }
}
