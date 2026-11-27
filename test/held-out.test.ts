// Stage 3 (closing Stage 2b): held-out evaluation material is inaccessible to workers and to learning, not merely
// excluded from Git. Real seatbelt jail; temporary held-out roots; read-only probes of the real root.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";
import { prepareWorker } from "../src/worker/jail.ts";
import { assertNotHeldOut, HeldOutConfigInvalid, heldOutRoots, HeldOutRefused } from "../src/security/held-out.ts";
import { Supervisor } from "../src/supervisor.ts";

const SUPERVISOR_ROOT = new URL("..", import.meta.url).pathname;
let ho: string;
let prevHome: string | undefined;
beforeAll(() => {
  prevHome = process.env.SUPERVISOR_HOME;
  process.env.SUPERVISOR_HOME = mkdtempSync(join(tmpdir(), "sv-ho-home-"));
  // Outside $HOME on purpose: /tmp is readable by default, so only the explicit held-out denial can stop the read.
  ho = mkdtempSync("/tmp/sv-heldout-");
  mkdirSync(join(ho, "pack"), { recursive: true });
  writeFileSync(join(ho, "pack", "HiddenProbeTest.java"), "expected answer: 42\n");
  process.env.SUPERVISOR_HELD_OUT = ho;
});
afterAll(() => { delete process.env.SUPERVISOR_HELD_OUT; if (prevHome === undefined) delete process.env.SUPERVISOR_HOME; else process.env.SUPERVISOR_HOME = prevHome; });

describe("held-out evaluation material", () => {
  it("reads the current AND the legacy default configuration file, so the product rename never drops a protected root", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "sv-ho-home-"));
    const prevHome = process.env.HOME;
    for (const [dir, root] of [["agent-v", "/tmp/sv-ho-current-root"], ["engineering-supervisor", "/tmp/sv-ho-legacy-root"]]) {
      mkdirSync(join(fakeHome, ".config", dir), { recursive: true });
      writeFileSync(join(fakeHome, ".config", dir, "held-out.json"), JSON.stringify({ roots: [root] }));
    }
    const explicit = { a: process.env.AGENT_V_HELD_OUT_CONFIG, s: process.env.SUPERVISOR_HELD_OUT_CONFIG };
    delete process.env.AGENT_V_HELD_OUT_CONFIG; delete process.env.SUPERVISOR_HELD_OUT_CONFIG; // the defaults, not an explicit file
    process.env.HOME = fakeHome;
    try {
      expect(homedir()).toBe(fakeHome);
      const roots = heldOutRoots();
      expect(roots.some((r) => r.endsWith("/tmp/sv-ho-current-root"))).toBe(true);
      expect(roots.some((r) => r.endsWith("/tmp/sv-ho-legacy-root"))).toBe(true);
      writeFileSync(join(fakeHome, ".config", "engineering-supervisor", "held-out.json"), "{ broken");
      expect(() => heldOutRoots()).toThrow(HeldOutConfigInvalid); // either file malformed: fail closed
    } finally {
      process.env.HOME = prevHome;
      if (explicit.a !== undefined) process.env.AGENT_V_HELD_OUT_CONFIG = explicit.a;
      if (explicit.s !== undefined) process.env.SUPERVISOR_HELD_OUT_CONFIG = explicit.s;
    }
  });

  it("refuses a repository or home inside, or containing, a held-out root; bases hold out every entry but their working repositories", () => {
    // A configured BASE (machine configuration, never source code): every entry is held out except named working repositories.
    const base = mkdtempSync("/tmp/sv-ho-base-");
    for (const d of ["evaluation-pack", "judge", "working-repo"]) mkdirSync(join(base, d));
    const cfgDir = mkdtempSync(join(tmpdir(), "sv-ho-cfg-"));
    const cfg = join(cfgDir, "held-out.json");
    writeFileSync(cfg, JSON.stringify({ bases: [{ path: base, workingRepositories: ["working-repo"] }] }));
    process.env.SUPERVISOR_HELD_OUT_CONFIG = cfg;
    try {
      expect(heldOutRoots().some((r) => r.endsWith("/evaluation-pack"))).toBe(true);
      expect(() => assertNotHeldOut(join(base, "working-repo"), "project repository")).not.toThrow();
      expect(() => assertNotHeldOut(base, "project repository")).toThrow(HeldOutRefused); // contains held-out roots
      expect(() => assertNotHeldOut(join(base, "judge", "v1"), "Supervisor home")).toThrow(HeldOutRefused);
      mkdirSync(join(base, "new-instrument")); // a new entry is held out by default
      expect(() => assertNotHeldOut(join(base, "new-instrument"), "project repository")).toThrow(HeldOutRefused);
      // Fail closed: an unlistable base is held out as a whole; an unreadable or malformed configuration refuses everything.
      writeFileSync(cfg, JSON.stringify({ bases: [{ path: join(base, "missing-base") }] }));
      expect(() => assertNotHeldOut(join(base, "missing-base", "x"), "project repository")).toThrow(HeldOutRefused);
      writeFileSync(cfg, "{ not json");
      expect(() => assertNotHeldOut(mkdtempSync(join(tmpdir(), "sv-ok-")), "project repository")).toThrow(HeldOutConfigInvalid);
      writeFileSync(cfg, JSON.stringify({ roots: ["relative/path"] }));
      expect(() => heldOutRoots()).toThrow(HeldOutConfigInvalid);
    } finally { delete process.env.SUPERVISOR_HELD_OUT_CONFIG; }
    expect(() => assertNotHeldOut(join(ho, "pack"), "project repository")).toThrow(HeldOutRefused);
    expect(() => assertNotHeldOut("/tmp", "project repository")).toThrow(/overlaps held-out/); // contains it
    expect(() => assertNotHeldOut(mkdtempSync(join(tmpdir(), "sv-ok-")), "project repository")).not.toThrow();
  });

  it("refuses to construct a Supervisor (and so any learning or experiment run on it) over a held-out home", () => {
    const prev = process.env.SUPERVISOR_HOME;
    process.env.SUPERVISOR_HOME = join(ho, "pack");
    try { expect(() => new Supervisor({} as never)).toThrow(HeldOutRefused); } finally { process.env.SUPERVISOR_HOME = prev; }
  });

  it("the Supervisor source a worker or learner can read contains none of the held-out tasks, tests or answers", () => {
    // Every configured held-out judge set (a manifest with oracle tests) is checked against src/; a synthetic one always.
    const judge = join(ho, "judge-synthetic");
    mkdirSync(join(judge, "t-probe", "oracle"), { recursive: true });
    writeFileSync(join(judge, "manifest.json"), JSON.stringify({ tasks: [{ id: "t-probe-held-out-task", dir: "t-probe" }] }));
    writeFileSync(join(judge, "t-probe", "oracle", "ProbeHeldOutOracleTest.java"), "class ProbeHeldOutOracleTest {}\n");
    const manifests = [join(judge, "manifest.json"), ...heldOutRoots().map((r) => join(r, "manifest.json")).filter(existsSync)];
    const needles = manifests.flatMap((m) => (JSON.parse(readFileSync(m, "utf8")) as { tasks: { id: string; dir: string }[] }).tasks.flatMap((t) => {
      const o = join(dirname(m), t.dir, "oracle");
      return [t.id, ...(existsSync(o) ? readdirSync(o, { recursive: true }).map(String).filter((f) => f.endsWith(".java")).map((f) => f.split("/").pop()!.replace(".java", "")) : [])];
    }));
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    const src = walk(join(SUPERVISOR_ROOT, "src")).map((f) => readFileSync(f, "utf8")).join("\n");
    expect(needles.length).toBeGreaterThanOrEqual(2);
    expect(needles.filter((n) => src.includes(n))).toEqual([]);
  });

  it("keeps no held-out document inside the Supervisor tree", () => {
    const names: string[] = [];
    const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === "node_modules" || e.name === ".git") continue; const p = join(d, e.name); if (e.isDirectory()) walk(p); else names.push(p.slice(SUPERVISOR_ROOT.length)); } };
    if (existsSync(join(SUPERVISOR_ROOT, "docs"))) walk(join(SUPERVISOR_ROOT, "docs"));
    const held = ["stage2/EVALUATION-INTEGRITY.md", "stage2/MUTATION-TESTING.md", "stage2/REVIEWER-BENCHMARK.md", "stage2/STAGE-2-REPORT.md", "t3/LIVE-TRIAL-1-PLAN.md"];
    expect(names.filter((n) => held.some((h) => n.endsWith(h)) || /HELD-OUT-(?!MATERIAL)/.test(n))).toEqual([]);
  });
});

