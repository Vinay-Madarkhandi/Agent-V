// Agent V runtime management on macOS: the managed background services (launchd user agents), their configuration,
// health, ports and T3 Code settings. It starts INFRASTRUCTURE only (the Agent Server, T3 Code and, optionally, the
// read-only dashboard API). It never starts, resumes or decides engineering work: tasks run only when the engineer
// runs them, exactly as before. No component here calls a model.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultHome } from "../config.ts";

export const REPO = resolve(import.meta.dirname, "..", "..");
export const PINS = JSON.parse(readFileSync(join(REPO, "pins.json"), "utf8")) as {
  node: string; agentServer: { version: string }; t3: { version: string };
};

export type ServiceName = "agent-server" | "t3" | "api";
export const SERVICES: ServiceName[] = ["agent-server", "t3", "api"];

/** Persistent runtime configuration ($AGENT_V_HOME/runtime.json). It holds no secret, only references. */
export interface RuntimeConfig {
  version: 1;
  /** Distinguishes installations on one Mac (launchd labels local.agent-v.<instance>.<service>). */
  instance: string;
  /** "live": T3 launches `agent-v acp`. "demo": T3 launches the zero-quota demo engine (scripted models). */
  engine: "live" | "demo";
  node: string;
  uvx: string;
  /** Directories added to the PATH of the ACP agent (e.g. the one containing `claude`). */
  pathExtra: string[];
  agentServer: { port: number };
  /** home: an existing T3 home to adopt (conversations, pairing, settings); default <AGENT_V_HOME>/t3. */
  t3: { enabled: boolean; port: number; version: string; providerId: string; home?: string };
  api: { enabled: boolean; port: number };
  autostart: boolean;
}

export class RuntimeError extends Error {}

export function defaultRuntimeConfig(): RuntimeConfig {
  return {
    version: 1, instance: "default", engine: "live", node: process.execPath, uvx: which("uvx") ?? "uvx", pathExtra: [],
    agentServer: { port: 18630 },
    t3: { enabled: true, port: 3774, version: PINS.t3.version, providerId: "agentV" },
    api: { enabled: false, port: 18002 },
    autostart: false,
  };
}

export const runtimePaths = (home: string, t3HomeDir?: string) => ({
  config: join(home, "runtime.json"),
  launchd: join(home, "launchd"),
  logs: join(home, "logs"),
  run: join(home, "run"),
  control: join(home, "control"),
  agentServerState: join(home, "agent-server"),
  agentServerKey: join(home, "agent-server", "session_api_key"),
  t3Home: t3HomeDir ?? join(home, "t3"),
  t3Settings: join(t3HomeDir ?? join(home, "t3"), "userdata", "settings.json"),
  t3Cli: join(home, "runtime", "t3-cli"),
  apiKey: join(home, "run", "dashboard-api.key"),
});

export const t3Binary = (home: string, cfg: Pick<RuntimeConfig, "t3">) => join(runtimePaths(home, cfg.t3.home).t3Home, "runtime", "versions", cfg.t3.version, "t3");
export const launchAgentsDir = () => process.env.AGENT_V_LAUNCH_AGENTS_DIR || join(homedir(), "Library", "LaunchAgents");
export const label = (cfg: RuntimeConfig, s: ServiceName) => `local.agent-v.${cfg.instance}.${s}`;
export const enabledServices = (cfg: RuntimeConfig): ServiceName[] => SERVICES.filter((s) => s === "agent-server" || (s === "t3" ? cfg.t3.enabled : cfg.api.enabled));
export const portOf = (cfg: RuntimeConfig, s: ServiceName) => (s === "agent-server" ? cfg.agentServer.port : s === "t3" ? cfg.t3.port : cfg.api.port);
export const t3Url = (cfg: RuntimeConfig) => `http://127.0.0.1:${cfg.t3.port}`;

export function which(cmd: string): string | undefined {
  const r = spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  const p = r.stdout.trim();
  return r.status === 0 && p.startsWith("/") ? p : undefined;
}

const validPort = (p: unknown) => Number.isInteger(p) && (p as number) >= 1024 && (p as number) <= 65535;

