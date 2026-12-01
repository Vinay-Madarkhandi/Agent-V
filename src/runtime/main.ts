// `agent-v` runtime commands: setup, start, stop, restart, status, logs, open, doctor, autostart, uninstall.
// bin/agent-v sends these here and every other command to the engine CLI (src/cli.ts) unchanged.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  PINS, REPO, RuntimeError, autostartPaths, bootout, bootstrap, checkTokenFile, defaultRuntimeConfig, descendsFrom, disableAutostart,
  enableAutostart, enabledServices, ensureDirs, healthy, jobInfo, label, launchctl, loadRuntimeConfig, plistPath, portFree, portOf, portOwner,
  recordHome, resolveRuntimeHome, runtimePaths, saveRuntimeConfig, t3Binary, t3SettingsProblems, t3Url, which, writePlists, writeT3Settings,
  type RuntimeConfig, type ServiceName,
} from "./runtime.ts";

const out = (s = "") => process.stdout.write(s + "\n");
const warn = (s: string) => process.stderr.write(s + "\n");

function flagsOf(args: string[]): { pos: string[]; flags: Map<string, string> } {
  const pos: string[] = [], flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags.set(k, v);
      else if (args[i + 1] !== undefined && !args[i + 1].startsWith("-")) flags.set(k, args[++i]);
      else flags.set(k, "true");
    } else if (a === "-f") flags.set("follow", "true");
    else if (a === "-n") flags.set("lines", args[++i] ?? "100");
    else pos.push(a);
  }
  return { pos, flags };
}

