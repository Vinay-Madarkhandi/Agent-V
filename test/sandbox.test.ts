import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { SeatbeltSandbox, UnavailableSandbox } from "../src/sandbox/sandbox.ts";
import { checkTarget, EgressProxy, isPublicIp } from "../src/sandbox/egress-proxy.ts";
import { LAUNCHER, prepareWorker, sandboxSelfTest } from "../src/worker/jail.ts";

let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "sv-home-"));
  process.env.SUPERVISOR_HOME = home;
});
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

describe("egress policy", () => {
  it("allows only exact approved hosts on approved ports", () => {
    expect(checkTarget("repo.maven.apache.org", 443, ["repo.maven.apache.org"]).ok).toBe(true);
    expect(checkTarget("evil.repo.maven.apache.org", 443, ["repo.maven.apache.org"]).ok).toBe(false);
    expect(checkTarget("repo.maven.apache.org", 22, ["repo.maven.apache.org"]).ok).toBe(false);
    expect(checkTarget("127.0.0.1", 443, ["127.0.0.1"]).ok).toBe(false);
    expect(checkTarget("localhost", 443, ["localhost"]).ok).toBe(false);
    expect(checkTarget("[::1]", 443, []).ok).toBe(false);
  });
  it("classifies private and loopback addresses as non-public", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "::ffff:127.0.0.1"]) expect(isPublicIp(ip)).toBe(false);
    expect(isPublicIp("93.184.215.14")).toBe(true);
  });
  it("refuses plain HTTP and DNS answers that point inward (rebinding)", async () => {
    const log = join(home, "egress-test.jsonl");
    const proxy = new EgressProxy(["internal.example.org"], log, async () => ["127.0.0.1"]);
    const port = await proxy.listen(0);
    const status = await new Promise<string>((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write("CONNECT internal.example.org:443 HTTP/1.1\r\n\r\n"));
      s.on("data", (d) => { resolve(d.toString().split("\r\n")[0]); s.destroy(); });
    });
    expect(status).toContain("403");
    const plain = await fetch(`http://127.0.0.1:${port}/`, { method: "GET" }).then((r) => r.status);
    expect(plain).toBe(403);
    await proxy.close();
    expect(readFileSync(log, "utf8")).toContain("non-public");
  });
});

