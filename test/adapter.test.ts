// L9: the worker ACP adapter is provisioned once, sealed read-only, verified before use.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkReleaseAge, sealAdapter, verifyAdapter, type AdapterSpec } from "../src/worker/adapter.ts";
import { LAUNCHER, prepareWorker } from "../src/worker/jail.ts";
import { SeatbeltSandbox } from "../src/sandbox/sandbox.ts";

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-adapter-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

const ENTRY = "node_modules/fake-adapter/dist/index.js";

function fixture(): { dir: string; spec: AdapterSpec } {
  const root = mkdtempSync(join(tmpdir(), "sv-adapter-"));
  const lockDir = join(root, "lock");
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "package.json"), '{"dependencies":{"fake-adapter":"1.0.0"}}');
  writeFileSync(join(lockDir, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
  const dir = join(root, "installed");
  mkdirSync(join(dir, "node_modules", "fake-adapter", "dist"), { recursive: true });
  writeFileSync(join(dir, ENTRY), "process.stdout.write('adapter');\n");
  writeFileSync(join(dir, "node_modules", "fake-adapter", "package.json"), '{"name":"fake-adapter","version":"1.0.0"}');
  const spec: AdapterSpec = { name: "fake-adapter", version: "1.0.0", lockDir, entry: ENTRY };
  sealAdapter(dir, spec);
  return { dir, spec };
}

const unseal = (p: string) => chmodSync(p, 0o755);

describe("adapter provisioning: seal and verify (fail closed)", () => {
  it("accepts an intact sealed adapter whose files are all read-only", () => {
    const { dir, spec } = fixture();
    const v = verifyAdapter(dir, spec);
    expect(v).toMatchObject({ ok: true, files: 2, entryPath: join(dir, ENTRY) });
    expect(spawnSync("/bin/sh", ["-c", `echo x >> "${join(dir, ENTRY)}"`]).status).not.toBe(0); // sealed read-only
  });

  it("refuses a missing, modified, extended, truncated, writable or re-locked adapter", () => {
    expect(verifyAdapter(join(tmpdir(), "sv-no-such-adapter"), fixture().spec)).toMatchObject({ ok: false, code: "ADAPTER_MISSING" });

    const mod = fixture();
    chmodSync(join(mod.dir, ENTRY), 0o644);
    writeFileSync(join(mod.dir, ENTRY), "process.stdout.write('tampered');\n");
    chmodSync(join(mod.dir, ENTRY), 0o444);
    expect(verifyAdapter(mod.dir, mod.spec)).toMatchObject({ ok: false, code: "ADAPTER_CORRUPT" });

    const extra = fixture();
    unseal(extra.dir);
    writeFileSync(join(extra.dir, "injected.js"), "x");
    chmodSync(join(extra.dir, "injected.js"), 0o444);
    expect(verifyAdapter(extra.dir, extra.spec)).toMatchObject({ ok: false, code: "ADAPTER_CORRUPT" });

    const gone = fixture();
    unseal(join(gone.dir, "node_modules", "fake-adapter"));
    unlinkSync(join(gone.dir, "node_modules", "fake-adapter", "package.json"));
    expect(verifyAdapter(gone.dir, gone.spec)).toMatchObject({ ok: false, code: "ADAPTER_CORRUPT" });

    const writable = fixture();
    chmodSync(join(writable.dir, ENTRY), 0o644);
    expect(verifyAdapter(writable.dir, writable.spec)).toMatchObject({ ok: false, code: "ADAPTER_WRITABLE" });

    const relocked = fixture();
    writeFileSync(join(relocked.spec.lockDir, "package-lock.json"), '{"lockfileVersion":3,"packages":{"node_modules/x":{}}}');
    expect(verifyAdapter(relocked.dir, relocked.spec)).toMatchObject({ ok: false, code: "ADAPTER_LOCK_MISMATCH" });

    const pinned = fixture();
    expect(verifyAdapter(pinned.dir, { ...pinned.spec, version: "2.0.0" })).toMatchObject({ ok: false, code: "ADAPTER_VERSION_MISMATCH" });
  });

  it("enforces the 7-day release-age policy for every locked package and never guesses an unknown age", async () => {
    const now = Date.parse("2026-11-24T00:00:00Z");
    const times: Record<string, string> = { "old@1.0.0": "2026-10-01T00:00:00Z", "young@1.0.0": "2026-11-20T00:00:00Z" };
    const lookup = async (n: string, v: string) => times[`${n}@${v}`];
    const ok = await checkReleaseAge([{ name: "old", version: "1.0.0", integrity: "sha512-x" }], lookup, now);
    expect(ok.ok).toBe(true);
    const bad = await checkReleaseAge([
      { name: "old", version: "1.0.0", integrity: "sha512-x" },
      { name: "young", version: "1.0.0", integrity: "sha512-y" },
      { name: "unknown", version: "1.0.0", integrity: "sha512-z" },
      { name: "old", version: "1.0.0" },
    ], lookup, now);
    expect(bad.ok).toBe(false);
    expect(bad.checked.filter((c) => !c.ok).map((c) => c.reason).sort()).toEqual(["no integrity hash in lockfile", "publication time could not be established", "younger than 7 days"]);
  });
});

describe.runIf(process.platform === "darwin")("adapter in the worker jail", () => {
  const launch = (adapter: { dir: string; spec: AdapterSpec }, marker: string) => {
    const dir = mkdtempSync(join(tmpdir(), "sv-launch-adapter-"));
    const spec = {
      workerId: "w-adapter", engine: "fake", sandboxArtifact: "", wrapPrefix: ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"],
      inner: ["/bin/sh", "-c", `echo ran > ${marker}`], cwd: dir, env: {}, passEnv: ["PATH"], adapter: { dir: adapter.dir, spec: adapter.spec },
      procLog: join(dir, "procs.jsonl"), statusFile: join(dir, "status.json"), pollMs: 100,
    };
    const specPath = join(dir, "spec.json");
    writeFileSync(specPath, JSON.stringify(spec));
    chmodSync(specPath, 0o600);
    return spawnSync(process.execPath, [LAUNCHER, specPath], { encoding: "utf8", input: "", timeout: 30_000 });
  };

  it("launcher refuses to start the worker from a corrupted adapter (exit 72) and starts it from an intact one", () => {
    const bad = fixture();
    unseal(bad.dir);
    writeFileSync(join(bad.dir, "injected.js"), "x");
    const marker = join(mkdtempSync(join(tmpdir(), "sv-marker-")), "ran");
    const r = launch(bad, marker);
    expect(r.status).toBe(72);
    expect(r.stderr).toContain("ADAPTER_CORRUPT");
    expect(existsSync(marker)).toBe(false);

    const good = launch(fixture(), marker);
    expect(good.status).not.toBe(72);
    expect(good.stderr).not.toContain("ADAPTER_");
  });

  it("workers launch the shared adapter directly: readable in the jail, never writable (even if file modes allowed it)", () => {
    const a = fixture();
    const repo = mkdtempSync(join(tmpdir(), "sv-repo-"));
    const prep = (id: string) => prepareWorker(new SeatbeltSandbox(), {
      workerId: id, engine: "fake", repo, readOnly: false, inner: [process.execPath, join(a.dir, ENTRY)], proxyPort: 1, mavenReadOnlyTail: false,
      adapter: { dir: a.dir, spec: a.spec },
    });
    const w1 = prep(`w-ad1-${process.pid}`);
    const w2 = prep(`w-ad2-${process.pid}`);
    for (const w of [w1, w2]) {
      expect(w.spec.inner.join(" ")).not.toMatch(/\bnpx\b/);
      expect(w.spec.inner[1]).toBe(join(a.dir, ENTRY));
    }
    const target = join(a.dir, ENTRY);
    chmodSync(target, 0o644); // only the sandbox stands between the worker and the adapter now
    const jailed = (cmd: string) => spawnSync("/usr/bin/sandbox-exec", ["-f", w1.spec.sandboxArtifact, "/bin/sh", "-c", cmd], { env: { PATH: "/usr/bin:/bin", ...w1.spec.env }, encoding: "utf8" });
    try {
      expect(jailed(`cat "${target}"`).stdout).toContain("adapter");
      expect(jailed(`echo tampered >> "${target}"`).status).not.toBe(0);
      expect(readFileSync(target, "utf8")).not.toContain("tampered");
      appendFileSync(target, ""); // the same write outside the jail is allowed: the jail is the boundary
    } finally {
      chmodSync(target, 0o444);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
