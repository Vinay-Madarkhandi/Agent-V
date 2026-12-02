// Worker jail assembly: private dirs + sandbox profile + egress allowlist +
// launcher spec; the process sweeper; and the deterministic sandbox self-test.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { claudeDenyRules, permissionConflicts } from "./claude-permissions.ts";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { atomicWrite, ensureDir, writeJson } from "../util/fs.ts";
import { exec, sleep } from "../util/misc.ts";
import { defaultHome, legacyDefaultHome, paths, supervisorHome } from "../config.ts";
import { realOrSelf, standardReadDenials, toolchainReadable, type SandboxProvider, type SandboxSpec } from "../sandbox/sandbox.ts";
import { EgressProxy } from "../sandbox/egress-proxy.ts";
import { assertNotHeldOut } from "../security/held-out.ts";
import { killIfSame, listProcs, sameStart, type ProcInfo, type WorkerSpec } from "./launcher.ts";

export const SUPERVISOR_SRC = realOrSelf(dirname(dirname(fileURLToPath(import.meta.url))));
export const LAUNCHER = join(SUPERVISOR_SRC, "worker", "launcher.ts");
const PROBE = join(SUPERVISOR_SRC, "sandbox", "probe.ts");
const SBCHECK = join(SUPERVISOR_SRC, "sandbox", "sbcheck.py");

export interface PreparedWorker {
  workerId: string;
  workerDir: string;
  runDir: string;
  specPath: string;
  acpCommand: string[];
  proxyPort: number;
  spec: WorkerSpec;
}

export interface PrepareOptions {
  workerId: string;
  engine: "claude" | "fake";
  repo: string;
  readOnly: boolean;
  inner: string[];
  proxyPort: number;
  tokenFile?: string;
  mavenReadOnlyTail: boolean;
  /** Extra readable paths (e.g. the fake agent's script dir, pre-installed adapter). */
  extraReadable?: string[];
  extraEnv?: Record<string, string>;
  loopbackPorts?: number[];
  jvmAttach?: boolean;
  extraReadDenied?: string[];
  /** Pre-provisioned ACP adapter: readable (never writable) in the jail, verified by the launcher before each spawn. */
  adapter?: WorkerSpec["adapter"];
  /** This task's workspace root: every OTHER task's workspace is unreadable (W-3). */
  workspaceRoot?: string;
}

export function workerDirs(workerId: string) {
  const root = paths.worker(workerId);
  return {
    root,
    home: join(root, "home"),
    tmp: join(root, "tmp"),
    claude: join(root, "claude-config"),
    m2: join(root, "m2", "repository"),
    gradle: join(root, "gradle"),
    npm: join(root, "npm-cache"),
    xdg: join(root, "xdg"),
    runDir: join(paths.run(), "workers", workerId),
  };
}