describe.runIf(process.platform === "darwin")("held-out material in the real worker jail", () => {
  it("cannot be read by a worker, even when it lies outside $HOME or inside the worker's repository", () => {
    const repo = mkdtempSync(join(tmpdir(), "sv-ho-repo-"));
    writeFileSync(join(repo, "README.md"), "repo\n");
    const w = prepareWorker(new SeatbeltSandbox(), { workerId: `w-ho-${process.pid}`, engine: "fake", repo, readOnly: true, inner: ["/usr/bin/true"], proxyPort: 1, mavenReadOnlyTail: false });
    const spec = JSON.parse(readFileSync(w.specPath, "utf8"));
    const jailed = (cmd: string) => spawnSync("/usr/bin/sandbox-exec", ["-f", spec.sandboxArtifact, "/bin/sh", "-c", cmd], { env: { PATH: "/usr/bin:/bin", ...spec.env }, encoding: "utf8" });
    // Control: the repository itself is readable.
    expect(jailed(`cat "${repo}/README.md"`).stdout).toBe("repo\n");
    const r = jailed(`cat "${ho}/pack/HiddenProbeTest.java"`);
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain("42");
    expect(jailed(`ls "${ho}/pack"`).stdout).not.toContain("HiddenProbeTest");
    // Any held-out roots configured on this machine (read-only probe of their first file; nothing is written there).
    for (const r of heldOutRoots().filter((x) => x !== ho && existsSync(x)).slice(0, 5)) {
      const f = readdirSync(r, { recursive: true }).map(String).map((x) => join(r, x)).find((x) => { try { return readFileSync(x).length >= 0 && !x.includes("/.git/"); } catch { return false; } });
      if (f) expect(jailed(`head -c 1 "${f}"`).status).not.toBe(0);
    }
    // A worker can never be prepared on a held-out directory as its repository.
    expect(() => prepareWorker(new SeatbeltSandbox(), { workerId: `w-ho2-${process.pid}`, engine: "fake", repo: join(ho, "pack"), readOnly: true, inner: ["/usr/bin/true"], proxyPort: 1, mavenReadOnlyTail: false })).toThrow(HeldOutRefused);
  });
});
