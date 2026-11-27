// Project orchestration O3 (Stage 4a): integration of an ACCEPTED node artifact into the project's dedicated
// integration branch, in a DISPOSABLE repository only. This is the Supervisor's only Git write, and it is narrow:
//
//   preconditions  the repository carries the disposable marker for THIS project; it has no remote; HEAD is the
//                  dedicated integration branch (never main, master or any working branch); the branch head is the
//                  head the project recorded and the head the node's workspace was created from (baseline
//                  consistency); the node's task is Done with an INSPECTED delivery of artifact A.
//   exactness      tree(working tree) == tree(HEAD + A): built in TEMPORARY indexes (the repository's own index is
//                  untouched until the commit exists); every changed path lies inside the node's boundary.
//   acceptance     the project-wide acceptance suite runs on exactly that tree (git archive) in the worker jail.
//   commit         commit-tree + update-ref with compare-and-swap on the branch (old head must still be there);
//                  hooks never run; a fixed integration identity; then the index is synced (working tree untouched).
//   recovery       write-ahead `started {parent, tree}`; after an interruption the branch is INSPECTED: parent→commit
//                  with that tree = committed; still at parent with the working tree exact = safe to redo; anything
//                  else = uncertain (stop for the engineer; nothing is touched).
// Workers never get Git authority: they work in task workspaces and never see this repository's refs.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../util/misc.ts";

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
export const INTEGRATION_IDENTITY = { name: "Supervisor integration", email: "supervisor-integration@example.invalid" };
export const MARKER = "supervisor-disposable.json";