/** Run an engine command against this home (stdio inherited unless captured). */
function engine(home: string, cfg: Pick<RuntimeConfig, "node">, args: string[], capture = false) {
  const r = spawnSync(cfg.node, ["--no-warnings", join(REPO, "src", "cli.ts"), ...args], {
    env: { ...process.env, AGENT_V_HOME: home, SUPERVISOR_HOME: home }, encoding: "utf8", stdio: capture ? "pipe" : "inherit",
  });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Point the engine's configuration at the managed Agent Server (and the credential file reference, if given). */
async function syncEngineConfig(home: string, cfg: RuntimeConfig, tokenFile?: string): Promise<void> {
  process.env.AGENT_V_HOME = home; process.env.SUPERVISOR_HOME = home;
  const { loadConfig, saveConfig } = await import("../config.ts");
  const c = loadConfig();
  c.agentServer = { url: `http://127.0.0.1:${cfg.agentServer.port}`, apiKeyFile: runtimePaths(home).agentServerKey };
  if (tokenFile) c.claude.oauthTokenFile = tokenFile;
  saveConfig(c);
}

// ---------------------------------------------------------------------------------------------------------------
// setup: first-time configuration and installation of the external components (idempotent)

async function nextFreePort(from: number, taken: number[]): Promise<number> {
  for (let p = from; p < from + 200; p++) if (!taken.includes(p) && await portFree(p)) return p;
  throw new RuntimeError(`no free port near ${from}`);
}

async function portAvailableFor(cfg: RuntimeConfig, s: ServiceName): Promise<boolean> {
  const port = portOf(cfg, s);
  if (await portFree(port)) return true;
  const info = jobInfo(label(cfg, s)), owner = portOwner(port);
  return !!(info.pid && owner && descendsFrom(owner.pid, info.pid));
}

function installT3(home: string, cfg: RuntimeConfig, seedFrom?: string): void {
  const p = runtimePaths(home, cfg.t3.home), bin = t3Binary(home, cfg);
  if (existsSync(bin)) { out(`  T3 Code ${cfg.t3.version}: installed`); return; }
  if (seedFrom) {
    // Offline or slow connections: reuse a runtime that T3's own installer already downloaded and verified (it writes
    // .install-complete only after the SHA256SUMS check) for exactly this version. Read-only copy; the source is untouched.
    const src = resolve(seedFrom.replace(/^~(?=\/|$)/, homedir()));
    const marker = join(src, ".install-complete");
    if (!existsSync(marker) || readFileSync(marker, "utf8").trim() !== cfg.t3.version || !existsSync(join(src, "t3"))) {
      throw new RuntimeError(`${src} is not a T3 Code ${cfg.t3.version} runtime installed by T3 (missing or different .install-complete)`);
    }
    mkdirSync(resolve(bin, "..", ".."), { recursive: true });
    const cp = spawnSync("/bin/cp", ["-Rp", src, resolve(bin, "..")], { stdio: "inherit" });
    if (cp.status !== 0 || !existsSync(bin)) throw new RuntimeError("copying the T3 runtime failed");
    out(`  T3 Code ${cfg.t3.version}: runtime seeded from a T3-verified installation (${src})`);
  }
  if (existsSync(bin)) return;
  out(`  T3 Code ${cfg.t3.version}: installing into ${p.t3Cli} (npm, exact version, 7-day release age, no install scripts)`);
  mkdirSync(p.t3Cli, { recursive: true });
  const npm = spawnSync("npm", ["install", "--prefix", p.t3Cli, "--ignore-scripts", "--save-exact", "--no-audit", "--no-fund", "--min-release-age=7", `t3@${cfg.t3.version}`], { stdio: "inherit" });
  if (npm.status !== 0) throw new RuntimeError("npm could not install T3 Code (see above)");
  // The T3 CLI downloads its runtime into T3CODE_HOME (verified by SHA-256). T3CODE_HOME is ALWAYS set: without it,
  // T3 would write to its default home.
  out("  T3 Code runtime: downloading the self-contained executable from T3 Code's GitHub release (verified against the");
  out("  release's SHA256SUMS; a large download that can take a while on a slow connection)");
  const r = spawnSync(join(p.t3Cli, "node_modules", ".bin", "t3"), ["--version"], { env: { ...process.env, T3CODE_HOME: p.t3Home }, stdio: "inherit", timeout: 3_600_000 });
  if (r.status !== 0 || !existsSync(bin)) throw new RuntimeError(`T3 Code's runtime was not installed at ${bin}`);
}

function warmAgentServer(cfg: RuntimeConfig): void {
  out(`  OpenHands Agent Server ${PINS.agentServer.version}: resolving with uv (first time: a few minutes)`);
  const r = spawnSync("/bin/bash", ["-c", `exec "$0" --python "$1" --from "openhands-agent-server==$2" --with "openhands-sdk==$2" --with "openhands-tools==$2" --with "openhands-workspace==$2" --with "posthog>=6,<7" agent-server --help`,
    cfg.uvx, ">=3.12,<3.15", PINS.agentServer.version], { stdio: ["ignore", "ignore", "inherit"], timeout: 900_000 });
  if (r.status !== 0) throw new RuntimeError("uv could not resolve the pinned Agent Server (see above)");
}

async function setup(args: string[]): Promise<void> {
  const { flags } = flagsOf(args);
  const home = resolve(flags.get("home") ?? resolveRuntimeHome());
  const interactive = process.stdin.isTTY && !flags.has("yes");
  const { heldOutOverlap } = await import("../security/held-out.ts");
  const ho = heldOutOverlap(home);
  if (ho) throw new RuntimeError(`refusing ${home}: it overlaps held-out evaluation material (${ho})`);
  if ((home + "/").startsWith(REPO + "/")) throw new RuntimeError("the Agent V home must be outside the source checkout");

  const existing = existsSync(runtimePaths(home).config) ? loadRuntimeConfig(home) : undefined;
  const cfg: RuntimeConfig = existing ?? defaultRuntimeConfig();
  if (!existing) { cfg.node = process.execPath; cfg.uvx = which("uvx") ?? cfg.uvx; }
  if (flags.has("instance")) cfg.instance = flags.get("instance")!;
  if (flags.has("engine")) cfg.engine = flags.get("engine") as RuntimeConfig["engine"];
  if (flags.has("agent-server-port")) cfg.agentServer.port = Number(flags.get("agent-server-port"));
  if (flags.has("t3-port")) cfg.t3.port = Number(flags.get("t3-port"));
  if (flags.has("t3")) cfg.t3.enabled = true;
  if (flags.has("no-t3")) cfg.t3.enabled = false;
  if (flags.has("api")) cfg.api.enabled = true;
  if (flags.has("api-port")) cfg.api.port = Number(flags.get("api-port"));
  if (flags.has("t3-provider-id")) cfg.t3.providerId = flags.get("t3-provider-id")!;
  if (flags.has("t3-home")) cfg.t3.home = resolve(flags.get("t3-home")!.replace(/^~(?=\/|$)/, homedir()));
  const claude = which("claude");
  if (claude && !cfg.pathExtra.length) cfg.pathExtra = [resolve(claude, "..")];
  let tokenFile = flags.get("token-file");
  let autostart = flags.has("autostart") ? true : flags.has("no-autostart") ? false : cfg.autostart;

  out(`Agent V setup${existing ? " (existing installation: current values are the defaults)" : ""}`);
  if (!cfg.t3.enabled && ["t3-home", "t3-port", "t3-provider-id"].some(flag => flags.has(flag))) {
    out("  T3 preferences are saved, but T3 is disabled. Add --t3 to enable managed T3 provisioning.");
  }
  out(`  data location: ${home}`);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const ask = async (q: string, def: string) => (rl ? (await rl.question(`  ${q} [${def}]: `)).trim() || def : def);
  try {
    if (rl) {
      out("\n  Model access: live work uses YOUR Claude Code installation and account. Anthropic's terms apply to how you");
      out("  authenticate; read docs/DEPLOYMENT.md (Claude Code and Anthropic terms) before connecting workers.");
      tokenFile = (await ask("Worker credential file (path only; Agent V never reads it; empty = configure later)", tokenFile ?? "")) || undefined;
      cfg.agentServer.port = Number(await ask("Agent Server port", String(cfg.agentServer.port)));
      cfg.t3.enabled = /^y/i.test(await ask("Use T3 Code as the browser interface? (y/n)", cfg.t3.enabled ? "y" : "n"));
      if (cfg.t3.enabled) cfg.t3.port = Number(await ask("T3 Code port", String(cfg.t3.port)));
      cfg.api.enabled = /^y/i.test(await ask("Run the read-only dashboard API (for the optional Canvas dashboard)? (y/n)", cfg.api.enabled ? "y" : "n"));
      autostart = /^y/i.test(await ask("Start the background services automatically at login? (y/n)", autostart ? "y" : "n"));
    }
    if (tokenFile) {
      tokenFile = resolve(tokenFile.replace(/^~(?=\/|$)/, homedir()));
      const problem = checkTokenFile(tokenFile);
      if (problem) throw new RuntimeError(`worker credential file ${tokenFile} ${problem}`);
    }
    // Ports: refuse a port another program holds (ours may already be running).
    for (const s of enabledServices(cfg)) {
      if (await portAvailableFor(cfg, s)) continue;
      const owner = portOwner(portOf(cfg, s));
      const free = await nextFreePort(portOf(cfg, s) + 1, enabledServices(cfg).map((x) => portOf(cfg, x)));
      const msg = `port ${portOf(cfg, s)} (${s}) is in use by ${owner ? `${owner.command} (pid ${owner.pid})` : "another program"}`;
      if (!rl) throw new RuntimeError(`${msg}; choose another with --${s === "agent-server" ? "agent-server" : s}-port (e.g. ${free})`);
      const chosen = Number(await ask(`${msg}. Use port`, String(free)));
      if (s === "agent-server") cfg.agentServer.port = chosen; else if (s === "t3") cfg.t3.port = chosen; else cfg.api.port = chosen;
    }
  } finally { rl?.close(); }
  cfg.autostart = autostart;
  saveRuntimeConfig(home, cfg);
  ensureDirs(home);
  if (!flags.has("no-record-home")) recordHome(home);

  out("\nInstalling and configuring (safe to repeat):");
  if (!existsSync(join(home, "config.json"))) {
    const r = engine(home, cfg, ["init"], true);
    if (!existsSync(join(home, "config.json"))) throw new RuntimeError(`engine init failed:\n${r.out}`);
  }
  await syncEngineConfig(home, cfg, tokenFile);
  out("  engine configuration: Agent Server and credential reference set");
  if (cfg.api.enabled && !existsSync(runtimePaths(home).apiKey)) {
    writeFileSync(runtimePaths(home).apiKey, (await import("node:crypto")).randomBytes(24).toString("hex") + "\n", { mode: 0o600 });
  }
  if (!flags.has("skip-components")) {
    if (cfg.t3.enabled) installT3(home, cfg, flags.get("t3-runtime-from"));
    if (!flags.has("skip-adapter")) {
      const v = engine(home, cfg, ["adapter", "verify"], true);
      if (v.status === 0) out("  worker adapter: installed and verified (sealed)");
      else {
        out("  worker adapter: installing (pinned lockfile, integrity-checked, 7-day release age, sealed read-only)");
        if (engine(home, cfg, ["adapter", "install"]).status !== 0) throw new RuntimeError("the worker adapter could not be installed (see above)");
      }
    }
    warmAgentServer(cfg);
  }
  if (cfg.t3.enabled) { writeT3Settings(home, cfg); out("  T3 Code settings: Agent V provider configured"); }
  writePlists(home, cfg);
  out("  background services: defined (launchd user agents; nothing is started yet)");
  if (cfg.autostart) out(`  autostart at login: enabled (${enableAutostart(home, cfg).length} user LaunchAgents)`);
  else if (disableAutostart(cfg).length) out("  autostart at login: disabled");
  out("\nChecking (doctor):");
  await doctor(home, true);
  out(`\nSetup complete. Start Agent V with:  agent-v start`);
}

// ---------------------------------------------------------------------------------------------------------------
// start / stop / restart / status

const readyTimeoutMs: Record<ServiceName, number> = { "agent-server": 600_000, t3: 120_000, api: 60_000 };

async function waitHealthy(home: string, cfg: RuntimeConfig, s: ServiceName): Promise<boolean> {
  const until = Date.now() + Number(process.env.AGENT_V_READY_TIMEOUT_MS ?? readyTimeoutMs[s]);
  while (Date.now() < until) {
    if (await healthy(home, cfg, s)) return true;
    const info = jobInfo(label(cfg, s));
    if (!info.loaded) return false;
    await sleep(1000);
  }
  return false;
}

const lastLines = (f: string, n = 15) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").slice(-n - 1).join("\n") : "(no log yet)");

async function start(home: string): Promise<void> {
  const cfg = loadRuntimeConfig(home);
  if (cfg.t3.enabled && !existsSync(t3Binary(home, cfg))) throw new RuntimeError("T3 Code is not installed: run `agent-v setup`");
  await syncEngineConfig(home, cfg);
  if (cfg.t3.enabled) writeT3Settings(home, cfg);
  const plists = new Map(writePlists(home, cfg).map((p) => [p.service, p]));
  const autostartCopies = new Set(autostartPaths(cfg));
  for (const s of enabledServices(cfg)) {
    const lbl = label(cfg, s), path = plistPath(home, cfg, s);
    let info = jobInfo(lbl);
    const stale = info.loaded && (plists.get(s)!.changed || (info.path !== path && !autostartCopies.has(info.path ?? "")));
    if (stale) { out(`  ${s}: definition changed, reloading`); bootout(lbl); await sleep(500); info = jobInfo(lbl); }
    if (!info.loaded) {
      if (!(await portFree(portOf(cfg, s)))) {
        const o = portOwner(portOf(cfg, s));
        throw new RuntimeError(`${s} cannot start: port ${portOf(cfg, s)} is in use by ${o ? `${o.command} (pid ${o.pid})` : "another program"}. Stop that program or choose another port with \`agent-v setup\`.`);
      }
      bootstrap(path);
    } else if (!info.pid) launchctl("kickstart", `gui/${process.getuid!()}/${lbl}`);
    else if (await healthy(home, cfg, s)) { out(`  ${s}: already running (pid ${info.pid})`); if (s === "t3") registerControlProject(home, cfg); continue; }
    process.stdout.write(`  ${s}: starting… `);
    if (!(await waitHealthy(home, cfg, s))) {
      out("NOT READY");
      throw new RuntimeError(`${s} did not become ready. Last log lines (${join(runtimePaths(home).logs, `${s}.log`)}):\n${lastLines(join(runtimePaths(home).logs, `${s}.log`))}\nIt stays managed by launchd; see \`agent-v status\` and \`agent-v logs ${s}\`.`);
    }
    out("ready");
    if (s === "t3") registerControlProject(home, cfg);
  }
  out("");
  await status(home);
  out("\nAgent V is running in the background: you can close this terminal.");
  if (cfg.t3.enabled) out(`Open it with:  agent-v open   (first time: it opens a one-time pairing link)   →  ${t3Url(cfg)}`);
}

/** Once per installation: make Agent V's control folder a T3 project (the only folder where Agent V acts). */
function registerControlProject(home: string, cfg: RuntimeConfig): void {
  const p = runtimePaths(home, cfg.t3.home), marker = join(p.t3Home, ".agent-v-control-project");
  if (existsSync(marker)) return;
  const r = spawnSync(t3Binary(home, cfg), ["project", "add", "--base-dir", p.t3Home, "--title", "Agent V", p.control], {
    env: { ...process.env, T3CODE_HOME: p.t3Home, T3CODE_PORT: String(cfg.t3.port) }, encoding: "utf8", timeout: 60_000,
  });
  if (r.status === 0) { writeFileSync(marker, `${p.control}\n`, { mode: 0o600 }); out("  t3: control project \"Agent V\" registered"); }
  else warn(`  t3: could not register the control project (${(r.stderr || r.stdout).trim().split("\n").pop()}); add it in T3 with "Add project" → ${p.control}`);
}

async function stop(home: string): Promise<void> {
  const cfg = loadRuntimeConfig(home);
  for (const s of [...enabledServices(cfg)].reverse()) {
    const info = jobInfo(label(cfg, s));
    if (!info.loaded) { out(`  ${s}: not running`); continue; }
    bootout(label(cfg, s));
    for (let i = 0; i < 40 && !(await portFree(portOf(cfg, s))); i++) await sleep(500);
    out(`  ${s}: stopped${(await portFree(portOf(cfg, s))) ? "" : ` (port ${portOf(cfg, s)} is still in use: check \`agent-v status\`)`}`);
  }
  out("Engineering work in progress is journaled; nothing resumes on its own. Your data is untouched.");
}

async function status(home: string): Promise<void> {
  const cfg = loadRuntimeConfig(home);
  out(`Agent V (${cfg.engine === "demo" ? "zero-quota demo engine" : "live engine"}) · data ${home} · instance ${cfg.instance}`);
  for (const s of enabledServices(cfg)) {
    const info = jobInfo(label(cfg, s)), port = portOf(cfg, s);
    let state: string;
    if (!info.loaded) {
      const o = await portFree(port) ? undefined : portOwner(port);
      state = o ? `stopped — port ${port} is held by ${o.command} (pid ${o.pid}), not by Agent V` : "stopped";
    } else if (!info.pid) state = `not running (last exit ${info.lastExit ?? "?"}; launchd retries a crashed service every 10 s)`;
    else state = (await healthy(home, cfg, s)) ? `running (pid ${info.pid}), healthy` : `running (pid ${info.pid}), not ready yet`;
    out(`  ${s.padEnd(13)} 127.0.0.1:${String(port).padEnd(6)} ${state}`);
  }
  const auto = autostartPaths(cfg).some((f) => existsSync(f));
  out(`  autostart at login: ${auto ? "enabled" : "disabled"}`);
  const tasks = join(home, "tasks");
  const n = existsSync(tasks) ? readdirSync(tasks, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith("t-")).length : 0;
  out(`  tasks: ${n} (they run only when you run them: \`agent-v run <task>\` or a T3 conversation)`);
  if (cfg.t3.enabled) out(`  T3 Code: ${t3Url(cfg)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// logs, open, doctor, autostart, uninstall

function logs(home: string, args: string[]): void {
  const { pos, flags } = flagsOf(args);
  const dir = runtimePaths(home).logs;
  const files = (pos.length ? pos : readdirSync(dir).filter((f) => f.endsWith(".log")).map((f) => f.replace(/\.log$/, ""))).map((s) => join(dir, `${s}.log`));
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length) throw new RuntimeError(`no log: ${missing.join(", ")}`);
  const r = spawnSync("/usr/bin/tail", ["-n", flags.get("lines") ?? "100", ...(flags.has("follow") ? ["-F"] : []), ...files], { stdio: "inherit" });
  process.exitCode = r.status ?? 0;
}

async function open(home: string, args: string[]): Promise<void> {
  const { flags } = flagsOf(args);
  const cfg = loadRuntimeConfig(home);
  if (!cfg.t3.enabled) throw new RuntimeError("T3 Code is not enabled in this installation (agent-v setup)");
  if (!(await healthy(home, cfg, "t3"))) throw new RuntimeError("T3 Code is not running: run `agent-v start`");
  // A fresh one-time pairing link (5 minutes). It is opened, not printed or logged, unless --print is given.
  const r = spawnSync(t3Binary(home, cfg), ["pair", "--base-dir", runtimePaths(home, cfg.t3.home).t3Home, "--ttl", "5m", "--label", "agent-v open"], {
    env: { ...process.env, T3CODE_HOME: runtimePaths(home, cfg.t3.home).t3Home }, encoding: "utf8", timeout: 30_000,
  });
  const link = /(https?:\/\/127\.0\.0\.1:\d+\/pair\S*)/.exec(`${r.stdout}${r.stderr}`)?.[1];
  const url = link ?? t3Url(cfg);
  if (flags.has("print")) { out(url); return; }
  spawnSync(process.env.AGENT_V_OPEN || "/usr/bin/open", [url]);
  out(link ? `Opened T3 Code with a one-time pairing link (valid 5 minutes). Bookmark ${t3Url(cfg)} for later visits.` : `Opened ${url}`);
}

async function doctor(home: string, afterSetup = false): Promise<void> {
  const cfg = loadRuntimeConfig(home);
  const problems: string[] = [];
  const ok = (s: string) => out(`  ok      ${s}`);
  const bad = (s: string) => { problems.push(s); out(`  FAILED  ${s}`); };
  if (process.platform !== "darwin") bad("macOS is required (worker sandbox: Seatbelt)");
  const nodeV = spawnSync(cfg.node, ["--version"], { encoding: "utf8" }).stdout.trim();
  nodeV === `v${PINS.node}` ? ok(`node ${nodeV}`) : bad(`node ${PINS.node} required at ${cfg.node} (found ${nodeV || "none"})`);
  existsSync(cfg.uvx) ? ok("uv (Agent Server)") : bad(`uvx not found at ${cfg.uvx}`);
  if (cfg.t3.enabled) {
    existsSync(t3Binary(home, cfg)) ? ok(`T3 Code ${cfg.t3.version}`) : bad("T3 Code is not installed (agent-v setup)");
    const f = runtimePaths(home, cfg.t3.home).t3Settings;
    let pr: string[];
    try { pr = existsSync(f) ? t3SettingsProblems(JSON.parse(readFileSync(f, "utf8")), cfg.t3.providerId) : ["T3 settings are missing (agent-v setup)"]; }
    catch { pr = ["T3 settings are not valid JSON"]; }
    pr.length ? pr.forEach(bad) : ok("T3 Code: Agent V provider enabled");
  }
  for (const s of enabledServices(cfg)) {
    const p = plistPath(home, cfg, s);
    const lint = spawnSync("/usr/bin/plutil", ["-lint", p], { encoding: "utf8" });
    lint.status === 0 ? ok(`launchd definition ${label(cfg, s)}`) : bad(`launchd definition ${p}: ${lint.stdout.trim() || "missing"}`);
  }
  const mode = (p: string) => (existsSync(p) ? lstatSync(p).mode & 0o777 : 0);
  mode(home) === 0o700 ? ok("data directory is private (0700)") : bad(`${home} should have mode 0700`);
  if (!afterSetup) await status(home);
  out("  engine doctor (prerequisites, credential reference, Agent Server, adapter, sandbox self-test):");
  const d = engine(home, cfg, ["doctor"], true);
  out(d.out.split("\n").filter(Boolean).map((l) => `    ${l}`).join("\n"));
  if (problems.length) process.exitCode = 1;
}

async function autostart(home: string, args: string[]): Promise<void> {
  const cfg = loadRuntimeConfig(home);
  const sub = args[0];
  if (sub === "enable") {
    const files = enableAutostart(home, cfg);
    cfg.autostart = true; saveRuntimeConfig(home, cfg);
    out(`autostart enabled: launchd starts the background services when you log in (${files.length} user LaunchAgents in ${resolve(files[0], "..")}).`);
    out("Only infrastructure starts at login: no task runs, no plan is approved, nothing is resumed.");
  } else if (sub === "disable") {
    const removed = disableAutostart(cfg);
    cfg.autostart = false; saveRuntimeConfig(home, cfg);
    out(`autostart disabled (${removed.length} LaunchAgents removed). Running services keep running until \`agent-v stop\`.`);
  } else if (sub === "status" || !sub) {
    out(`autostart at login: ${autostartPaths(cfg).some((f) => existsSync(f)) ? "enabled" : "disabled"}`);
  } else throw new RuntimeError("usage: agent-v autostart enable|disable|status");
}

async function uninstall(home: string, args: string[]): Promise<void> {
  const { flags } = flagsOf(args);
  const cfg = loadRuntimeConfig(home);
  await stop(home);
  disableAutostart(cfg);
  for (const s of ["agent-server", "t3", "api"] as ServiceName[]) rmSync(plistPath(home, cfg, s), { force: true });
  const link = join(process.env.AGENT_V_BIN_DIR || join(homedir(), ".local", "bin"), "agent-v");
  try { if (lstatSync(link).isSymbolicLink() && resolve(readlinkSync(link)).startsWith(REPO)) rmSync(link); } catch { /* not linked */ }
  if (flags.has("remove-runtime")) {
    rmSync(join(home, "runtime"), { recursive: true, force: true });
    if (!cfg.t3.home) rmSync(join(runtimePaths(home).t3Home, "runtime"), { recursive: true, force: true }); // never an adopted T3 home
    out("removed the downloaded runtime components (T3 Code binaries); `agent-v setup` reinstalls them");
  }
  out("\nAgent V's services, autostart entries and command link are removed.");
  out(`PRESERVED (nothing was deleted): ${home}`);
  out("  memory, tasks, projects, configuration, T3 conversations, logs and the Agent Server state.");
  out("To delete that data as well, do it yourself after checking it, e.g.:");
  out(`  mv "${home}" ~/.Trash/`);
}

/**
 * Prepare an interactive Claude Code session with Agent V connected (used by `agent-v claude` in bin/agent-v, which
 * then execs the real \`claude\`). Prints the settings file, MCP config and plugin directory, one per line.
 */
async function claudeSession(home: string): Promise<void> {
  const cfg = loadRuntimeConfig(home);
  process.env.AGENT_V_HOME = home; process.env.SUPERVISOR_HOME = home;
  const { loadConfig } = await import("../config.ts");
  const { projectForDir } = await import("../mcp/server.ts");
  const { prepareClaudeSession } = await import("./claude-session.ts");
  const project = projectForDir(loadConfig(), process.cwd());
  const s = prepareClaudeSession(home, cfg, process.cwd(), project?.path);
  if (!(await healthy(home, cfg, "agent-server"))) warn("agent-v: the Agent Server is not running; tasks cannot execute until `agent-v start`.");
  warn(project
    ? `agent-v: Claude Code with Agent V for project ${project.id}. The repository changes only through Agent V in this session; decisions stay in your terminal (agent-v approve/answer/accept).`
    : `agent-v: ${process.cwd()} is not a registered Agent V project. Register it first (agent-v project add <path> --kind personal --verify "<command>"), or Agent V cannot take tasks here.`);
  out(s.settingsFile); out(s.mcpFile); out(s.pluginDir);
}

const HELP = `agent-v — Agent V

Native folder memory (Linux and macOS)
  native --help        launch a coding client or configure workspace MCP tools
  native codex         open Codex here with native folder memory

Managed runtime (macOS background services; you can close the terminal once started)
  setup [--yes] [--token-file PATH] [--agent-server-port N] [--t3-port N] [--t3|--no-t3] [--api] [--autostart]
                       first-time configuration and installation of the pinned components (safe to repeat)
  start                start the background services, wait until they are ready, print the URL
  stop | restart       stop (graceful) or restart them; engineering work is journaled and never resumes on its own
  status               services, ports, autostart, URL   (status <task> shows a task)
  logs [service] [-f] [-n N]   service logs (agent-server, t3, api)
  open [--print]       open T3 Code in your browser (a one-time pairing link the first time on a browser)
  doctor               runtime and engine checks, including the 32-probe sandbox self-test
  autostart enable|disable|status   start the services at login (infrastructure only)
  uninstall [--remove-runtime]      remove services and autostart; your data is always kept

Claude Code
  claude [claude args…]  open the real Claude Code CLI here with Agent V connected (MCP tools, skill, enforced
                         sandbox and deny rules for this session); your own settings and plugins keep working

Engineering (unchanged engine commands; see 'agent-v help engine')
  project add · task new · run · status <task> · answer · approve · reject · patch · accept · changes · memory · learn
  orchestrate · ledger · …   Protected decisions (approve, answer, accept, classify, learn accept) stay in the CLI.

Data location: AGENT_V_HOME, else the location chosen at setup, else ~/.agent-v.`;

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "help" || cmd === "--help" || cmd === "-h" || !cmd) { out(HELP); return; }
    if (cmd === "setup") { await setup(rest); return; }
    const home = resolveRuntimeHome();
    switch (cmd) {
      case "start": await start(home); return;
      case "stop": await stop(home); return;
      case "restart": await stop(home); await start(home); return;
      case "status": await status(home); return;
      case "logs": logs(home, rest); return;
      case "open": await open(home, rest); return;
      case "doctor": await doctor(home); return;
      case "autostart": await autostart(home, rest); return;
      case "uninstall": await uninstall(home, rest); return;
      case "claude-session": await claudeSession(home); return;
      default: throw new RuntimeError(`unknown runtime command ${cmd}`);
    }
  } catch (e) {
    warn(`agent-v: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