export function validateRuntimeConfig(c: RuntimeConfig): void {
  const bad = (why: string) => { throw new RuntimeError(`invalid runtime configuration: ${why}`); };
  if (c.version !== 1) bad("unknown version");
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(c.instance)) bad("instance must be lower-case letters, digits and dashes");
  if (!["live", "demo"].includes(c.engine)) bad("engine must be live or demo");
  for (const s of SERVICES) if (!validPort(portOf(c, s))) bad(`${s} port must be an integer from 1024 to 65535`);
  const ports = enabledServices(c).map((s) => portOf(c, s));
  if (new Set(ports).size !== ports.length) bad("two services share a port");
  if (!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(c.t3.providerId)) bad("t3.providerId must be alphanumeric");
  for (const p of [c.node, c.uvx, ...c.pathExtra]) if (!p.startsWith("/")) bad(`paths must be absolute: ${p}`);
  if (c.t3.home !== undefined) {
    // An adopted T3 home must stay where the worker sandbox denies reads by default: under the user's home folder.
    if (!c.t3.home.startsWith("/") || !(resolve(c.t3.home) + "/").startsWith(resolve(homedir()) + "/")) bad("t3.home must be an absolute path inside your home folder");
    if ((resolve(c.t3.home) + "/").startsWith(REPO + "/")) bad("t3.home must be outside the Agent V source checkout");
  }
}

export function loadRuntimeConfig(home: string): RuntimeConfig {
  const f = runtimePaths(home).config;
  if (!existsSync(f)) throw new RuntimeError(`Agent V is not set up in ${home}: run \`agent-v setup\``);
  let c: RuntimeConfig;
  try { c = JSON.parse(readFileSync(f, "utf8")) as RuntimeConfig; } catch { throw new RuntimeError(`${f} is not valid JSON: fix it or run \`agent-v setup\` again`); }
  validateRuntimeConfig(c);
  return c;
}

