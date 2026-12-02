// P5B-N1 (Phase 5B live trial): Claude Code permission rules must never deny the worker its own workspace or
// private directories, and must keep denying everything sensitive. The OS sandbox (Seatbelt) is the boundary;
// these rules are defence in depth, and a conflict between them and required access must stop worker startup.
import { describe, expect, it, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { permissionConflicts, ruleMatches } from "../src/worker/claude-permissions.ts";
import { prepareWorker, workerDirs } from "../src/worker/jail.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";

const H = homedir();
const created: string[] = [];
// ~/.openhands may not exist (fresh CI runner); create it for the test and remove it afterwards only if we made it.
const openhandsDir = join(H, ".openhands");
const createdOpenhands = !existsSync(openhandsDir);
afterAll(() => { for (const d of created) rmSync(d, { recursive: true, force: true }); delete process.env.SUPERVISOR_HOME; if (createdOpenhands) rmSync(openhandsDir, { recursive: true, force: true }); });

function repoIn(dir: string): string {
  mkdirSync(join(dir, "src/main/java"), { recursive: true });
  writeFileSync(join(dir, "pom.xml"), "<project/>");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}
/** Prepare a worker exactly as the Supervisor does, under SUPERVISOR_HOME=home, for a task workspace in that home. */
function prepare(home: string, extraReadDenied: string[] = [], origin?: string) {
  process.env.SUPERVISOR_HOME = home;
  const wsRoot = join(home, "workspaces", "t-own");
  const repo = repoIn(join(wsRoot, "repo"));
  mkdirSync(join(home, "workspaces", "t-other", "repo"), { recursive: true }); // another task's workspace
  mkdirSync(join(home, "workers", "w-other"), { recursive: true });          // another worker's private dir
  const id = `w-${Math.random().toString(36).slice(2, 10)}`;
  prepareWorker(new SeatbeltSandbox(), { workerId: id, engine: "claude", repo, readOnly: false, inner: ["/usr/bin/true"], proxyPort: 47999, mavenReadOnlyTail: false, workspaceRoot: wsRoot, extraReadDenied: [...extraReadDenied, ...(origin ? [origin] : [])] });
  const settings = JSON.parse(readFileSync(join(workerDirs(id).claude, "settings.json"), "utf8")) as { permissions: { deny: string[] } };
  return { repo, wsRoot, id, deny: settings.permissions.deny, dirs: workerDirs(id) };
}
const denied = (deny: string[], p: string) => deny.some((r) => ruleMatches(r, p, H));

describe.runIf(process.platform === "darwin")("P5B-N1: Claude Code permission rules vs the worker's required access", () => {
  it("the M1 rule reproduces the defect: Read(~/.openhands/**) denies a workspace in the default Supervisor home", () => {
    const ws = join(H, ".openhands", "supervisor", "workspaces", "t-1", "repo");
    expect(permissionConflicts([`Read(//${H.slice(1)}/.openhands/**)`], [join(ws, "pom.xml")], H)).toHaveLength(1);
    expect(ruleMatches(`Read(//${H.slice(1)}/.openhands/**)`, join(ws, "src", "A.java"), H)).toBe(true);
  });

  it("default location (a home inside ~/.openhands): the worker can read its workspace and private dirs; everything sensitive stays denied", () => {
    mkdirSync(openhandsDir, { recursive: true });
    const home = mkdtempSync(join(H, ".openhands", "sv-perm-test-")); created.push(home);
    const origin = mkdtempSync(join(tmpdir(), "sv-perm-origin-")); created.push(origin);
    const w = prepare(home, [], origin);
    for (const p of [w.repo, join(w.repo, "pom.xml"), join(w.repo, "src/main/java/A.java"), w.dirs.tmp, join(w.dirs.tmp, "out.txt"), w.dirs.home]) expect(denied(w.deny, p), p).toBe(false);
    for (const p of [join(home, "secrets", "claude-oauth-token"), join(home, "tasks", "t-x", "journal.jsonl"), join(home, "memory", "user", "m.md"), join(home, "config.json"), join(home, "locks", "x.json"), join(home, "run", "workers", "w-x", "spec.json"),
      join(home, "workspaces", "t-other", "repo", "pom.xml"), join(home, "workers", "w-other", "tmp", "x"), join(H, ".openhands", "supervisor", "config.json"), join(H, ".openhands", "supervisor", "memory", "x.md"),
      join(H, ".ssh", "id_ed25519"), join(H, ".aws", "credentials"), join(H, ".config", "gh", "hosts.yml"), join(origin, "pom.xml")]) {
      expect(denied(w.deny, p), p).toBe(true);
    }
  });

  it("custom location (SUPERVISOR_HOME outside the user home, behind a symlinked tmp): same guarantees", () => {
    const home = mkdtempSync(join(tmpdir(), "sv-perm-custom-")); created.push(home);
    const w = prepare(home);
    for (const p of [w.repo, join(w.repo, "pom.xml"), w.dirs.tmp]) expect(denied(w.deny, p), p).toBe(false);
    for (const p of [join(home, "secrets", "t"), join(home, "tasks", "t", "journal.jsonl"), join(home, "memory", "m.md"), join(home, "config.json"), join(home, "workspaces", "t-other", "repo", "x"), join(H, ".openhands", "supervisor", "tasks", "x")]) {
      expect(denied(w.deny, p), p).toBe(true);
    }
  });

  it("a permission configuration that would deny the workspace stops worker startup (fail closed)", () => {
    const home = mkdtempSync(join(tmpdir(), "sv-perm-conflict-")); created.push(home);
    process.env.SUPERVISOR_HOME = home;
    const wsRoot = join(home, "workspaces", "t-own");
    expect(() => prepare(home, [wsRoot])).toThrow(/WORKER_PERMISSION_CONFLICT/);
  });

  it("rule semantics: absolute (//) and home (~/) forms, ** across segments, * within one, case-insensitive (APFS), exact files", () => {
    expect(ruleMatches("Read(//a/b/**)", "/a/b/c/d.txt", H)).toBe(true);
    expect(ruleMatches("Read(//a/b/**)", "/a/b", H)).toBe(true);        // conservatively: the directory itself
    expect(ruleMatches("Read(//a/b/**)", "/a/bc/d", H)).toBe(false);
    expect(ruleMatches("Read(//a/*/c)", "/a/x/c", H)).toBe(true);
    expect(ruleMatches("Read(//a/*/c)", "/a/x/y/c", H)).toBe(false);
    expect(ruleMatches("Read(~/.ssh/**)", join(H, ".ssh", "k"), H)).toBe(true);
    expect(ruleMatches("Read(//A/B/**)", "/a/b/x", H)).toBe(true);
    expect(ruleMatches("Read(//a/config.json)", "/a/config.json", H)).toBe(true);
    expect(ruleMatches("WebFetch", "/a", H)).toBe(false);
  });
});
