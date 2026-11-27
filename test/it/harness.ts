// Integration harness: an ISOLATED Agent Server (pinned version, temp state,
// random port). Never touches ~/.openhands or the developer's Canvas stack.
import { spawn, type ChildProcess, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { freePort } from "../../src/sandbox/egress-proxy.ts";
import { sleep } from "../../src/util/misc.ts";

// The Supervisor's own runtime pins (Stage 2b): never the host repository's config/defaults.json.
const pins = JSON.parse(readFileSync(new URL("../../pins.json", import.meta.url), "utf8")) as { agentServer: { version: string; uvxPython: string; uvxWith: string[] } };

export interface AgentServerHandle { url: string; port: number; keyFile: string; stateDir: string; proc?: ChildProcess; stop(signal?: NodeJS.Signals): Promise<void>; start(): Promise<void> }

export async function startAgentServer(existing?: { stateDir: string; port: number; keyFile: string }): Promise<AgentServerHandle> {
  const stateDir = existing?.stateDir ?? mkdtempSync(join(tmpdir(), "sv-as-"));
  const port = existing?.port ?? (await freePort());
  const keyFile = existing?.keyFile ?? join(stateDir, "session_api_key");
  mkdirSync(join(stateDir, "conversations"), { recursive: true });
  if (!existing) {
    writeFileSync(keyFile, randomBytes(24).toString("hex"), { mode: 0o600 });
    writeFileSync(join(stateDir, "secret_key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  const v = pins.agentServer.version;
  const handle: AgentServerHandle = {
    url: `http://127.0.0.1:${port}`, port, keyFile, stateDir,
    async start() {
      const env = {
        ...process.env, PYTHONUTF8: "1", OH_PERSISTENCE_DIR: stateDir, OH_CONVERSATIONS_PATH: join(stateDir, "conversations"),
        OH_BASH_EVENTS_DIR: join(stateDir, "bash_events"), OH_SECRET_KEY: readFileSync(join(stateDir, "secret_key"), "utf8"),
        OH_SESSION_API_KEYS_0: readFileSync(keyFile, "utf8"), OH_ENABLE_BROWSER: "false", AGENT_SERVER_URL: `http://127.0.0.1:${port}`,
      };
      const proc = spawn("uvx", ["--python", pins.agentServer.uvxPython, "--from", `openhands-agent-server==${v}`, "--with", `openhands-sdk==${v}`, "--with", `openhands-tools==${v}`, "--with", `openhands-workspace==${v}`, ...pins.agentServer.uvxWith.flatMap((w) => ["--with", w]), "agent-server", "--host", "127.0.0.1", "--port", String(port)], { env, stdio: ["ignore", "ignore", "pipe"], detached: true });
      let err = "";
      proc.stderr!.on("data", (d) => { err = (err + d.toString()).slice(-4000); });
      handle.proc = proc;
      for (let i = 0; i < 120; i++) {
        try { if ((await fetch(`${handle.url}/alive`)).ok) return; } catch { /* starting */ }
        if (proc.exitCode !== null) throw new Error(`agent-server exited: ${err}`);
        await sleep(500);
      }
      throw new Error(`agent-server did not start: ${err}`);
    },
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      const p = handle.proc;
      if (!p || p.exitCode !== null) return;
      try { process.kill(-p.pid!, signal); } catch { /* gone */ }
      for (let i = 0; i < 40 && p.exitCode === null && p.signalCode === null; i++) await sleep(250);
      handle.proc = undefined;
    },
  };
  await handle.start();
  return handle;
}

export function makeGitRepo(files: Record<string, string>, opts: { dir?: string } = {}): string {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "sv-repo-"));
  for (const [p, c] of Object.entries(files)) {
    const f = join(dir, p);
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, c);
  }
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
  return dir;
}

export const FAKE_AGENT = new URL("../fake-acp-agent.ts", import.meta.url).pathname;
export const IT = process.env.SUPERVISOR_IT === "1";