export function saveRuntimeConfig(home: string, c: RuntimeConfig): void {
  validateRuntimeConfig(c);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(runtimePaths(home).config, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------------------------
// launchd

interface ServiceSpec { program: string[]; env: Record<string, string>; cwd: string }

const basePath = "/usr/bin:/bin:/usr/sbin:/sbin";

export function serviceSpec(home: string, cfg: RuntimeConfig, s: ServiceName): ServiceSpec {
  const p = runtimePaths(home, cfg.t3.home);
  const user = userInfo().username;
  const common = { HOME: homedir(), USER: user, LOGNAME: user, LANG: "en_US.UTF-8" };
  if (s === "agent-server") {
    return {
      program: ["/bin/bash", join(REPO, "scripts", "agent-server.sh"), p.agentServerState, String(cfg.agentServer.port)],
      env: { ...common, PATH: [dirname(cfg.uvx), dirname(cfg.node), basePath].join(":") },
      cwd: p.agentServerState,
    };
  }
  if (s === "t3") {
    // T3 runs with a minimal environment: no provider CLIs on its PATH, telemetry off, loopback only. The ACP agent
    // it launches gets its own PATH and AGENT_V_HOME from T3's provider settings (t3Settings below).
    // T3 prints a pairing token, link and QR code at startup on stdout, together with its ordinary logs. The service runs
    // T3 itself (exec: launchd signals T3 directly) with stdout passed through a filter that redacts those secrets before
    // anything reaches the log file. `agent-v open` mints its own short-lived pairing link instead.
    return {
      program: ["/bin/bash", "-c", T3_LOG_FILTER, "agent-v-t3", t3Binary(home, cfg), "serve", "--port", String(cfg.t3.port), "--host", "127.0.0.1", "--no-browser", p.control],
      env: { ...common, LC_ALL: "en_US.UTF-8", PATH: basePath, T3CODE_HOME: p.t3Home, T3CODE_PORT: String(cfg.t3.port), T3CODE_TELEMETRY_ENABLED: "false", DO_NOT_TRACK: "1", AGENT_V_LOG: join(p.logs, "t3.log") },
      cwd: p.control,
    };
  }
  return {
    program: [cfg.node, "--no-warnings", join(REPO, "src", "cli.ts"), "serve", "--port", String(cfg.api.port), "--key-file", p.apiKey],
    env: { ...common, PATH: [dirname(cfg.node), basePath].join(":"), AGENT_V_HOME: home },
    cwd: home,
  };
}

/** Redacts T3's pairing secrets (token, pairing URL, app link, QR code) from its output before it is logged. */
export const T3_LOG_FILTER = `exec "$@" > >(/usr/bin/sed -u -E -e 's/(Token:[[:space:]]*)[^[:space:]]+/\\1<redacted>/' -e 's/(token(=|%3D))[^[:space:]&"]+/\\1<redacted>/g' -e '/(█|▀|▄)/d' >> "$AGENT_V_LOG") 2>&1`;

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The launchd property list of one service. Restarts after a crash (not after a clean stop); 15 s graceful stop. */
export function renderPlist(home: string, cfg: RuntimeConfig, s: ServiceName): string {
  const spec = serviceSpec(home, cfg, s);
  const log = join(runtimePaths(home).logs, `${s}.log`);
  const str = (v: string) => `<string>${xml(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label(cfg, s))}
  <key>ProgramArguments</key>
  <array>
${spec.program.map((a) => `    ${str(a)}`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(spec.env).map(([k, v]) => `    <key>${xml(k)}</key>${str(v)}`).join("\n")}
  </dict>
  <key>WorkingDirectory</key>${str(spec.cwd)}
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>15</integer>
  <key>Umask</key><integer>63</integer>
</dict>
</plist>
`;
}

export const plistPath = (home: string, cfg: RuntimeConfig, s: ServiceName) => join(runtimePaths(home).launchd, `${label(cfg, s)}.plist`);

const launchctlBin = () => process.env.AGENT_V_LAUNCHCTL || "/bin/launchctl";
const domain = () => `gui/${process.getuid!()}`;
export function launchctl(...args: string[]) {
  const r = spawnSync(launchctlBin(), args, { encoding: "utf8" });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

export interface JobInfo { loaded: boolean; pid?: number; lastExit?: number; path?: string; state?: string }
export function jobInfo(lbl: string): JobInfo {
  const r = launchctl("print", `${domain()}/${lbl}`);
  if (r.status !== 0) return { loaded: false };
  const num = (re: RegExp) => { const m = re.exec(r.out); return m ? Number(m[1]) : undefined; };
  return { loaded: true, pid: num(/^\s*pid = (\d+)/m), lastExit: num(/^\s*last exit code = (-?\d+)/m), path: /^\s*path = (.+)$/m.exec(r.out)?.[1]?.trim(), state: /^\s*state = (\S+)/m.exec(r.out)?.[1] };
}

export function bootstrap(path: string): void {
  const r = launchctl("bootstrap", domain(), path);
  if (r.status !== 0) throw new RuntimeError(`launchctl bootstrap failed for ${path}: ${r.out.trim()}`);
}

/** Unload a job: launchd sends SIGTERM, waits ExitTimeOut (15 s), then SIGKILL. */
export function bootout(lbl: string): void {
  launchctl("bootout", `${domain()}/${lbl}`);
}

// ---------------------------------------------------------------------------------------------------------------
// ports and health

/** Whether something is listening on 127.0.0.1:port (we try to bind it; nothing is left open). */
export function portFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer();
    s.once("error", () => res(false));
    s.listen({ port, host: "127.0.0.1", exclusive: true }, () => s.close(() => res(true)));
  });
}

/** The pid and command listening on 127.0.0.1:port, if any (lsof). */
export function portOwner(port: number): { pid: number; command: string } | undefined {
  const r = spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8" });
  const pid = /^p(\d+)/m.exec(r.stdout)?.[1];
  const command = /^c(.+)$/m.exec(r.stdout)?.[1];
  return pid ? { pid: Number(pid), command: command ?? "?" } : undefined;
}

/** True if `pid` is `ancestor` or one of its descendants. */
export function descendsFrom(pid: number, ancestor: number): boolean {
  for (let p = pid, i = 0; p > 1 && i < 64; i++) {
    if (p === ancestor) return true;
    const r = spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(p)], { encoding: "utf8" });
    const pp = Number(r.stdout.trim());
    if (!pp || pp === p) return false;
    p = pp;
  }
  return false;
}

export async function httpOk(url: string, headers: Record<string, string> = {}, timeoutMs = 3000): Promise<boolean> {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    return r.status < 500;
  } catch { return false; }
}

