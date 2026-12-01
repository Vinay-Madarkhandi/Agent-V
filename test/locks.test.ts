// REL-10: task ownership uses kernel-managed exclusive locks (BSD O_EXLOCK): released by the kernel
// when the holder closes it or dies, never reclaimed by guessing from a pid, never deleted.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { acquireFileLock, LockHeldError } from "../src/util/lock.ts";
import { sleep } from "../src/util/misc.ts";
import { NODE24 } from "./support/node24.ts";

const LOCK_MODULE = new URL("../src/util/lock.ts", import.meta.url).pathname;
const holderScript = (p: string) => `import { acquireFileLock } from ${JSON.stringify(LOCK_MODULE)}; acquireFileLock(${JSON.stringify(p)}, { purpose: "child" }); process.stdout.write("held\\n"); setInterval(() => {}, 1e9);`;

describe.runIf(["linux", "darwin", "freebsd"].includes(process.platform))("REL-10 task ownership", () => {
  it("only one holder at a time, also within one process; release makes it available again", () => {
    const p = join(mkdtempSync(join(tmpdir(), "sv-lock-")), "task.lock");
    const a = acquireFileLock(p, { purpose: "a" });
    expect(() => acquireFileLock(p, { purpose: "b" })).toThrow(LockHeldError);
    a.release();
    const b = acquireFileLock(p, { purpose: "b" });
    b.release();
  });

  it("a live owner can never be revoked, whatever the lock file claims; a crashed owner's lock is free at once", async () => {
    const p = join(mkdtempSync(join(tmpdir(), "sv-lock-")), "task.lock");
    const child = spawn(NODE24, ["--input-type=module", "-e", holderScript(p)], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((r) => child.stdout.once("data", () => r()));
    writeFileSync(p, JSON.stringify({ pid: 999_999, host: "elsewhere", purpose: "forged stale holder" })); // looks dead
    expect(() => acquireFileLock(p, { purpose: "parent" })).toThrow(LockHeldError);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    acquireFileLock(p, { purpose: "parent" }).release();
  });

  it("simultaneous acquisition by many processes: exactly one wins", async () => {
    const p = join(mkdtempSync(join(tmpdir(), "sv-lock-")), "task.lock");
    const racer = `import { acquireFileLock } from ${JSON.stringify(LOCK_MODULE)}; try { acquireFileLock(${JSON.stringify(p)}, { purpose: "race" }); process.stdout.write("WON"); await new Promise((r) => setTimeout(r, 1500)); } catch { process.stdout.write("LOST"); }`;
    const kids = Array.from({ length: 8 }, () => spawn(NODE24, ["--input-type=module", "-e", racer], { stdio: ["ignore", "pipe", "inherit"] }));
    const outs = await Promise.all(kids.map((k) => new Promise<string>((r) => { let o = ""; k.stdout.on("data", (d) => (o += d)); k.on("exit", () => r(o)); })));
    expect(outs.filter((o) => o === "WON")).toHaveLength(1);
    expect(spawnSync("true").status).toBe(0);
    await sleep(10);
  }, 30_000);
});
