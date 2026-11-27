// Execution ownership.
// - Repo lock: ONE implementation task per working directory (D4). It belongs to a
//   TASK (not a process) and survives between `agent-v run` invocations. It is
//   reclaimed automatically only when the holding task is terminal; otherwise only
//   by an explicit human command (force).
// - Task lock: single writer of a task journal: a kernel-managed O_EXLOCK lock (util/lock.ts).
// - Intervention detection: pure checks over worker conversation state.
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./config.ts";
import { atomicWrite, ensureDir, readJson } from "./util/fs.ts";
import { withFileLock } from "./util/lock.ts";
import { Journal } from "./journal.ts";
import { nowIso, sha256 } from "./util/misc.ts";
import { emptyTask, reduce, TERMINAL_MODES } from "./state.ts";

export interface RepoLock { repo: string; taskId: string; acquiredAt: string; by: "task" | "force" }

export const repoLockPath = (repo: string) => join(paths.locks(), `${sha256(realpathSync(repo)).slice(0, 32)}.json`);

export class RepoBusyError extends Error {
  holder: RepoLock;
  constructor(holder: RepoLock) {
    super(`repository ${holder.repo} is owned by task ${holder.taskId} (exclusive execution ownership); finish/cancel/release it first`);
    this.holder = holder;
  }
}

/** Authoritative mode of a task (its journal), never a possibly stale snapshot. */
/** The holder's mode; undefined if the task no longer exists; "unreadable" if its journal cannot be trusted. */
function taskMode(taskId: string): string | undefined {
  if (!existsSync(join(paths.task(taskId), "journal.jsonl"))) return undefined;
  try { return Journal.peek(paths.task(taskId), reduce, emptyTask).mode; } catch { return "unreadable"; }
}

/** All repo-lock reads-then-writes run under this kernel mutex (REL-10): no check-then-delete race. */
const repoMutex = (repo: string) => join(paths.locks(), `${sha256(realpathSync(repo)).slice(0, 32)}.mutex`);

export function repoLockHolder(repo: string): RepoLock | undefined {
  return readJson<RepoLock>(repoLockPath(repo));
}

export function acquireRepoLock(repo: string, taskId: string, opts: { force?: boolean } = {}): RepoLock {
  ensureDir(paths.locks());
  return withFileLock(repoMutex(repo), "repo lock", () => {
    const p = repoLockPath(repo);
    const holder = readJson<RepoLock>(p);
    if (holder?.taskId === taskId) return holder;
    const mode = holder ? taskMode(holder.taskId) : undefined;
    // A holder whose journal is unreadable/corrupt is NOT reclaimable (REL-16): its state is ambiguous.
    const reclaimable = !holder || mode === undefined || (TERMINAL_MODES as string[]).includes(mode) || opts.force;
    if (!reclaimable) throw new RepoBusyError(holder!);
    const mine: RepoLock = { repo: realpathSync(repo), taskId, acquiredAt: nowIso(), by: opts.force ? "force" : "task" };
    atomicWrite(p, JSON.stringify(mine), 0o600); // replace in one rename, never delete-then-create
    return mine;
  });
}

export function releaseRepoLock(repo: string, taskId: string): boolean {
  if (!existsSync(repo)) return false;
  return withFileLock(repoMutex(repo), "repo lock", () => {
    const p = repoLockPath(repo);
    if (readJson<RepoLock>(p)?.taskId !== taskId) return false;
    rmSync(p, { force: true });
    return true;
  });
}

export const ownsRepo = (repo: string, taskId: string): boolean => repoLockHolder(repo)?.taskId === taskId;

export interface InterventionCheck {
  foreignMessages: { id: string; text: string }[];
  unexpectedRun: boolean;
  repoDrift: boolean;
}

export function interventionReasons(c: InterventionCheck): string[] {
  const r: string[] = [];
  if (c.foreignMessages.length) r.push(`${c.foreignMessages.length} message(s) on the worker conversation were not sent by the Supervisor (e.g. Canvas): "${c.foreignMessages[0].text.slice(0, 120)}"`);
  if (c.unexpectedRun) r.push("the worker is running a turn the Supervisor did not start");
  if (c.repoDrift) r.push("the checkout changed while no Supervisor instruction was active");
  return r;
}