export function healthUrl(home: string, cfg: RuntimeConfig, s: ServiceName): { url: string; headers: Record<string, string> } {
  if (s === "agent-server") return { url: `http://127.0.0.1:${cfg.agentServer.port}/alive`, headers: {} };
  if (s === "t3") return { url: `${t3Url(cfg)}/`, headers: {} };
  const key = existsSync(runtimePaths(home).apiKey) ? readFileSync(runtimePaths(home).apiKey, "utf8").trim() : "";
  return { url: `http://127.0.0.1:${cfg.api.port}/api/supervisor/tasks`, headers: { "X-Session-API-Key": key } };
}

export async function healthy(home: string, cfg: RuntimeConfig, s: ServiceName): Promise<boolean> {
  const h = healthUrl(home, cfg, s);
  return httpOk(h.url, h.headers);
}

// ---------------------------------------------------------------------------------------------------------------
// T3 Code settings: Agent V is the only enabled provider, and T3's title generation uses it, so T3 never sends a
// conversation to another vendor's agent. Unknown keys the user set are preserved.

const OTHER_PROVIDERS = ["claudeAgent", "codex", "cursor", "opencode", "grok", "kiro", "pi", "muse", "fx", "antigravity"];
const LEGACY_PROVIDER_IDS = ["engineeringSupervisor"];

export function t3Settings(home: string, cfg: RuntimeConfig, existing: Record<string, unknown> = {}): Record<string, unknown> {
  const engineArgs = cfg.engine === "demo"
    ? ["--no-warnings", join(REPO, "examples", "zero-quota-demo", "demo-acp.ts"), `http://127.0.0.1:${cfg.agentServer.port}`, runtimePaths(home).agentServerKey]
    : ["--no-warnings", join(REPO, "src", "cli.ts"), "acp"];
  const env: { name: string; value: string; sensitive: boolean }[] = [
    { name: "AGENT_V_HOME", value: home, sensitive: false },
    { name: "PATH", value: [...cfg.pathExtra, dirname(cfg.node), basePath].join(":"), sensitive: false },
  ];
  if (cfg.engine === "demo") env.push({ name: "AGENT_V_DEMO_HOME", value: home, sensitive: false });
  if (cfg.api.enabled) env.push({ name: "SUPERVISOR_DASHBOARD_URL", value: `http://127.0.0.1:${cfg.api.port}/api/supervisor`, sensitive: false });
  const providers = { ...((existing.providerInstances as Record<string, unknown>) ?? {}) };
  for (const id of OTHER_PROVIDERS) providers[id] = { ...((providers[id] as object) ?? {}), driver: id, enabled: false };
  // A provider id from an earlier name keeps its conversations; only the configured id stays enabled.
  for (const id of LEGACY_PROVIDER_IDS) if (id !== cfg.t3.providerId && providers[id]) providers[id] = { ...(providers[id] as object), enabled: false };
  providers[cfg.t3.providerId] = {
    driver: "acpRegistry", displayName: "Agent V", enabled: true,
    config: { source: "local", commandPath: cfg.node, commandArgs: engineArgs },
    environment: env,
  };
  return {
    ...existing,
    enableProviderUpdateChecks: false, continueThreadsAfterServerUpdate: false, keepAwakeWhileAgentsWork: false,
    enableAgentBrowserAccess: false, guestSharingEnabled: false, linkedEnvironmentsEnabled: false,
    requireConnectDeviceApproval: true, defaultAutoPull: false, defaultRuntimeMode: "approval-required",
    backgroundActivityProfile: "battery-saver",
    textGenerationModelSelection: { instanceId: cfg.t3.providerId, model: "default" },
    providerInstances: providers,
  };
}

/** Problems that would let T3 talk to another provider or a model outside Agent V. */
export function t3SettingsProblems(settings: Record<string, unknown>, providerId: string): string[] {
  const out: string[] = [];
  const providers = (settings.providerInstances ?? {}) as Record<string, { enabled?: boolean }>;
  for (const [id, p] of Object.entries(providers)) if (id !== providerId && p?.enabled !== false) out.push(`T3 provider ${id} is enabled`);
  if (!providers[providerId] || providers[providerId].enabled === false) out.push("the Agent V provider is not enabled in T3");
  const tg = settings.textGenerationModelSelection as { instanceId?: string } | undefined;
  if (tg?.instanceId !== providerId) out.push("T3 title generation does not use Agent V (it would run another provider's model)");
  return out;
}

