// Agent V runtime management (src/runtime): launchd definitions, T3 settings, ports, credential references, home
// resolution, autostart and a non-destructive uninstall. launchctl is replaced by a stub; real launchd behaviour is
// validated by the isolated installation (see docs/DEVELOPMENT.md).
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  REPO, checkTokenFile, defaultRuntimeConfig, disableAutostart, enableAutostart, label, plistPath, portFree, portOwner, recordHome,
  T3_LOG_FILTER, renderPlist, resolveRuntimeHome, saveRuntimeConfig, t3Settings, t3SettingsProblems, validateRuntimeConfig, writePlists, writeT3Settings, type RuntimeConfig,
} from "../src/runtime/runtime.ts";
import { main } from "../src/runtime/main.ts";

const ENV_KEYS = ["AGENT_V_HOME", "SUPERVISOR_HOME", "XDG_CONFIG_HOME", "AGENT_V_LAUNCH_AGENTS_DIR", "AGENT_V_LAUNCHCTL", "AGENT_V_BIN_DIR"] as const;
let saved: Record<string, string | undefined>;
let home: string;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  home = mkdtempSync(join(tmpdir(), "av-home-"));
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "av-xdg-"));
});
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const cfg = (over: Partial<RuntimeConfig> = {}): RuntimeConfig => ({ ...defaultRuntimeConfig(), t3: { ...defaultRuntimeConfig().t3, enabled: true }, node: process.execPath, uvx: "/usr/local/bin/uvx", instance: "unit", ...over });

describe("launchd service definitions", () => {
  it("are valid property lists that bind to loopback, restart only after a crash, stop gracefully and carry no secret", () => {
    const c = cfg({ api: { enabled: true, port: 18702 } });
    for (const s of ["agent-server", "t3", "api"] as const) {
      const f = join(home, `${s}.plist`);
      writeFileSync(f, renderPlist(home, c, s));
      expect(spawnSync("/usr/bin/plutil", ["-lint", f]).status).toBe(0);
      const text = renderPlist(home, c, s);
      expect(text).toContain(`<string>${label(c, s)}</string>`);
      expect(text).toMatch(/<key>SuccessfulExit<\/key><false\/>/);
      expect(text).toMatch(/<key>ExitTimeOut<\/key><integer>15<\/integer>/);
      expect(text).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|sk-ant|claude-oauth-token|session_api_key|secret_key/i);
    }
    expect(renderPlist(home, c, "t3")).toMatch(/<string>--host<\/string>\s*<string>127\.0\.0\.1<\/string>/);
    expect(renderPlist(home, c, "t3")).toMatch(/<key>PATH<\/key><string>\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/); // no provider CLIs for T3 itself
    expect(renderPlist(home, c, "t3")).toContain("<key>T3CODE_TELEMETRY_ENABLED</key><string>false</string>");
  });

  it("escapes paths so a data directory name cannot inject property-list markup", () => {
    const odd = join(home, "a&b<c>");
    const f = join(home, "odd.plist");
    writeFileSync(f, renderPlist(odd, cfg(), "agent-server"));
    expect(spawnSync("/usr/bin/plutil", ["-lint", f]).status).toBe(0);
    expect(spawnSync("/usr/bin/plutil", ["-extract", "ProgramArguments.2", "raw", f], { encoding: "utf8" }).stdout.trim()).toBe(join(odd, "agent-server"));
  });
});

describe("T3 log redaction", () => {
  it("removes the pairing token, link, app link and QR code from T3's output before it reaches the log", () => {
    const log = join(home, "t3.log");
    const banner = [
      "[10:00:00.000] INFO (#26): Migrations ran successfully",
      "Connection string: http://127.0.0.1:3794",
      "Token: ABCDEF123456",
      "Pairing URL: http://127.0.0.1:3794/pair#token=ABCDEF123456",
      "App link: t3code://pair?pairingUrl=http%3A%2F%2F127.0.0.1%3A3794%2Fpair%23token%3DABCDEF123456",
      "  █▀▀▀▀▀█ ▀▀▄▀█ ▀█ █▀▀▀▀▀█  ",
      "[10:00:01.000] INFO: listening",
    ].join("\n");
    const r = spawnSync("/bin/bash", ["-c", T3_LOG_FILTER, "agent-v-t3", "/usr/bin/printf", "%s\\n", banner], { env: { AGENT_V_LOG: log, LC_ALL: "en_US.UTF-8", PATH: "/usr/bin:/bin" } });
    expect(r.status).toBe(0);
    for (let i = 0; i < 50 && !(existsSync(log) && readFileSync(log, "utf8").includes("listening")); i++) spawnSync("/bin/sleep", ["0.1"]);
    const text = readFileSync(log, "utf8");
    expect(text).not.toContain("ABCDEF123456");
    expect(text).not.toMatch(/[█▀▄]/);
    expect(text).toContain("Token: <redacted>");
    expect(text).toContain("Migrations ran successfully");
    expect(text).toContain("listening");
  });
});

