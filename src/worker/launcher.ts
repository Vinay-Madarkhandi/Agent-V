#!/usr/bin/env node
// Worker launcher + ACP relay: the Agent Server spawns THIS as the ACP command
//   node supervisor/src/worker/launcher.ts <spec.json>
// It runs outside the jail (Supervisor code) and:
//  1. fails closed unless the sandbox initializes (exit 70) and required
//     credentials exist (exit 71);
//  2. builds the agent environment from an allowlist (the Agent Server's OH_*
//     keys are never inherited) and injects the Claude token read from the
//     protected file (the token never transits the Agent Server);
//  3. runs the ACP agent INSIDE the sandbox and relays newline-delimited
//     JSON-RPC between the Agent Server (our stdio) and the agent;
//  4. records every descendant (pid + start time) to a Supervisor-owned log;
//  5. QUIESCE (SIGUSR2): kills the entire jailed tree, including the agent and any
//     background processes, and acknowledges in quiesce.json. The Agent Server's
//     connection stays open; the next message transparently respawns the agent
//     and replays initialize + session/load (same session id), so the logical
//     session survives while no worker process can keep running unobserved;
//  6. if the agent dies while requests are pending, answers them with a
//     NON-retryable error (-32001), so the SDK's automatic retry (-32603) never
//     silently re-executes a prompt;
//  7. before EVERY agent spawn (first start and transparent respawns) verifies the
//     pre-provisioned, sealed ACP adapter in full and refuses to start a missing,
//     modified or writable adapter (exit 72). Workers never download an adapter.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyAdapter, type AdapterSpec } from "./adapter.ts";

export interface WorkerSpec {
  workerId: string;
  engine: "claude" | "fake";
  sandboxArtifact: string;
  wrapPrefix: string[];
  inner: string[];
  cwd: string;
  env: Record<string, string>;
  passEnv: string[];
  tokenFile?: string;
  procLog: string;
  statusFile: string;
  quiesceFile?: string;
  pollMs: number;
  /** Upper bound for the relay's own requests to the agent (initialize/session/load replay). Default 120 s. */
  relayTimeoutMs?: number;
  /** Pre-provisioned adapter the inner command runs from (verified before every spawn). */
  adapter?: { dir: string; spec: Pick<AdapterSpec, "name" | "version" | "lockDir" | "entry"> };
}

export interface ProcInfo { pid: number; ppid: number; pgid: number; lstart: string; command: string }

export function listProcs(): ProcInfo[] {
  const out = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,lstart=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const procs: ProcInfo[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (m) procs.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], lstart: m[4], command: m[5] });
  }
  return procs;
}

/** ps start times (1-second resolution) compared with whitespace normalized. */
export const sameStart = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/** Current start time of `pid`, or undefined if it no longer exists. */
export function procStart(pid: number): string | undefined {
  try { return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined; } catch { return undefined; }
}

/**
 * SIGKILL `p` only if the process currently holding p.pid is the SAME process (same start time),
 * re-checked immediately before the signal. A recycled pid is never killed. Residual: a reuse inside
 * the same second, between this check and the signal, cannot be excluded on macOS (no pidfd).
 */
export function killIfSame(p: { pid: number; lstart: string }): boolean {
  if (p.pid <= 1 || p.pid === process.pid) return false;
  const now = procStart(p.pid);
  if (!now || !sameStart(now, p.lstart)) return false;
  try { process.kill(p.pid, "SIGKILL"); return true; } catch { return false; }
}

export function descendants(root: number, procs: ProcInfo[]): ProcInfo[] {
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of procs) byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p]);
  const out: ProcInfo[] = [];
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop()!;
    for (const c of byParent.get(pid) ?? []) { out.push(c); stack.push(c.pid); }
  }
  return out;
}

const fail = (code: number, msg: string): never => {
  process.stderr.write(`[supervisor-launcher] ${msg}\n`);
  process.exit(code);
};

type Msg = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };

function main(): void {
  const specPath = process.argv[2];
  if (!specPath) fail(64, "usage: launcher.ts <spec.json>");
  // P5B-N3: a RETIRED worker (its task was cancelled, failed or finalized, or its session was fenced) never runs
  // again, however the Agent Server re-creates this relay (a run, an external message, a restart and reload).
  const retiredMarker = join(dirname(specPath), "retired.json");
  if (existsSync(retiredMarker)) fail(76, `WORKER_RETIRED: this worker was retired by the Supervisor (${readFileSync(retiredMarker, "utf8").slice(0, 200)}); it is never started again`);
  const st = statSync(specPath);
  if (st.uid !== process.getuid!() || (st.mode & 0o022)) fail(77, "worker spec must be owned by this user and not group/world writable");
  const spec = JSON.parse(readFileSync(specPath, "utf8")) as WorkerSpec;

  try {
    execFileSync(spec.wrapPrefix[0], [...spec.wrapPrefix.slice(1), "/usr/bin/true"], { stdio: "ignore", timeout: 15_000 });
  } catch (e) {
    fail(70, `SANDBOX_INIT_FAILED: ${(e as Error).message.split("\n")[0]}; refusing to start the worker unconfined`);
  }

  const env: Record<string, string> = {};
  for (const k of spec.passEnv) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  Object.assign(env, spec.env, { SV_WORKER_ID: spec.workerId });
  if (spec.engine === "claude") {
    if (!spec.tokenFile) fail(71, "CLAUDE_TOKEN_MISSING: no token file configured");
    let token = "";
    try {
      const ts = lstatSync(spec.tokenFile!);
      if (!ts.isFile()) fail(71, "CLAUDE_TOKEN_INSECURE: token path must be a regular file (not a symlink)");
      if (ts.uid !== process.getuid!()) fail(71, "CLAUDE_TOKEN_INSECURE: token file must be owned by this user");
      if (ts.mode & 0o077) fail(71, "CLAUDE_TOKEN_INSECURE: token file must be mode 0600");
      token = readFileSync(spec.tokenFile!, "utf8").trim();
    } catch {
      fail(71, `CLAUDE_TOKEN_MISSING: ${spec.tokenFile} not readable (run \`claude setup-token\` and store it there)`);
    }
    if (!token) fail(71, "CLAUDE_TOKEN_MISSING: token file is empty");
    env.CLAUDE_CODE_OAUTH_TOKEN = token;
  }

  // ------------------------------------------------------------ process tracking
  const seen = new Set<string>();
  const track = () => {
    let procs: ProcInfo[];
    try { procs = listProcs(); } catch { return; }
    for (const p of descendants(process.pid, procs)) {
      if (p.command.startsWith("/bin/ps ")) continue;
      const key = `${p.pid}@${p.lstart}`;
      if (seen.has(key)) continue;
      seen.add(key);
      appendFileSync(spec.procLog, JSON.stringify({ ...p, firstSeen: new Date().toISOString() }) + "\n", { mode: 0o600 });
    }
  };
  const timer = setInterval(track, spec.pollMs);

  const killTree = (): ProcInfo[] => {
    track();
    let live: ProcInfo[] = [];
    try { live = listProcs(); } catch { /* ignore */ }
    const tracked = (() => { try { return readFileSync(spec.procLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ProcInfo); } catch { return []; } })();
    // The listing's own `/bin/ps` child is a descendant at listing time but is never a worker process (L5).
    const isHelper = (p: ProcInfo) => p.ppid === process.pid && p.command.startsWith("/bin/ps ");
    const mine = new Set(descendants(process.pid, live).map((d) => d.pid));
    const targets = live.filter((p) => p.pid !== process.pid && !isHelper(p) && (tracked.some((t) => t.pid === p.pid && sameStart(t.lstart, p.lstart)) || mine.has(p.pid)));
    return targets.filter((p) => killIfSame(p));
  };

  // ------------------------------------------------------------ ACP relay
  // P5B-N8: the worker's ACP session identity, in the Supervisor-owned run directory (the jail cannot write it).
  const sessionPin = join(dirname(specPath), "session.json");
  const pinnedSession = (): string | undefined => { try { return String((JSON.parse(readFileSync(sessionPin, "utf8")) as { sessionId: string }).sessionId) || undefined; } catch { return undefined; } };
  const pinSession = (sessionId: string, how: string) => { try { writeFileSync(sessionPin, JSON.stringify({ sessionId, how, at: new Date().toISOString() }), { mode: 0o600, flag: "wx" }); } catch { /* already pinned */ } };
  let child: ChildProcess | undefined;
  let alive = false;
  let initParams: Record<string, unknown> | undefined;
  let session: { sessionId: string; cwd: string; mcpServers: unknown[] } | undefined;
  // Session configuration the Agent Server sent (e.g. set_mode bypassPermissions): replayed after reload.
  const sessionConfig = new Map<string, Record<string, unknown>>();
  const pendingNew = new Map<string | number, Record<string, unknown>>();
  // Stage 2b: the worker's model as the adapter reports it (its `model` session config option), recorded in the
  // Supervisor-owned run directory for provenance only. Nothing is asked of the agent to obtain it.
  const modelFile = join(dirname(specPath), "model.json");
  const noteModel = (carrier: unknown, source: string) => {
    const opts = (carrier as { configOptions?: unknown } | undefined)?.configOptions;
    if (!Array.isArray(opts)) return;
    const o = opts.find((x) => !!x && typeof x === "object" && ((x as { id?: unknown }).id === "model" || (x as { category?: unknown }).category === "model")) as { currentValue?: unknown } | undefined;
    if (typeof o?.currentValue !== "string" || !o.currentValue) return;
    try { writeFileSync(modelFile, JSON.stringify({ currentModelId: o.currentValue, source, at: new Date().toISOString() }), { mode: 0o600 }); } catch { /* provenance only */ }
  };
  const pendingFromServer = new Set<string | number>();
  const internal = new Map<string, (m: Msg) => void>();
  let reloading = false;
  let internalSeq = 0;
  let respawning: Promise<boolean> | undefined;
  const out = (m: Msg) => process.stdout.write(JSON.stringify(m) + "\n");

  const writeChild = (m: Msg) => child?.stdin?.write(JSON.stringify(m) + "\n");
  // The relay's own requests are bounded: an agent that never answers cannot hang the relay (REL-03).
  const request = (method: string, params: Record<string, unknown>) => new Promise<Msg>((resolve) => {
    const id = `sv-relay-${++internalSeq}`;
    const timer = setTimeout(() => { internal.delete(id); resolve({ id, error: { code: -32001, message: `relay ${method} timed out` } }); }, spec.relayTimeoutMs ?? 120_000);
    internal.set(id, (m) => { clearTimeout(timer); resolve(m); });
    writeChild({ jsonrpc: "2.0", id, method, params });
  });
  /** Answer every request the Agent Server is waiting for with a NON-retryable error (never silently re-executed). */
  const failPending = (why: string) => {
    for (const id of pendingFromServer) out({ jsonrpc: "2.0", id, error: { code: -32001, message: `${why} (supervisor relay); not retried automatically` } });
    pendingFromServer.clear();
  };

  const adapterOk = (): boolean => {
    if (!spec.adapter) return true;
    const v = verifyAdapter(spec.adapter.dir, spec.adapter.spec);
    if (!v.ok) process.stderr.write(`[supervisor-launcher] ${v.code}: ${v.detail}; refusing to start the worker\n`);
    return v.ok;
  };

  const spawnAgent = () => {
    const argv = [...spec.wrapPrefix, ...spec.inner];
    const c = spawn(argv[0], argv.slice(1), { cwd: spec.cwd, env, stdio: ["pipe", "pipe", "inherit"], detached: true });
    child = c;
    alive = true;
    let buf = "";
    c.stdout!.setEncoding("utf8");
    c.stdout!.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m: Msg;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id !== undefined && typeof m.id === "string" && internal.has(m.id) && m.method === undefined) {
          internal.get(m.id)!(m);
          internal.delete(m.id);
          continue;
        }
        if (reloading && m.method === "session/update") continue; // history replay during transparent reload
        if (m.method === "session/update") {
          const u = m.params?.update as { sessionUpdate?: unknown } | undefined;
          if (u?.sessionUpdate === "config_option_update") noteModel(u, "acp config update");
        }
        if (m.id !== undefined && m.method === undefined) {
          pendingFromServer.delete(m.id);
          if (m.result) noteModel(m.result, "acp session response");
          const np = pendingNew.get(m.id);
          if (np && m.result?.sessionId) {
            session = { sessionId: String(m.result.sessionId), cwd: String(np.cwd ?? spec.cwd), mcpServers: (np.mcpServers as unknown[]) ?? [] };
            if (!pinnedSession()) pinSession(session.sessionId, "created");
          }
          pendingNew.delete(m.id);
        }
        out(m);
      }
    });
    c.on("exit", () => {
      if (child !== c) return;
      alive = false;
      // Never leave the Agent Server waiting, and never trigger its auto-retry: -32001 is not retried.
      failPending("worker process exited");
    });
    writeFileSync(spec.statusFile, JSON.stringify({ launcherPid: process.pid, childPid: c.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
  };

  /** Respawn and transparently reload the same session. False when the session could not be reloaded. */
  const respawn = async (): Promise<boolean> => {
    if (!adapterOk()) shutdown(72);
    spawnAgent();
    if (!initParams) return true;
    reloading = true;
    try {
      if ((await request("initialize", initParams)).error) return false;
      if (session) {
        if ((await request("session/load", { sessionId: session.sessionId, cwd: session.cwd, mcpServers: session.mcpServers })).error) return false;
        for (const [key, params] of sessionConfig) if ((await request(key.split(":")[0], params)).error) return false;
      }
      return true;
    } finally {
      reloading = false;
    }
  };

  const handleFromServer = async (m: Msg): Promise<void> => {
    // P5B-N8: the worker's ACP session is pinned. The Agent SDK resumes an evicted conversation with session/load
    // and, if that fails, silently starts a FRESH session; continuing there would lose the conversation's context
    // while looking like the same worker. A replacement (session/new once pinned) or another session id is refused
    // before anything reaches the agent, with a non-retryable error, and the relay exits.
    const pin = pinnedSession();
    const other = m.method && ["session/load", "session/prompt"].includes(m.method) && pin && String(m.params?.sessionId ?? "") !== pin;
    if (pin && (m.method === "session/new" || other)) {
      const what = m.method === "session/new" ? "a new ACP session" : `ACP session ${String(m.params?.sessionId ?? "?")}`;
      const why = `WORKER_SESSION_REPLACEMENT_REFUSED: the Agent Server asked for ${what}, but this worker's ACP session is ${pin}; continuing in another session would lose its context`;
      if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: `${why} (supervisor relay); not retried automatically` } });
      process.stderr.write(`[supervisor-launcher] ${why}; exiting\n`);
      shutdown(78);
      return;
    }
    if (!alive) {
      if (m.method === "session/cancel") return; // nothing is running
      // P5B-N3: never respawn a retired worker (e.g. a message typed into its conversation after the task ended).
      if (existsSync(retiredMarker)) {
        if (m.id !== undefined && m.method !== undefined) pendingFromServer.add(m.id);
        failPending("worker retired by the Supervisor");
        process.stderr.write("[supervisor-launcher] WORKER_RETIRED: respawn refused; exiting\n");
        shutdown(76);
        return;
      }
      respawning ??= respawn().finally(() => { respawning = undefined; });
      if (!(await respawning)) {
        // The logical session cannot be continued by this relay: answer, then exit so the Agent Server
        // records an error for the conversation (the Supervisor classifies it; nothing is resent blindly).
        if (m.id !== undefined && m.method !== undefined) pendingFromServer.add(m.id);
        failPending("worker session could not be reloaded");
        process.stderr.write("[supervisor-launcher] RELAY_RELOAD_FAILED: the worker session could not be reloaded; exiting\n");
        shutdown(75);
        return;
      }
    }
    if (m.method === "initialize") initParams = m.params;
    if (m.method === "session/new" && m.id !== undefined) pendingNew.set(m.id, m.params ?? {});
    if (m.method && ["session/set_mode", "session/set_model", "session/set_config_option"].includes(m.method) && m.params) {
      sessionConfig.set(m.method === "session/set_config_option" ? `${m.method}:${String(m.params.configId ?? m.params.id ?? "")}` : m.method, m.params);
    }
    if (m.method === "session/load") session = { sessionId: String(m.params?.sessionId), cwd: String(m.params?.cwd ?? spec.cwd), mcpServers: (m.params?.mcpServers as unknown[]) ?? [] };
    if (m.id !== undefined && m.method !== undefined) pendingFromServer.add(m.id);
    writeChild(m);
    return;
  };

  let inbuf = "";
  let chain = Promise.resolve();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    inbuf += chunk;
    let nl: number;
    while ((nl = inbuf.indexOf("\n")) >= 0) {
      const line = inbuf.slice(0, nl);
      inbuf = inbuf.slice(nl + 1);
      if (!line.trim()) continue;
      let m: Msg;
      try { m = JSON.parse(line); } catch { continue; }
      chain = chain.then(() => handleFromServer(m)).catch((e) => { process.stderr.write(`[supervisor-launcher] relay error ${String(e)}\n`); });
    }
  });

  const shutdown = (code: number) => {
    clearInterval(timer);
    killTree();
    process.exit(code);
  };
  process.stdin.on("end", () => shutdown(0));
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => shutdown(143));
  process.on("SIGUSR2", () => {
    // Answer what the Agent Server is waiting for BEFORE dropping the child: the exit handler of the
    // killed agent no longer sees it as current, so it would not answer (REL-03).
    failPending("worker quiesced by the Supervisor");
    const killed = killTree();
    alive = false;
    child = undefined;
    setTimeout(() => {
      let survivors: ProcInfo[] = [];
      try { survivors = descendants(process.pid, listProcs()).filter((p) => !p.command.startsWith("/bin/ps ")); } catch { /* ignore */ }
      if (spec.quiesceFile) writeFileSync(spec.quiesceFile, JSON.stringify({ at: new Date().toISOString(), killed: killed.map((p) => ({ pid: p.pid, command: p.command })), survivors }), { mode: 0o600 });
    }, 300);
  });

  if (!adapterOk()) fail(72, "ADAPTER_INVALID: the pre-provisioned ACP adapter failed verification");
  spawnAgent();
  track();
}

if (import.meta.url === `file://${process.argv[1]}`) main();