export function writeT3Settings(home: string, cfg: RuntimeConfig): void {
  const f = runtimePaths(home, cfg.t3.home).t3Settings;
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  let existing: Record<string, unknown> = {};
  if (existsSync(f)) { try { existing = JSON.parse(readFileSync(f, "utf8")); } catch { throw new RuntimeError(`${f} is not valid JSON; fix or remove it`); } }
  writeFileSync(f, JSON.stringify(t3Settings(home, cfg, existing), null, 2) + "\n", { mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------------------------
// directories, autostart, home pointer

export function ensureDirs(home: string): void {
  const p = runtimePaths(home);
  for (const d of [home, p.launchd, p.logs, p.run, p.control, p.agentServerState, p.t3Home]) mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const d of [home, p.logs, p.run, p.agentServerState, p.t3Home]) chmodSync(d, 0o700);
  for (const f of existsSync(p.logs) ? readdirSync(p.logs) : []) chmodSync(join(p.logs, f), 0o600);
}

export function writePlists(home: string, cfg: RuntimeConfig): { service: ServiceName; path: string; changed: boolean }[] {
  ensureDirs(home);
  return enabledServices(cfg).map((s) => {
    const path = plistPath(home, cfg, s);
    const text = renderPlist(home, cfg, s);
    const changed = !existsSync(path) || readFileSync(path, "utf8") !== text;
    if (changed) writeFileSync(path, text, { mode: 0o600 });
    return { service: s, path, changed };
  });
}

export function autostartPaths(cfg: RuntimeConfig): string[] {
  return SERVICES.map((s) => join(launchAgentsDir(), `${label(cfg, s)}.plist`));
}

export function enableAutostart(home: string, cfg: RuntimeConfig): string[] {
  const dir = launchAgentsDir();
  mkdirSync(dir, { recursive: true });
  disableAutostart(cfg);
  return writePlists(home, cfg).map(({ service, path }) => {
    const dest = join(dir, `${label(cfg, service)}.plist`);
    copyFileSync(path, dest);
    chmodSync(dest, 0o644);
    return dest;
  });
}

export function disableAutostart(cfg: RuntimeConfig): string[] {
  return autostartPaths(cfg).filter((f) => existsSync(f)).map((f) => { rmSync(f); return f; });
}

const configDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-v");
export const homePointer = () => join(configDir(), "home");

/** The home this command manages: AGENT_V_HOME / SUPERVISOR_HOME, else the one `setup` recorded, else ~/.agent-v. */
export function resolveRuntimeHome(): string {
  const a = process.env.AGENT_V_HOME || undefined, s = process.env.SUPERVISOR_HOME || undefined;
  if (a && s && resolve(a) !== resolve(s)) throw new RuntimeError(`AGENT_V_HOME (${a}) and SUPERVISOR_HOME (${s}) name different homes; set only one of them`);
  if (a || s) return resolve((a ?? s)!);
  if (existsSync(homePointer())) {
    const h = readFileSync(homePointer(), "utf8").trim();
    if (h.startsWith("/")) return resolve(h);
  }
  return defaultHome();
}

export function recordHome(home: string): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  if (resolve(home) === defaultHome()) { rmSync(homePointer(), { force: true }); return; }
  writeFileSync(homePointer(), home + "\n", { mode: 0o600 });
}

/** A credential reference is checked by metadata only: it is never opened or read. */
export function checkTokenFile(path: string): string | undefined {
  if (!path.startsWith("/")) return "must be an absolute path";
  let st;
  try { st = lstatSync(path, { throwIfNoEntry: false }); } catch { return "cannot be inspected"; }
  if (!st) return "does not exist";
  if (st.isSymbolicLink()) return "is a symbolic link (store the token in a regular file)";
  if (!st.isFile()) return "is not a regular file";
  if ((st.mode & 0o077) !== 0) return `has mode ${(st.mode & 0o777).toString(8)}; run chmod 600 on it`;
  return undefined;
}