describe.runIf(process.platform === "darwin")("sandbox boundary (scenario G)", () => {
  it("passes the deterministic self-test: writes, credentials, network, loopback, env", async () => {
    const r = await sandboxSelfTest(new SeatbeltSandbox(), { agentServerPort: 18450 });
    const failed = r.checks.filter((c) => !c.pass);
    expect(r.error).toBeUndefined();
    expect(failed).toEqual([]);
    expect(r.ok).toBe(true);
    const probes = r.checks.map((c) => c.probe).join("\n");
    expect(probes).toContain("proxy CONNECT example.com:443");
    expect(probes).toContain("connect 127.0.0.1:18450");
  }, 120_000);

  it("gives the jailed Claude Code a writable private scratch dir instead of the host-shared /tmp/claude-<uid>", () => {
    const repo = mkdtempSync(join(tmpdir(), "sv-repo-"));
    const w = prepareWorker(new SeatbeltSandbox(), {
      workerId: `w-scratch-${process.pid}`, engine: "fake", repo, readOnly: true, inner: ["/usr/bin/true"], proxyPort: 1, mavenReadOnlyTail: false,
    });
    const spec = JSON.parse(readFileSync(w.specPath, "utf8"));
    const hostShared = `/private/tmp/claude-${process.getuid!()}/sv-scratch-probe-${process.pid}`;
    const jailed = (cmd: string) => spawnSync("/usr/bin/sandbox-exec", ["-f", spec.sandboxArtifact, "/bin/sh", "-c", cmd], { env: { PATH: "/usr/bin:/bin", ...spec.env }, encoding: "utf8" });
    try {
      expect(jailed(`mkdir -p "$CLAUDE_CODE_TMPDIR/-private-tmp-project"`).status).toBe(0);
      expect(jailed(`mkdir -p "${hostShared}"`).status).not.toBe(0);
    } finally {
      rmSync(hostShared, { recursive: true, force: true });
    }
  });

  it("denies the runtime state (Agent Server key, T3 home, ACP bindings, logs), outside $HOME and when created after the worker", () => {
    const key = join(home, "agent-server", "session_api_key");
    const log = join(home, "logs", "agent-server.log");
    const write = (f: string, text: string) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
    write(key, "secret-key"); // exists before the worker is prepared
    const repo = mkdtempSync(join(tmpdir(), "sv-repo-"));
    const w = prepareWorker(new SeatbeltSandbox(), {
      workerId: `w-as-${process.pid}`, engine: "fake", repo, readOnly: true, inner: ["/usr/bin/true"], proxyPort: 1, mavenReadOnlyTail: false,
    });
    const spec = JSON.parse(readFileSync(w.specPath, "utf8"));
    const jailed = (cmd: string) => spawnSync("/usr/bin/sandbox-exec", ["-f", spec.sandboxArtifact, "/bin/sh", "-c", cmd], { env: { PATH: "/usr/bin:/bin", ...spec.env }, encoding: "utf8" });
    const t3 = join(home, "t3", "userdata", "statev2.sqlite");
    const acp = join(home, "acp", "sessions", "s1.json");
    write(log, "log line"); // created only after the worker's profile was generated (home under /tmp -> /private/tmp)
    write(t3, "conversations");
    write(acp, "{}");
    expect(home.startsWith(homedir())).toBe(false);
    expect(jailed(`cat "${key}"`).status).not.toBe(0);
    expect(jailed(`cat "${log}"`).status).not.toBe(0);
    expect(jailed(`cat "${t3}"`).status).not.toBe(0);
    expect(jailed(`cat "${acp}"`).status).not.toBe(0);
    expect(jailed(`ls "${repo}"`).status).toBe(0); // the jail itself runs
  });

  it("fails closed when no sandbox provider is available", async () => {
    const r = await sandboxSelfTest(new UnavailableSandbox("test"));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("unavailable");
  });

  it("launcher refuses to start the worker unconfined when sandbox init fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "sv-launch-"));
    const badProfile = join(dir, "bad.sb");
    writeFileSync(badProfile, "(version 1)(this-is-not-valid");
    const marker = join(dir, "worker-ran.txt");
    const spec = {
      workerId: "w-bad", engine: "fake", sandboxArtifact: badProfile, wrapPrefix: ["/usr/bin/sandbox-exec", "-f", badProfile],
      inner: ["/bin/sh", "-c", `echo ran > ${marker}`], cwd: dir, env: {}, passEnv: ["PATH"],
      procLog: join(dir, "procs.jsonl"), statusFile: join(dir, "status.json"), pollMs: 100,
    };
    const specPath = join(dir, "spec.json");
    writeFileSync(specPath, JSON.stringify(spec));
    chmodSync(specPath, 0o600);
    const r = spawnSync(process.execPath, [LAUNCHER, specPath], { encoding: "utf8" });
    expect(r.status).toBe(70);
    expect(r.stderr).toContain("SANDBOX_INIT_FAILED");
    expect(() => readFileSync(marker)).toThrow();
  });

  it("launcher refuses a token that is a symlink or has an insecure mode (never reads it)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sv-launch-"));
    const real = join(dir, "real-token");
    writeFileSync(real, "not-a-real-token");
    chmodSync(real, 0o600);
    const run = (tokenFile: string) => {
      const spec = {
        workerId: "w-tok2", engine: "claude", sandboxArtifact: "", wrapPrefix: ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"],
        inner: ["/usr/bin/true"], cwd: dir, env: {}, passEnv: ["PATH"], tokenFile,
        procLog: join(dir, "procs.jsonl"), statusFile: join(dir, "status.json"), pollMs: 100,
      };
      const specPath = join(dir, "spec.json");
      writeFileSync(specPath, JSON.stringify(spec));
      chmodSync(specPath, 0o600);
      return spawnSync(process.execPath, [LAUNCHER, specPath], { encoding: "utf8" });
    };
    const link = join(dir, "link-token");
    symlinkSync(real, link);
    expect(run(link)).toMatchObject({ status: 71 });
    expect(run(link).stderr).toContain("regular file");
    chmodSync(real, 0o644);
    const r = run(real);
    expect(r.status).toBe(71);
    expect(r.stderr).toContain("0600");
    expect(r.stderr).not.toContain("not-a-real-token");
  });

  it("launcher refuses a claude worker without the protected token file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sv-launch-"));
    const spec = {
      workerId: "w-tok", engine: "claude", sandboxArtifact: "", wrapPrefix: ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"],
      inner: ["/usr/bin/true"], cwd: dir, env: {}, passEnv: ["PATH"], tokenFile: join(dir, "missing-token"),
      procLog: join(dir, "procs.jsonl"), statusFile: join(dir, "status.json"), pollMs: 100,
    };
    const specPath = join(dir, "spec.json");
    writeFileSync(specPath, JSON.stringify(spec));
    chmodSync(specPath, 0o600);
    const r = spawnSync(process.execPath, [LAUNCHER, specPath], { encoding: "utf8" });
    expect(r.status).toBe(71);
    expect(r.stderr).toContain("CLAUDE_TOKEN_MISSING");
  });
});