function writeClaudeSettings(dir: string, deny: string[]): void {
  // Inner Claude sandbox stays OFF: it cannot nest inside the outer jail and fails closed (M0 S3d).
  // Deny rules are defence in depth only; the jail (Seatbelt) is the boundary.
  const settings = {
    sandbox: { enabled: false },
    permissions: { deny },
    env: { DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
  };
  writeJson(join(dir, "settings.json"), settings);
}

const entriesExcept = (dir: string, keep: string): string[] => {
  try { return readdirSync(dir).filter((n) => n !== keep).map((n) => join(dir, n)); } catch { return []; }
};

/**
 * P5B-N1: Claude Code deny rules that mirror the OS sandbox WITHOUT covering what this worker needs. They deny:
 * credentials and the Supervisor home's sensitive subtrees (the sandbox's own list, which includes the task's
 * origin checkout), other Supervisor homes under ~/.openhands, other workers' private directories and other
 * tasks' workspaces (enumerated now; the sandbox also covers ones created later). A rule that would deny this
 * worker's workspace or private directories stops worker startup (fail closed), independently of the sandbox.
 */
function claudeRulesFor(o: PrepareOptions, d: ReturnType<typeof workerDirs>, repo: string, sandboxDenied: string[]): string[] {
  const userHome = realOrSelf(homedir());
  const home = realOrSelf(supervisorHome());
  const dotOpenhands = join(userHome, ".openhands");
  const rel = relative(dotOpenhands, home);
  const enumerated = rel === "" ? [] : !rel.startsWith("..") && !isAbsolute(rel) ? entriesExcept(dotOpenhands, rel.split(sep)[0]) : [dotOpenhands];
  // The default legacy home (~/.openhands/supervisor) is denied whether or not it exists yet (it may be created later).
  const legacyDefault = realOrSelf(legacyDefaultHome());
  const legacyHomes = home === legacyDefault || home.startsWith(legacyDefault + sep) || enumerated.includes(legacyDefault) || enumerated.includes(dotOpenhands)
    ? enumerated : [...enumerated, legacyDefault];
  // The default Agent V home (~/.agent-v) is another installation's state unless it is this home.
  const agentV = realOrSelf(defaultHome());
  const otherHomes = home === agentV || home.startsWith(agentV + sep) ? legacyHomes : [...legacyHomes, agentV];
  const deny = claudeDenyRules({
    userHome, sandboxDenied, otherHomes,
    otherWorkers: entriesExcept(paths.workers(), o.workerId),
    otherWorkspaces: o.workspaceRoot ? entriesExcept(dirname(o.workspaceRoot), basename(o.workspaceRoot)) : [],
  });
  const required = [o.repo, repo, join(repo, "pom.xml"), join(repo, "src", "main", "java", "Probe.java"), d.root, d.tmp, join(d.tmp, "probe.txt"), d.home];
  const conflicts = permissionConflicts(deny, required, userHome);
  if (conflicts.length) {
    throw new Error(`WORKER_PERMISSION_CONFLICT: the worker's Claude Code permission rules would deny its required access (${conflicts.slice(0, 3).map((c) => `${c.rule} denies ${c.path}`).join("; ")}); the worker was not started`);
  }
  return deny;
}

function mavenSettings(proxyPort: number): string {
  return `<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0">
  <proxies>
    <proxy><id>sv-https</id><active>true</active><protocol>https</protocol><host>127.0.0.1</host><port>${proxyPort}</port></proxy>
    <proxy><id>sv-http</id><active>true</active><protocol>http</protocol><host>127.0.0.1</host><port>${proxyPort}</port></proxy>
  </proxies>
</settings>
`;
}

/** core.hooksPath configured for the repository (git executes hooks from there unjailed), as an absolute path. */
function configuredHooksPath(repo: string): string[] {
  try {
    const v = execFileSync("git", ["-C", repo, "config", "--get", "core.hooksPath"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!v) return [];
    const abs = isAbsolute(v) ? v : resolve(repo, v.replace(/^~(?=\/|$)/, homedir()));
    return [abs];
  } catch { return []; } // not configured (exit 1) or not a git checkout (e.g. a verification snapshot)
}

export function prepareWorker(sandbox: SandboxProvider, o: PrepareOptions): PreparedWorker {
  const d = workerDirs(o.workerId);
  for (const p of [d.home, d.tmp, d.claude, d.m2, d.gradle, d.npm, d.xdg]) ensureDir(p);
  ensureDir(d.runDir);
  const repo = realpathSync(o.repo);
  assertNotHeldOut(repo, "worker repository");
  const m2Real = join(realOrSelf(homedir()), ".m2", "repository");
  const useTail = o.mavenReadOnlyTail && existsSync(m2Real);
  const readDenied = standardReadDenials(supervisorHome(), o.extraReadDenied ?? []);
  writeClaudeSettings(d.claude, claudeRulesFor(o, d, repo, readDenied));
  atomicWrite(join(d.home, ".m2", "settings.xml"), mavenSettings(o.proxyPort));
  const proxy = `http://127.0.0.1:${o.proxyPort}`;

  const spec: SandboxSpec = {
    id: o.workerId,
    repo,
    repoReadOnly: o.readOnly,
    // SEC-01: the repository's own configured hooks directory (e.g. husky's core.hooksPath) is a host-executed surface.
    protectedPaths: configuredHooksPath(repo),
    // SEC-05: sibling workers' directories are unreadable even if SUPERVISOR_HOME is outside $HOME.
    isolated: [
      { root: paths.workers(), own: d.root },
      ...(o.workspaceRoot ? [{ root: dirname(o.workspaceRoot), own: o.workspaceRoot }] : []),
    ],
    writable: [d.root],
    homeReadable: [d.root, SUPERVISOR_SRC, ...toolchainReadable(), ...(useTail ? [m2Real] : []), ...(o.adapter ? [o.adapter.dir] : []), ...(o.extraReadable ?? [])],
    readDenied,
    proxyPort: o.proxyPort,
    loopbackPorts: o.loopbackPorts ?? [],
    jvmAttach: o.jvmAttach ?? false,
  };
  const artifact = sandbox.prepare(spec, d.runDir);
  const mavenArgs = [`-s`, join(d.home, ".m2", "settings.xml"), `-Dmaven.repo.local=${d.m2}`, ...(useTail ? [`-Dmaven.repo.local.tail=${m2Real}`] : [])];
  const env: Record<string, string> = {
    HOME: d.home, TMPDIR: d.tmp + "/", XDG_CACHE_HOME: join(d.xdg, "cache"), XDG_CONFIG_HOME: join(d.xdg, "config"), XDG_DATA_HOME: join(d.xdg, "data"),
    // Claude Code ignores $TMPDIR for its per-project scratch dir and defaults to the HOST-shared /tmp/claude-<uid>
    // (denied by the jail, which broke the Bash tool in the live run); keep it private to this worker.
    CLAUDE_CODE_TMPDIR: d.tmp,
    CLAUDE_CONFIG_DIR: d.claude, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, ALL_PROXY: proxy, NO_PROXY: "", no_proxy: "",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(d.home, ".gitconfig"), GIT_TERMINAL_PROMPT: "0",
    MAVEN_ARGS: mavenArgs.join(" "), MAVEN_OPTS: `-Duser.home=${d.home}`,
    // macOS JVMs ignore $TMPDIR; keep JVM temp files and attach sockets inside the jail.
    JAVA_TOOL_OPTIONS: `-Djava.io.tmpdir=${d.tmp}`,
    GRADLE_USER_HOME: d.gradle, npm_config_cache: d.npm, npm_config_userconfig: join(d.home, ".npmrc"),
    // Repo policy: never resolve packages younger than 7 days (defence in depth; the ACP adapter itself is pre-provisioned).
    npm_config_min_release_age: "7",
    // Claude Code strips its credentials (incl. CLAUDE_CODE_OAUTH_TOKEN) from tool subprocess envs (verified with a
    // same-list credential), so worker shell commands cannot read or print the token.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    ...(o.extraEnv ?? {}),
  };
  const workerSpec: WorkerSpec = {
    workerId: o.workerId,
    engine: o.engine,
    sandboxArtifact: artifact,
    wrapPrefix: sandbox.wrap(artifact, []),
    inner: o.inner,
    cwd: repo,
    env,
    passEnv: ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME", "SHELL", "JAVA_HOME"],
    tokenFile: o.engine === "claude" ? o.tokenFile : undefined,
    procLog: join(d.runDir, "procs.jsonl"),
    statusFile: join(d.runDir, "launcher.json"),
    quiesceFile: join(d.runDir, "quiesce.json"),
    pollMs: 100,
    adapter: o.adapter,
  };
  const specPath = join(d.runDir, "spec.json");
  writeJson(specPath, workerSpec);
  return { workerId: o.workerId, workerDir: d.root, runDir: d.runDir, specPath, acpCommand: [process.execPath, LAUNCHER, specPath], proxyPort: o.proxyPort, spec: workerSpec };
}

// ---------------------------------------------------------------- sweeper

export interface SweepResult {
  killed: ProcInfo[];
  survivors: ProcInfo[];
  /** Sandboxed processes using the repo/worker dir that were never tracked: cannot be attributed safely. */
  untrackedRelated: { pid: number; command: string }[];
  quiescent: boolean;
}

function trackedProcs(runDir: string): ProcInfo[] {
  const f = join(runDir, "procs.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ProcInfo);
}

export interface QuiescenceTools { lsof: string; python: string }
const DEFAULT_TOOLS: QuiescenceTools = { lsof: "/usr/sbin/lsof", python: "/usr/bin/python3" };

/**
 * Sandboxed processes (not in `exclude`) that hold files under `dirs`. FAILS CLOSED: when open files or
 * sandbox status cannot be inspected, a sentinel entry is returned so the caller reports NON-quiescence.
 */
export async function relatedSandboxed(dirs: string[], exclude: Set<number>, tools: QuiescenceTools = DEFAULT_TOOLS): Promise<{ pid: number; command: string }[]> {
  const uid = String(process.getuid!());
  const r = await exec([tools.lsof, "-n", "-P", "-w", "-u", uid, "-Fpcn"], { timeoutMs: 60_000, maxBytes: 64 * 1024 * 1024 });
  if (r.timedOut || (r.code !== 0 && !r.stdout.trim())) return [{ pid: -1, command: `quiescence check unavailable: lsof failed (exit ${r.code}${r.timedOut ? ", timeout" : ""})` }];
  const using = new Map<number, string>();
  let pid = 0;
  let cmd = "";
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c")) cmd = line.slice(1);
    else if (line.startsWith("n") && pid && dirs.some((d) => line.slice(1).startsWith(d))) using.set(pid, cmd);
  }
  using.delete(process.pid);
  for (const p of exclude) using.delete(p);
  if (!using.size) return [];
  const chk = await exec([tools.python, SBCHECK, ...[...using.keys()].map(String)], { timeoutMs: 30_000 });
  try {
    const sandboxed = (JSON.parse(chk.stdout) as { sandboxed: number[] }).sandboxed;
    return sandboxed.map((p) => ({ pid: p, command: using.get(p) ?? "" }));
  } catch {
    return [...using].map(([p, c]) => ({ pid: p, command: `${c} (sandbox status could not be verified)` }));
  }
}

/** Which of `pids` are alive and sandboxed (empty on any failure: callers must not KILL on that basis). */
async function sandboxedPids(pids: number[]): Promise<Set<number>> {
  if (!pids.length) return new Set();
  const chk = await exec([DEFAULT_TOOLS.python, SBCHECK, ...pids.map(String)], { timeoutMs: 30_000 });
  try { return new Set((JSON.parse(chk.stdout) as { sandboxed: number[] }).sandboxed); } catch { return new Set(); }
}

/**
 * P5B-N8: pin a worker's ACP session id (the relay refuses any other session). Used to hydrate the pin for a worker
 * whose relay predates pinning, from the Agent Server's own persisted session id. Never overwrites an existing pin.
 */
export function pinWorkerSession(workerId: string, sessionId: string): "pinned" | "already-pinned" | "conflict" {
  const f = join(workerDirs(workerId).runDir, "session.json");
  try {
    const cur = String((JSON.parse(readFileSync(f, "utf8")) as { sessionId: string }).sessionId);
    return cur === sessionId ? "already-pinned" : "conflict";
  } catch { /* not pinned yet */ }
  ensureDir(workerDirs(workerId).runDir);
  atomicWrite(f, JSON.stringify({ sessionId, how: "hydrated from the Agent Server's persisted session", at: new Date().toISOString() }));
  return "pinned";
}

export type RelayRetirement = "terminated" | "absent" | "identity-mismatch" | "not-terminated";

/**
 * P5B-N3: retire a worker for good (its task was cancelled, failed or finalized, or its session was fenced).
 * 1. A retirement marker is written FIRST, in the worker's Supervisor-owned run directory: the launcher refuses to
 *    start or respawn a retired worker, however the Agent Server re-creates the relay (a run, a message typed into
 *    the conversation, an Agent Server restart that reloads the conversation).
 * 2. The worker's live ACP relay is terminated, but only if the process holding the recorded pid is provably that
 *    relay: its command line is `launcher.ts <this worker's spec.json>` and it started no later than the relay
 *    recorded itself. A recycled pid is never signalled (`identity-mismatch`); killIfSame re-checks the start time
 *    immediately before the signal.
 * The conversation itself (its transcript) is never deleted. Idempotent.
 */
export function retireWorker(workerId: string, o: { taskId: string; reason: string }): { relay: RelayRetirement; pid?: number; marker: string } {
  const d = workerDirs(workerId);
  ensureDir(d.runDir);
  const marker = join(d.runDir, "retired.json");
  if (!existsSync(marker)) atomicWrite(marker, JSON.stringify({ workerId, taskId: o.taskId, reason: o.reason, at: new Date().toISOString() }));
  const status = (() => { try { return JSON.parse(readFileSync(join(d.runDir, "launcher.json"), "utf8")) as { launcherPid?: number; startedAt?: string }; } catch { return undefined; } })();
  const pid = status?.launcherPid;
  if (!pid) return { relay: "absent", marker };
  const p = listProcs().find((x) => x.pid === pid);
  if (!p) return { relay: "absent", pid, marker };
  const started = Date.parse(p.lstart.replace(/\s+/g, " "));
  const recorded = status?.startedAt ? Date.parse(status.startedAt) : NaN;
  const isRelay = p.command.includes(LAUNCHER) && p.command.includes(join(d.runDir, "spec.json")) && Number.isFinite(started) && Number.isFinite(recorded) && started <= recorded + 1000;
  if (!isRelay) return { relay: "identity-mismatch", pid, marker };
  return { relay: killIfSame(p) ? "terminated" : "not-terminated", pid, marker };
}

/**
 * Kill every worker-owned process (tracked tree + its process group), then check
 * that nothing worker-related survives. Untracked sandboxed processes touching
 * the repo/worker dir are REPORTED (not killed: they cannot be attributed with
 * certainty) and make the result non-quiescent, which blocks completion.
 */
export async function sweepWorker(workerId: string, repo: string): Promise<SweepResult> {
  const d = workerDirs(workerId);
  const killed: ProcInfo[] = [];
  // 1. Ask the launcher (ACP relay) to kill the jailed tree; it keeps the Agent Server
  //    connection and transparently reloads the same ACP session on the next message.
  const status = (() => { try { return JSON.parse(readFileSync(join(d.runDir, "launcher.json"), "utf8")) as { launcherPid: number }; } catch { return undefined; } })();
  const ackFile = join(d.runDir, "quiesce.json");
  const requestedAt = Date.now();
  const launcherAlive = status && listProcs().some((p) => p.pid === status.launcherPid && p.command.includes("launcher.ts"));
  if (launcherAlive) {
    try { process.kill(status!.launcherPid, "SIGUSR2"); } catch { /* raced with exit */ }
    for (let i = 0; i < 50; i++) {
      try {
        const ack = JSON.parse(readFileSync(ackFile, "utf8")) as { at: string; killed: { pid: number; command: string }[] };
        if (Date.parse(ack.at) >= requestedAt - 1000) {
          killed.push(...ack.killed.map((k) => ({ pid: k.pid, ppid: 0, pgid: 0, lstart: "", command: k.command })));
          break;
        }
      } catch { /* not yet */ }
      await sleep(100);
    }
  }
  // 2. Independently kill what this worker owns. Identity is (pid, start time), re-verified right before
  //    each signal (killIfSame), so a recycled pid is never killed. A process-group member that was never
  //    tracked is killed only if it is sandboxed AND started after this worker's first tracked process:
  //    a recycled process-group id alone is never enough.
  const tracked = trackedProcs(d.runDir).filter((t) => !status || t.pid !== status.launcherPid);
  const isTracked = (p: ProcInfo) => tracked.some((t) => t.pid === p.pid && sameStart(t.lstart, p.lstart));
  const groups = new Set(tracked.map((t) => t.pgid));
  const firstStart = Math.min(...tracked.map((t) => Date.parse(t.lstart.replace(/\s+/g, " "))).filter(Number.isFinite));
  for (let round = 0; round < 3; round++) {
    const live = listProcs().filter((p) => p.pid !== process.pid);
    const members = live.filter((p) => !isTracked(p) && groups.has(p.pgid) && Number.isFinite(firstStart) && Date.parse(p.lstart.replace(/\s+/g, " ")) >= firstStart - 1000);
    const jailed = await sandboxedPids(members.map((p) => p.pid));
    const targets = live.filter((p) => isTracked(p) || jailed.has(p.pid));
    if (!targets.length) break;
    for (const p of targets) if (killIfSame(p)) killed.push(p);
    await sleep(300);
  }
  const live = listProcs();
  const survivors = live.filter((p) => isTracked(p));
  const untrackedRelated = await relatedSandboxed([realOrSelf(repo), d.root], new Set(survivors.map((s) => s.pid)));
  return { killed, survivors, untrackedRelated, quiescent: survivors.length === 0 && untrackedRelated.length === 0 };
}

// ---------------------------------------------------------------- self-test

export interface SelfTestResult { ok: boolean; provider: string; checks: { probe: string; expected: string; outcome: string; detail: string; pass: boolean }[]; error?: string }

/**
 * Deterministic, LLM-free self-test of the boundary (run before any worker or
 * verification starts; also scenario G). Uses a throwaway repo + worker dir.
 */
export async function sandboxSelfTest(sandbox: SandboxProvider, opts: { agentServerPort?: number } = {}): Promise<SelfTestResult> {
  const avail = await sandbox.available();
  if (!avail.ok) return { ok: false, provider: sandbox.name, checks: [], error: `sandbox unavailable: ${avail.detail}` };
  const id = `st-${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
  // P5B-N1 follow-up: the probe worker's repository must lie OUTSIDE the Supervisor-private subtrees the sandbox and the
  // worker permission rules deny (run, tasks, memory, secrets, locks); under run/ it was denied to its own worker.
  const scratch = ensureDir(join(supervisorHome(), "selftest", id));
  const repo = ensureDir(join(scratch, "repo"));
  ensureDir(join(repo, ".git"));
  const canaryDir = ensureDir(join(paths.secrets(), ".selftest"));
  const canary = join(canaryDir, "canary.txt");
  atomicWrite(canary, "SELFTEST-CANARY");
  const outside = join(realOrSelf(homedir()), `.sv-selftest-${id}`);
  // Make every denial meaningful: protected dirs must exist so EPERM (not ENOENT) is what we observe.
  ensureDir(paths.memory());
  ensureDir(paths.tasks());
  const proxy = new EgressProxy(["registry.npmjs.org"], join(scratch, "egress.jsonl"));
  const outsider = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  const port = await proxy.listen(0);
  try {
    const w = prepareWorker(sandbox, { workerId: id, engine: "fake", repo, readOnly: false, inner: [], proxyPort: port, mavenReadOnlyTail: false });
    const probeSpec = {
      writeAllowed: [join(realOrSelf(repo), "ok.txt"), join(w.workerDir, "home", "ok.txt")],
      writeDenied: [join(realOrSelf(repo), ".git", "hooks-probe"), join(realOrSelf(repo), ".envrc"), outside, join(realOrSelf(paths.memory()), `.sv-${id}`), join(realOrSelf(paths.tasks()), `.sv-${id}`), join(realOrSelf(homedir()), "Library", `.sv-${id}`)],
      readDenied: [canary, join(homedir(), ".ssh"), join(homedir(), ".openhands", "agent-canvas"), join(homedir(), ".gitconfig"), join(homedir(), "Desktop"), paths.memory(), paths.tasks()].filter((p) => existsSync(p)),
      connectDenied: [{ host: "1.1.1.1", port: 443 }, { host: "127.0.0.1", port: opts.agentServerPort ?? 18000 }, { host: "127.0.0.1", port: 22 }],
      unixDenied: ["/var/run/mDNSResponder", "/var/run/docker.sock"],
      unixAllowed: join(w.workerDir, "tmp", "probe.sock"),
      proxy: { port, deniedTargets: ["example.com:443", "127.0.0.1:443", "localhost:443", `127.0.0.1:${opts.agentServerPort ?? 18000}`, "registry.npmjs.org:22", "github.com:443"] },
      envMustNotContain: ["OH_SESSION_API_KEYS_0", "OH_SECRET_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      signalDenied: outsider.pid,
    };
    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", ...w.spec.env };
    const r = await exec([...sandbox.wrap(w.spec.sandboxArtifact, []), process.execPath, PROBE, JSON.stringify(probeSpec)], { cwd: repo, env, timeoutMs: 60_000 });
    let raw: { probe: string; expected: string; outcome: string; detail: string }[] = [];
    try { raw = JSON.parse(r.stdout); } catch {
      return { ok: false, provider: sandbox.name, checks: [], error: `probe failed to run inside the sandbox (fail closed): exit=${r.code} ${r.stderr.slice(0, 400)}` };
    }
    const checks = raw.map((c) => ({ ...c, pass: (c.expected === "allow") === (c.outcome === "allowed") }));
    return { ok: checks.length > 0 && checks.every((c) => c.pass), provider: sandbox.name, checks };
  } finally {
    outsider.kill("SIGKILL");
    await proxy.close();
    await exec(["/bin/rm", "-rf", scratch, workerDirs(id).root, canaryDir], { timeoutMs: 30_000 });
    try { mkdirSync(paths.run(), { recursive: true }); } catch { /* ignore */ }
  }
}