export async function git(cwd: string, args: string[], env: Record<string, string | undefined> = {}, input?: string): Promise<string> {
  const r = await exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env: { ...GIT_ENV, ...env }, timeoutMs: 300_000, maxBytes: 256 * 1024 * 1024, ...(input !== undefined ? { input } : {}) });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim().slice(0, 400)}`);
  return r.stdout;
}
const tryGit = (cwd: string, args: string[]) => git(cwd, args).then((x) => x.trim(), () => undefined);

export class IntegrationRefused extends Error {}

export interface RepoCheck { head: string; branch: string }

/** The repository is a disposable Supervisor project repository on its dedicated integration branch. */
export async function checkIntegrationRepo(repo: string, o: { projectId: string; branch: string }): Promise<RepoCheck> {
  const gitDir = (await git(repo, ["rev-parse", "--absolute-git-dir"])).trim();
  const marker = join(gitDir, MARKER);
  if (!existsSync(marker)) throw new IntegrationRefused(`${repo} is not a disposable Supervisor project repository (no ${MARKER}); integration is opt-in for disposable repositories only`);
  const m = JSON.parse(readFileSync(marker, "utf8")) as { projectId?: string; branch?: string };
  if (m.projectId !== o.projectId || m.branch !== o.branch) throw new IntegrationRefused(`${repo} is marked for project ${m.projectId} / ${m.branch}, not ${o.projectId} / ${o.branch}`);
  const remotes = (await git(repo, ["remote"])).trim();
  if (remotes) throw new IntegrationRefused(`${repo} has a remote (${remotes.split("\n").join(", ")}); integration never runs in a repository that can be pushed`);
  const branch = await tryGit(repo, ["symbolic-ref", "--short", "HEAD"]);
  if (branch !== o.branch) throw new IntegrationRefused(`HEAD is ${branch ?? "detached"}, not the dedicated integration branch ${o.branch}; the Supervisor never commits to main or a working branch`);
  if (["main", "master"].includes(branch)) throw new IntegrationRefused("refusing to integrate into main/master");
  return { head: (await git(repo, ["rev-parse", "HEAD"])).trim(), branch };
}

/** Paths touched by a git patch (both sides of renames). */
export function patchPaths(patch: string): string[] {
  const out = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) { out.add(m[1]); out.add(m[2]); }
  return [...out].sort();
}

/** Working-tree changes relative to HEAD (tracked and untracked, ignored files excluded). */
export async function workingChanges(repo: string): Promise<string[]> {
  const z = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const parts = z.split("\0").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const st = parts[i].slice(0, 2);
    out.push(parts[i].slice(3));
    if (st[0] === "R" || st[0] === "C") out.push(parts[++i]);
  }
  return [...new Set(out)].sort();
}

/** tree(HEAD + patch) and tree(working tree), each built in a throwaway index (the repository index is untouched). */
export async function candidateTrees(repo: string, tmp: string, patchFile: string, files: string[]): Promise<{ expected: string; actual: string }> {
  mkdirSync(tmp, { recursive: true });
  const ia = join(tmp, "expected.index"), ib = join(tmp, "actual.index");
  for (const f of [ia, ib]) rmSync(f, { force: true });
  await git(repo, ["read-tree", "HEAD"], { GIT_INDEX_FILE: ia });
  await git(repo, ["apply", "--cached", "--binary", "--whitespace=nowarn", patchFile], { GIT_INDEX_FILE: ia });
  const expected = (await git(repo, ["write-tree"], { GIT_INDEX_FILE: ia })).trim();
  await git(repo, ["read-tree", "HEAD"], { GIT_INDEX_FILE: ib });
  if (files.length) await git(repo, ["add", "-A", "--", ...files], { GIT_INDEX_FILE: ib });
  const actual = (await git(repo, ["write-tree"], { GIT_INDEX_FILE: ib })).trim();
  return { expected, actual };
}

/** Materialize exactly `tree` (no untracked content, no .git) into `dest`. */
export async function exportTree(repo: string, tree: string, dest: string): Promise<void> {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const tar = join(dest, "..", `${tree.slice(0, 12)}.tar`);
  await git(repo, ["archive", "--format=tar", "-o", tar, tree]);
  const r = await exec(["tar", "-xf", tar, "-C", dest], { cwd: dest, timeoutMs: 120_000 });
  rmSync(tar, { force: true });
  if (r.code !== 0) throw new Error(`tar failed: ${r.stderr.slice(0, 200)}`);
}

export async function commitTree(repo: string, tree: string, parent: string, message: string): Promise<string> {
  const env = { GIT_AUTHOR_NAME: INTEGRATION_IDENTITY.name, GIT_AUTHOR_EMAIL: INTEGRATION_IDENTITY.email, GIT_COMMITTER_NAME: INTEGRATION_IDENTITY.name, GIT_COMMITTER_EMAIL: INTEGRATION_IDENTITY.email };
  return (await git(repo, ["commit-tree", tree, "-p", parent, "-F", "-"], env, message)).trim();
}

/** Compare-and-swap: the branch moves to `commit` only if it is still at `parent`. */
export async function advanceBranch(repo: string, branch: string, commit: string, parent: string): Promise<void> {
  await git(repo, ["update-ref", "-m", "supervisor integration", `refs/heads/${branch}`, commit, parent]);
  await git(repo, ["reset", "-q"]); // index := new HEAD; the working tree already equals it
}

export async function branchHead(repo: string, branch: string): Promise<string> { return (await git(repo, ["rev-parse", `refs/heads/${branch}`])).trim(); }
export async function commitInfo(repo: string, commit: string): Promise<{ parents: string[]; tree: string }> {
  const [tree, ...parents] = (await git(repo, ["show", "-s", "--format=%T %P", commit])).trim().split(/\s+/);
  return { tree, parents };
}

/** Revert the working tree from HEAD+patch back to HEAD (only after the exactness check proved that is all it holds). */
export async function revertArtifact(repo: string, patchFile: string): Promise<boolean> {
  await git(repo, ["apply", "-R", "--binary", "--whitespace=nowarn", patchFile]);
  return (await workingChanges(repo)).length === 0;
}

/**
 * Greenfield: a NEW disposable repository whose only branch is the dedicated integration branch, holding the skeleton.
 * There is no main: the Supervisor never commits to main; the engineer creates or merges into main if and when wanted.
 */
export async function initGreenfield(dir: string, o: { projectId: string; branch: string; skeleton: Record<string, string> }): Promise<{ head: string }> {
  if (existsSync(dir) && (await import("node:fs")).readdirSync(dir).length) throw new IntegrationRefused(`${dir} exists and is not empty; greenfield initialization only creates a new repository`);
  mkdirSync(dir, { recursive: true });
  for (const [p, c] of Object.entries(o.skeleton)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  await git(dir, ["init", "-q", "-b", o.branch]);
  const gitDir = (await git(dir, ["rev-parse", "--absolute-git-dir"])).trim();
  writeFileSync(join(gitDir, MARKER), JSON.stringify({ projectId: o.projectId, branch: o.branch, createdBy: "supervisor greenfield", disposable: true }, null, 1));
  await git(dir, ["add", "-A"]);
  const env = { GIT_AUTHOR_NAME: INTEGRATION_IDENTITY.name, GIT_AUTHOR_EMAIL: INTEGRATION_IDENTITY.email, GIT_COMMITTER_NAME: INTEGRATION_IDENTITY.name, GIT_COMMITTER_EMAIL: INTEGRATION_IDENTITY.email };
  await git(dir, ["commit", "-q", "--no-verify", "-m", `Greenfield skeleton for ${o.projectId}`], env);
  return { head: (await git(dir, ["rev-parse", "HEAD"])).trim() };
}
