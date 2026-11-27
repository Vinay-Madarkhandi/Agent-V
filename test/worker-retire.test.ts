// P5B-N3: a retired worker (cancelled, failed or finalized task; fenced session) can never execute again:
// the launcher refuses to start or respawn it, and its live relay is terminated only after its identity is verified.
import { describe, expect, it, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { LAUNCHER, retireWorker, workerDirs } from "../src/worker/jail.ts";

const home = mkdtempSync(join(tmpdir(), "sv-retire-"));
process.env.SUPERVISOR_HOME = home;
const spawned: number[] = [];
// A failing assertion must never leave a stand-in process behind.
afterAll(() => { for (const pid of spawned) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } } delete process.env.SUPERVISOR_HOME; });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitExit = async (pid: number, ms = 5000) => { for (let t = 0; t < ms && alive(pid); t += 100) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };

describe.runIf(process.platform === "darwin")("P5B-N3: retired workers never execute again", () => {
  it("the launcher refuses to start a retired worker (covers Agent Server run/reload re-creating the relay)", () => {
    const run = join(home, "run", "workers", "w-dead");
    mkdirSync(run, { recursive: true });
    const spec = join(run, "spec.json");
    writeFileSync(spec, JSON.stringify({ workerId: "w-dead", wrapPrefix: ["/usr/bin/true"], passEnv: [], env: {}, inner: ["/usr/bin/true"], statusFile: join(run, "launcher.json"), procsFile: join(run, "procs.jsonl") }));
    chmodSync(spec, 0o600);
    writeFileSync(join(run, "retired.json"), JSON.stringify({ reason: "task cancelled", taskId: "t-x", at: new Date().toISOString() }));
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", LAUNCHER, spec], { encoding: "utf8", timeout: 20_000 });
    expect(r.status).toBe(76);
    expect(r.stderr).toContain("WORKER_RETIRED");
  });

  it("retirement writes the marker and terminates the worker's live relay after verifying its identity", async () => {
    const d = workerDirs("w-live");
    mkdirSync(d.runDir, { recursive: true });
    const spec = join(d.runDir, "spec.json");
    writeFileSync(spec, "{}");
    // A stand-in relay whose command line is exactly what the Agent Server runs: <node> <launcher.ts> <spec.json>.
    const relay = spawn(process.execPath, ["-e", "setInterval(()=>{},1e9)", LAUNCHER, spec], { stdio: "ignore", detached: true });
    spawned.push(relay.pid!);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(d.runDir, "launcher.json"), JSON.stringify({ launcherPid: relay.pid, childPid: 0, startedAt: new Date().toISOString() }));
    const res = retireWorker("w-live", { taskId: "t-1", reason: "task cancelled" });
    expect(res.relay).toBe("terminated");
    expect(await waitExit(relay.pid!)).toBe(true);
    expect(existsSync(join(d.runDir, "retired.json"))).toBe(true);
  });

  it("a recorded pid that now belongs to another process is never killed (identity mismatch)", async () => {
    const d = workerDirs("w-reused");
    mkdirSync(d.runDir, { recursive: true });
    const other = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
    spawned.push(other.pid!);
    writeFileSync(join(d.runDir, "launcher.json"), JSON.stringify({ launcherPid: other.pid, childPid: 0, startedAt: new Date().toISOString() }));
    const res = retireWorker("w-reused", { taskId: "t-2", reason: "finalized" });
    expect(res.relay).toBe("identity-mismatch");
    expect(alive(other.pid!)).toBe(true);
    expect(existsSync(join(d.runDir, "retired.json"))).toBe(true); // retirement still holds: the launcher refuses to (re)spawn
  });
});