describe("runtime configuration", () => {
  it("rejects shared ports, privileged ports, bad instance names, unknown engines and relative paths", () => {
    expect(() => validateRuntimeConfig(cfg())).not.toThrow();
    expect(() => validateRuntimeConfig(cfg({ t3: { ...cfg().t3, port: 18630 } }))).toThrow(/share a port/);
    expect(() => validateRuntimeConfig(cfg({ agentServer: { port: 80 } }))).toThrow(/1024/);
    expect(() => validateRuntimeConfig(cfg({ instance: "../x" }))).toThrow(/instance/);
    expect(() => validateRuntimeConfig(cfg({ engine: "cloud" as RuntimeConfig["engine"] }))).toThrow(/engine/);
    expect(() => validateRuntimeConfig(cfg({ node: "node" }))).toThrow(/absolute/);
  });

  it("resolves the data location from AGENT_V_HOME, the legacy variable, the setup record, or the default; never an ambiguous one", () => {
    const recorded = join(home, "elsewhere");
    recordHome(recorded);
    expect(resolveRuntimeHome()).toBe(recorded);
    process.env.SUPERVISOR_HOME = "/tmp/legacy";
    expect(resolveRuntimeHome()).toBe("/tmp/legacy");
    process.env.AGENT_V_HOME = "/tmp/other";
    expect(() => resolveRuntimeHome()).toThrow(/different homes/);
  });
});

describe("adopting an existing T3 home", () => {
  it("runs T3 on the adopted home (its conversations and pairing) and refuses one the worker sandbox would not cover", () => {
    const adopted = join(homedir(), ".t3-adopted-test-never-created");
    const c = cfg({ t3: { ...cfg().t3, home: adopted, providerId: "engineeringSupervisor" } });
    expect(() => validateRuntimeConfig(c)).not.toThrow();
    const plist = renderPlist(home, c, "t3");
    expect(plist).toContain(`<key>T3CODE_HOME</key><string>${adopted}</string>`);
    expect(plist).toContain(`<string>${join(adopted, "runtime", "versions", c.t3.version, "t3")}</string>`);
    expect(existsSync(adopted)).toBe(false); // rendering creates nothing
    expect(() => validateRuntimeConfig(cfg({ t3: { ...cfg().t3, home: "/tmp/t3-outside-home" } }))).toThrow(/inside your home folder/);
    expect(() => validateRuntimeConfig(cfg({ t3: { ...cfg().t3, home: join(REPO, "t3") } }))).toThrow(/outside the Agent V source checkout|inside your home folder/);
  });
});

describe("T3 Code settings", () => {
  it("adds one provider without changing shared accounts, routing or preferences", () => {
    expect(defaultRuntimeConfig().t3.enabled).toBe(false);
    const existing = {
      theme: "dark", linkedEnvironmentsEnabled: true, enableAgentBrowserAccess: true,
      textGenerationModelSelection: { instanceId: "work", model: "custom" },
      providerInstances: { work: { driver: "codex" }, personal: { driver: "codex" }, ag: { driver: "antigravity" } },
    };
    const merged = t3Settings(home, cfg(), existing);
    const { agentV, ...others } = merged.providerInstances as Record<string, unknown>;
    expect(agentV).toMatchObject({ enabled: true, driver: "acpRegistry" });
    expect({ ...merged, providerInstances: others }).toEqual(existing);
    expect(t3Settings(home, cfg(), merged)).toEqual(merged);
    expect(t3SettingsProblems(merged, "agentV")).toEqual([]);
    expect(() => t3Settings(home, cfg({ t3: { ...cfg().t3, providerId: "work" } }), existing)).toThrow(/occupied/);
  });

  it("leaves a conflicting account and malformed settings byte-for-byte intact", () => {
    const dir = join(home, "t3", "userdata");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "settings.json");
    for (const original of ['{"providerInstances":{"agentV":{"driver":"codex","enabled":true}}}', 'null', '[]', '{']) {
      writeFileSync(file, original);
      expect(() => writeT3Settings(home, cfg())).toThrow();
      expect(readFileSync(file, "utf8")).toBe(original);
    }
  });

  it("updates this home's own provider while preserving metadata and every other account", () => {
    const original = t3Settings(home, cfg(), { providerInstances: { personal: { driver: "codex" } } });
    const providers = original.providerInstances as Record<string, Record<string, unknown>>;
    providers.agentV.customMetadata = "preserved";
    const updated = t3Settings(home, cfg({ node: "/new/node", api: { enabled: true, port: 18702 } }), original);
    expect(updated.providerInstances).toMatchObject({ personal: { driver: "codex" }, agentV: { customMetadata: "preserved", config: { commandPath: "/new/node" } } });
    expect(() => t3Settings(join(home, "different-home"), cfg(), original)).toThrow(/occupied/);
    expect(t3SettingsProblems(null as never, "agentV")).toEqual(["T3 settings must be an object"]);
  });

  it("launch the zero-quota demo engine only when the installation is configured for it", () => {
    const live = JSON.stringify(t3Settings(home, cfg()));
    const demo = JSON.stringify(t3Settings(home, cfg({ engine: "demo" })));
    expect(live).toContain(join(REPO, "src", "cli.ts")); expect(live).not.toContain("demo-acp");
    expect(demo).toContain("demo-acp.ts"); expect(demo).toContain("AGENT_V_DEMO_HOME");
  });
});

