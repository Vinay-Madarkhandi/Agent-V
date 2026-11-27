// Structural workspace isolation (Option A): provisioning, candidate artifact, exact snapshots,
// cleanup boundaries, jail access. Deterministic: disposable repos, no Agent Server, no model.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { buildCandidate, materializeCandidate, provisionWorkspace, removeWorkspace, workspacesRoot, type WorkspaceRecord } from "../src/workspace/workspace.ts";
import { prepareWorker } from "../src/worker/jail.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";

const DARWIN = process.platform === "darwin";
let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-ws-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

function origin(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-ws-origin-"));
  const files: Record<string, string> = { "README.md": "hello\n", "old.txt": "obsolete\n", "keep.txt": "keep\n", "pom.xml": "<project/>\n", ".gitignore": "target/\n.env\n" };
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  // Ignored local state that must never be copied into a workspace.
  writeFileSync(join(dir, ".env"), "SECRET=local-only\n");
  mkdirSync(join(dir, "target"));
  writeFileSync(join(dir, "target/stale.class"), "old build\n");
  return dir;
}
const head = (repo: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const status = (repo: string) => execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: repo, encoding: "utf8" });
let n = 0;
const provision = async (o: string): Promise<WorkspaceRecord> => provisionWorkspace(`t-ws-${process.pid}-${++n}`, o);

describe("provisioning (W-2): an independent copy of committed content only", () => {
  it("shares no writable git metadata, hardlinks, remote or local files with the origin", async () => {
    const o = origin();
    const before = status(o);
    const ws = await provision(o);
    expect(ws.path.startsWith(workspacesRoot())).toBe(true);
    expect(ws.path.startsWith(o)).toBe(false);
    expect(head(ws.path)).toBe(head(o));
    expect(ws.baseHead).toBe(head(o));
    expect(execFileSync("git", ["remote"], { cwd: ws.path, encoding: "utf8" }).trim()).toBe("");
    for (const f of [".env", "target"]) expect(existsSync(join(ws.path, f))).toBe(false);          // ignored/local state not copied
    expect(readFileSync(join(ws.path, "README.md"), "utf8")).toBe("hello\n");
    const objects = execFileSync("find", [join(ws.path, ".git", "objects"), "-type", "f"], { encoding: "utf8" }).split("\n").filter(Boolean);
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.filter((f) => lstatSync(f).nlink > 1)).toEqual([]);                             // no hardlinks to the origin
    const hooksDir = join(ws.path, ".git", "hooks");
    const hooks = (existsSync(hooksDir) ? readdirSync(hooksDir) : []).filter((h) => (lstatSync(join(ws.path, ".git", "hooks", h)).mode & 0o111) !== 0);
    expect(hooks).toEqual([]);
    expect(status(o)).toBe(before);                                                              // origin untouched
  });

  it("refuses an origin that is not clean (D4 at task creation)", async () => {
    const o = origin();
    writeFileSync(join(o, "README.md"), "uncommitted\n");
    await expect(provision(o)).rejects.toThrow(/not clean/i);
  });
});

describe("candidate artifact (W-6): the complete intended change, nothing else", () => {
  it("captures additions, modifications and deletions; excludes ignored build output; identity is content-addressed", async () => {
    const ws = await provision(origin());
    writeFileSync(join(ws.path, "added.txt"), "new\n");
    writeFileSync(join(ws.path, "README.md"), "hello changed\n");
    rmSync(join(ws.path, "old.txt"));
    const c1 = await buildCandidate(ws);
    expect(c1.files.map((f) => `${f.status} ${f.path}`).sort()).toEqual(["A added.txt", "D old.txt", "M README.md"]);
    expect(c1.violations).toEqual([]);
    mkdirSync(join(ws.path, "target"));
    writeFileSync(join(ws.path, "target/App.class"), "build output\n");
    const c2 = await buildCandidate(ws);
    expect(c2.artifactSha).toBe(c1.artifactSha);                                                 // build output never part of the artifact
    expect(c2.candidateId).toBe(c1.candidateId);
    expect(c2.excluded.join(" ")).toMatch(/target\//);
    expect(c2.patch.toString("utf8")).not.toMatch(/target\//);
    writeFileSync(join(ws.path, "added.txt"), "new v2\n");
    expect((await buildCandidate(ws)).candidateId).not.toBe(c1.candidateId);                     // any real change → new candidate
  });

  it("flags sensitive changes and blocks protected or unsupported content with exact paths (no silent removal)", async () => {
    const ws = await provision(origin());
    writeFileSync(join(ws.path, "pom.xml"), "<project><build/></project>\n");
    const sens = await buildCandidate(ws);
    expect(sens.sensitive.join(" ")).toMatch(/pom\.xml/);
    expect(sens.violations).toEqual([]);
    // Planted outside the jail (simulating a gap): every one must block the candidate.
    mkdirSync(join(ws.path, "sub"));
    writeFileSync(join(ws.path, "sub/.envrc"), "echo planted\n");
    symlinkSync("../keep.txt", join(ws.path, "sub/link"));
    execFileSync("git", ["init", "-q", join(ws.path, "vendor/dep")]);
    writeFileSync(join(ws.path, "vendor/dep/x.txt"), "x");
    if (DARWIN) execFileSync("/usr/bin/mkfifo", [join(ws.path, "pipe")]);
    const bad = await buildCandidate(ws);
    const v = bad.violations.join("\n");
    expect(v).toMatch(/sub\/\.envrc/);
    expect(v).toMatch(/sub\/link/);
    expect(v).toMatch(/vendor\/dep/);
    if (DARWIN) expect(v).toMatch(/pipe/);
  });
});

describe("exact candidate snapshot (W-7)", () => {
  it("is the baseline plus exactly the artifact, re-derived and hash-checked, without workspace extras", async () => {
    const ws = await provision(origin());
    writeFileSync(join(ws.path, "added.txt"), "new\n");
    rmSync(join(ws.path, "old.txt"));
    mkdirSync(join(ws.path, "target"));
    writeFileSync(join(ws.path, "target/App.class"), "build output\n");
    const c = await buildCandidate(ws);
    const snap = await materializeCandidate(ws, c);
    expect(readFileSync(join(snap, "added.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(snap, "old.txt"))).toBe(false);
    expect(existsSync(join(snap, "target"))).toBe(false);
    expect(head(snap)).toBe(ws.baseHead);
    expect(snap.startsWith(ws.root)).toBe(true);
  });
});

describe("cleanup boundaries (W-10)", () => {
  it("never deletes the origin or anything outside this task's workspace", async () => {
    const o = origin();
    const ws = await provision(o);
    expect(() => removeWorkspace({ ...ws, root: o, path: join(o, "repo") })).toThrow();
    expect(() => removeWorkspace({ ...ws, root: tmpdir() })).toThrow();
    expect(() => removeWorkspace({ ...ws, taskId: "someone-else" })).toThrow();
    expect(existsSync(join(o, "README.md"))).toBe(true);
    removeWorkspace(ws);
    expect(existsSync(ws.root)).toBe(false);
    expect(existsSync(join(o, "README.md"))).toBe(true);
  });
});

describe.runIf(DARWIN)("jail access (W-1, W-3)", () => {
  it("a worker in one task's workspace cannot read the origin or another task's workspace", async () => {
    const o = origin();
    const a = await provision(o);
    const b = await provision(o);
    writeFileSync(join(b.path, "b-private.txt"), "task b\n");
    const w = prepareWorker(new SeatbeltSandbox(), {
      workerId: `w-ws-${n}`, engine: "fake", repo: a.path, readOnly: false, inner: ["/usr/bin/true"], proxyPort: 1, mavenReadOnlyTail: false,
      workspaceRoot: a.root, extraReadDenied: [o],
    });
    const run = (cmd: string) => {
      const r = spawnSync("/usr/bin/sandbox-exec", ["-f", w.spec.sandboxArtifact, "/bin/sh", "-c", cmd], { cwd: a.path, env: { PATH: "/usr/bin:/bin", ...w.spec.env }, encoding: "utf8" });
      if (/^sandbox-exec:/m.test(r.stderr)) throw new Error(`profile failed to load: ${r.stderr}`);
      return r.status === 0;
    };
    expect(run(`cat "${join(b.path, "b-private.txt")}"`)).toBe(false);
    expect(run(`cat "${join(o, "README.md")}"`)).toBe(false);
    expect(run(`echo x >> "${join(o, "README.md")}"`)).toBe(false);
    expect(run(`echo mine > added.txt && cat added.txt`)).toBe(true);
    chmodSync(join(b.path, "b-private.txt"), 0o644);
  });
});