describe("ports and credential references", () => {
  it("detects a port held by another program and names it", async () => {
    const srv = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const port = (srv.address() as { port: number }).port;
    try {
      expect(await portFree(port)).toBe(false);
      expect(portOwner(port)?.pid).toBe(process.pid);
    } finally { srv.close(); }
  });

  it("checks a credential file by metadata only: missing, symlinked or group-readable files are refused", () => {
    const f = join(home, "token");
    expect(checkTokenFile(f)).toMatch(/does not exist/);
    writeFileSync(f, "x"); chmodSync(f, 0o644);
    expect(checkTokenFile(f)).toMatch(/chmod 600/);
    chmodSync(f, 0o000); // unreadable even to us: accepted, because it is never opened
    expect(checkTokenFile(f)).toBeUndefined();
    const l = join(home, "link"); symlinkSync(f, l);
    expect(checkTokenFile(l)).toMatch(/symbolic link/);
    expect(checkTokenFile("relative/token")).toMatch(/absolute/);
  });
});

describe("autostart and uninstall", () => {
  const stubLaunchctl = () => {
    const stub = join(home, "launchctl-stub.sh");
    writeFileSync(stub, "#!/bin/sh\nexit 113\n", { mode: 0o755 }); // every job reads as "not loaded"
    process.env.AGENT_V_LAUNCHCTL = stub;
  };

  it("autostart installs exactly this installation's LaunchAgents and removes only those", () => {
    const agents = mkdtempSync(join(tmpdir(), "av-agents-"));
    process.env.AGENT_V_LAUNCH_AGENTS_DIR = agents;
    writeFileSync(join(agents, "com.example.other.plist"), "unrelated");
    const c = cfg();
    const files = enableAutostart(home, c);
    expect(files.map((f) => f.slice(agents.length + 1)).sort()).toEqual([`${label(c, "agent-server")}.plist`, `${label(c, "t3")}.plist`]);
    expect(readFileSync(files[0], "utf8")).toBe(readFileSync(plistPath(home, c, "agent-server"), "utf8"));
    disableAutostart(c);
    expect(existsSync(files[0])).toBe(false);
    expect(readFileSync(join(agents, "com.example.other.plist"), "utf8")).toBe("unrelated");
  });

  it("uninstall removes services, autostart and the command link but never the engineer's data", async () => {
    stubLaunchctl();
    process.env.AGENT_V_HOME = home;
    process.env.AGENT_V_LAUNCH_AGENTS_DIR = mkdtempSync(join(tmpdir(), "av-agents-"));
    process.env.AGENT_V_BIN_DIR = mkdtempSync(join(tmpdir(), "av-bin-"));
    symlinkSync(join(REPO, "bin", "agent-v"), join(process.env.AGENT_V_BIN_DIR, "agent-v"));
    const c = cfg({ autostart: true });
    saveRuntimeConfig(home, c);
    writePlists(home, c);
    enableAutostart(home, c);
    const data = { memory: join(home, "memory", "user", "m1.md"), task: join(home, "tasks", "t-1", "journal.jsonl"), t3: join(home, "t3", "userdata", "statev2.sqlite") };
    for (const f of Object.values(data)) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "keep"); }
    await main(["uninstall"]);
    for (const f of Object.values(data)) expect(readFileSync(f, "utf8")).toBe("keep");
    expect(existsSync(plistPath(home, c, "t3"))).toBe(false);
    expect(existsSync(join(process.env.AGENT_V_LAUNCH_AGENTS_DIR, `${label(c, "t3")}.plist`))).toBe(false);
    expect(existsSync(join(process.env.AGENT_V_BIN_DIR, "agent-v"))).toBe(false);
    expect(existsSync(join(home, "runtime.json"))).toBe(true);
  });
});
