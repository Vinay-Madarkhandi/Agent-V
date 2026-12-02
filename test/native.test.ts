import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FolderMemory } from "../src/native/memory.ts";
import { NODE24_DIR, WARM_CACHE_HOME } from "./support/node24.ts";

const cli = resolve(import.meta.dirname, "../bin/agent-v");
let root: string, folder: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "av native ")));
  mkdirSync(join(root, ".codex"));
  folder = join(root, "project space");
  mkdirSync(folder);
  env = { PATH: NODE24_DIR + ":" + process.env.PATH, HOME: root, XDG_CACHE_HOME: WARM_CACHE_HOME, CODEX_HOME: join(root, ".codex"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function run(bin: string, args: string[], input?: string) {
  const result = spawnSync(bin, args, { cwd: folder, env, input, encoding: "utf8", timeout: 25000 });
  expect(result.status, result.stderr || result.error?.message).toBe(0);
  return result.stdout;
}
const native = (...args: string[]) => run(cli, ["native", ...args]);

describe("native companion", () => {
  it("rejects credential-bearing lessons and invalid status types without writing memory", () => {
    const memory = new FolderMemory(folder);
    expect(() => memory.propose("token=examplecredential12345", "observed")).toThrow(/credentials/);
    expect(() => memory.propose("A lesson", "password=examplecredential12345")).toThrow(/credentials/);
    expect(memory.context("", "candidate").total).toBe(0);
    expect(() => memory.context("", ["accepted"])).toThrow(/filters/);
  });
  it("serves negotiated MCP, writes candidates, and retrieves reviewed context across launches", () => {
    const req = (id: number, method: string, params = {}) => ({ jsonrpc: "2.0", id, method, params });
    const call = (id: number, name: string, args = {}) => req(id, "tools/call", { name, arguments: args });
    const replies = run(cli, ["native", "mcp"], [
      "null", "{", JSON.stringify(req(1, "initialize", { protocolVersion: "2025-03-26" })),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ...[req(2, "tools/list"), call(3, "propose_learning", { text: "Use pnpm", evidence: "lockfile" }),
        call(4, "folder_context"), call(5, "accept"), call(6, "propose_learning"), call(7, "propose_learning", { text: "x", evidence: "y", status: "accepted" })].map(x => JSON.stringify(x)),
    ].join("\n")).trim().split("\n").map(line => JSON.parse(line));
    expect(replies.map(r => r.id)).toEqual([null, null, 1, 2, 3, 4, 5, 6, 7]);
    expect(replies[2].result.protocolVersion).toBe("2025-03-26");
    expect(replies[3].result.tools.map((t: { name: string }) => t.name)).toEqual([
      "folder_context", "propose_learning", "memory_get", "memory_feedback", "checkpoint_session", "load_session", "finish_session", "seed_memory", "dream_memory", "memory_graph", "handoff_brief", "experience_profile", "memory_review",
    ]);
    const record = JSON.parse(replies[4].result.content[0].text);
    expect(record.status).toBe("candidate");
    expect(record.evaluation).toMatchObject({ decision: "stored", needsHumanReview: false });
    expect(JSON.parse(replies[5].result.content[0].text).entries).toEqual([]);
    expect(replies[6].error.code).toBe(-32602);
    expect(replies[7].result.isError).toBe(true);
    expect(replies[8].result.isError).toBe(true);
    native("accept", record.id);
    expect(JSON.parse(native("context", "accepted", "pnpm")).entries[0].id).toBe(record.id);
    const second = JSON.parse(native("propose", "Use npm", "old documentation"));
    native("reject", second.id);
    expect(JSON.parse(native("context", "rejected")).entries[0].id).toBe(second.id);
  });

  it("serializes concurrent writers, scopes external storage by canonical folder and refuses damaged memory", async () => {
    const storage = join(root, "my data");
    await Promise.all(Array.from({ length: 8 }, (_, i) => promisify(execFile)(cli, ["native", "--storage", storage, "propose", `Concurrent lesson ${i}`, "parallel test output"], { cwd: folder, env })));
    symlinkSync(folder, join(root, "alias"));
    const memory = new FolderMemory(join(root, "alias"), storage);
    expect(memory.context("", "candidate").total).toBe(8);
    expect(new FolderMemory(root, storage).context("", "candidate").total).toBe(0);
    const file = join(memory.directory, "native-memory.json");
    const broken = JSON.stringify({ version: 1, folder: memory.folder, entries: [null] });
    writeFileSync(file, broken);
    expect(() => memory.propose("Valid lesson after corruption", "test evidence")).toThrow(/format/);
    expect(readFileSync(file, "utf8")).toBe(broken);
  });

  it("loads and completes a saved session through the real MCP process and auto-dreams on next session", () => {
    const session = JSON.parse(native("checkpoint", JSON.stringify({ title: "Draft a report", summary: "Sources collected", nextSteps: ["Write findings"] })));
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "load_session", arguments: { sessionId: session.id } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "finish_session", arguments: { sessionId: session.id, expectedRevision: 1,
        summary: "Report delivered", evidence: "User reviewed the report", outcome: "success", lessons: [{ text: "Check primary sources", kind: "procedural" }] } } },
    ];
    const replies = run(cli, ["native", "mcp"], requests.map(r => JSON.stringify(r)).join("\n")).trim().split("\n").map(line => JSON.parse(line));
    expect(replies[0].result.instructions).toContain(session.id);
    expect(JSON.parse(replies[1].result.content[0].text).summary).toBe("Sources collected");
    expect(JSON.parse(replies[2].result.content[0].text).candidateIds).toHaveLength(2);
    expect(JSON.parse(native("context", "candidate")).total).toBe(2);
    expect(JSON.parse(native("context")).entries).toEqual([]);
    // Opening the next MCP session automatically consolidates the successful outcome without stoppage.
    const nextInit = JSON.parse(run(cli, ["native", "--folder", "auto", "mcp"], JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\n").trim());
    expect(nextInit.result.instructions).toContain("Check primary sources");
  });

  it("adds a workspace Antigravity definition and preserves unrelated configuration", () => {
    const file = join(folder, ".agents", "mcp_config.json");
    mkdirSync(dirname(file));
    writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: "other" } }, setting: 3 }));
    native("antigravity");
    native("antigravity");
    const result = JSON.parse(readFileSync(file, "utf8"));
    expect(result).toMatchObject({ setting: 3, mcpServers: { other: { command: "other" }, ...JSON.parse(native("config")).mcpServers } });
    expect(result.mcpServers.agent_v_native.args).toContain(folder);
    native("--storage", root, "antigravity");
    expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.agent_v_native.args).toContain(root);
    writeFileSync(file, JSON.stringify({ mcpServers: { agent_v_native: { command: "someone-else", args: [] } } }));
    const conflicting = readFileSync(file, "utf8");
    expect(() => native("antigravity")).toThrow();
    expect(readFileSync(file, "utf8")).toBe(conflicting);
  });

  it("supports one-command global setup, T3 Codex shadow sync, fenced instructions, personal memory, seed and bulk review", () => {
    const storage = join(root, "desktop-memory");
    const t3Provider = join(root, ".t3", "userdata", "providers", "antigravity", "instance1");
    const t3CodexShadow = join(root, ".t3", "userdata", "providers", "codex", "codex_1", "shadow");
    mkdirSync(t3Provider, { recursive: true });
    mkdirSync(t3CodexShadow, { recursive: true });
    mkdirSync(join(root, ".gemini"), { recursive: true });
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".gemini", "GEMINI.md"), "# Existing user rule\nKeep answers brief.\n");

    const setupOut = JSON.parse(native("--storage", storage, "setup", "all"));
    expect(setupOut.scope).toBe("user");
    expect(setupOut.folderMode).toBe("auto");
    expect(readFileSync(setupOut.configured.codex, "utf8")).toContain('"--folder","auto"');
    expect(setupOut.extraConfigured.codex).toEqual([join(t3CodexShadow, "config.toml")]);
    expect(readFileSync(join(t3CodexShadow, "config.toml"), "utf8")).toContain('"--folder","auto"');
    expect(readFileSync(join(t3CodexShadow, "AGENTS.md"), "utf8")).toContain("<!-- agent-v:native:start -->");
    expect(JSON.parse(readFileSync(setupOut.configured.claude, "utf8")).mcpServers.agent_v_native.args).toContain("auto");
    expect(setupOut.configured.antigravity).toBe(join(root, ".gemini", "config", "mcp_config.json"));
    expect(JSON.parse(readFileSync(setupOut.configured.antigravity, "utf8")).mcpServers.agent_v_native.args).toContain(storage);
    expect(setupOut.extraConfigured.antigravity).toEqual([
      join(root, ".gemini", "antigravity", "mcp_config.json"),
      join(t3Provider, "config", "mcp_config.json"),
    ]);
    for (const extraPath of setupOut.extraConfigured.antigravity) {
      expect(JSON.parse(readFileSync(extraPath, "utf8")).mcpServers.agent_v_native.args).toContain(storage);
    }

    // Re-running setup preserves existing user rules and stays idempotent.
    native("--storage", storage, "setup", "all");
    const geminiRules = readFileSync(join(root, ".gemini", "GEMINI.md"), "utf8");
    expect(geminiRules).toContain("# Existing user rule");
    expect(geminiRules.match(/agent-v:native:start/g)).toHaveLength(1);
    expect(readFileSync(join(root, ".codex", "AGENTS.md"), "utf8")).toContain("agent_v_native");
    expect(readFileSync(join(root, ".claude", "CLAUDE.md"), "utf8")).toContain("agent_v_native");

    const personal = JSON.parse(native("propose", "Keep summaries concise", "user preference", JSON.stringify({ scope: "user", kind: "procedural", priority: "important" })));
    native("accept", personal.id);
    const otherFolder = join(root, "second-project");
    mkdirSync(otherFolder);
    const recalled = JSON.parse(native("--folder", otherFolder, "context"));
    expect(recalled.userMemoryEnabled).toBe(true);
    expect(recalled.entries.map((e: { id: string }) => e.id)).toContain(personal.id);

    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "my-tool", scripts: { test: "vitest" } }));
    const seeded = JSON.parse(native("seed"));
    expect(seeded.seeded.length).toBeGreaterThanOrEqual(2);
    const review = JSON.parse(native("review", "accept-all"));
    expect(review.acceptedCount).toBeGreaterThanOrEqual(2);
  });

  describe("install lifecycle", () => {
    // PATH without any real codex/claude so detection depends only on the temp HOME.
    const bare = () => {
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      symlinkSync(join(NODE24_DIR, "node"), join(bin, "node"));
      return { ...env, PATH: bin + ":/usr/bin:/bin" };
    };
    const exec = (e: NodeJS.ProcessEnv, ...args: string[]) => {
      const r = spawnSync(cli, ["native", ...args], { cwd: folder, env: e, encoding: "utf8", timeout: 60000 });
      expect(r.status, r.stderr).toBe(0);
      return r;
    };
    const mcpFile = () => join(root, ".claude", ".claude.json");
    const settings = () => join(root, ".claude", "settings.json");

    it("setup all configures only clients that are present and reports the rest as skipped", () => {
      rmSync(join(root, ".codex"), { recursive: true });
      mkdirSync(join(root, ".claude"));
      const e = bare();
      const r = exec(e, "setup", "all");
      const out = JSON.parse(r.stdout);
      expect(Object.keys(out.configured)).toEqual(["claude"]);
      expect(out.skipped).toEqual({ codex: "not installed", antigravity: "not installed" });
      expect(r.stderr).toContain("native status");
      expect(r.stderr).toContain("export PATH=");
    });

    it("falls back to claude when nothing is detected", () => {
      rmSync(join(root, ".codex"), { recursive: true });
      const out = JSON.parse(exec(bare(), "setup", "all").stdout);
      expect(Object.keys(out.configured)).toEqual(["claude"]);
      expect(out.note).toMatch(/claude/);
    });

    it("round-trips setup and uninstall without disturbing foreign config", () => {
      const e = bare();
      mkdirSync(join(root, ".claude"));
      mkdirSync(join(root, ".gemini"));
      const foreign = { type: "command", command: "other-tool notify" };
      const settingsText = JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [foreign] }] } }, null, 2) + "\n";
      const mcpText = JSON.stringify({ numStartups: 3, mcpServers: { other: { command: "other", args: ["x"] } } }, null, 2) + "\n";
      const mdText = "# My rules\nBe brief.\n";
      writeFileSync(settings(), settingsText);
      writeFileSync(mcpFile(), mcpText);
      writeFileSync(join(root, ".claude", "CLAUDE.md"), mdText);
      writeFileSync(join(root, ".gemini", "GEMINI.md"), mdText);
      const toml = '# mine\n[mcp_servers.other]\ncommand = "other"\n\n[projects."/x"]\ntrust_level = "trusted"\n';
      writeFileSync(join(root, ".codex", "config.toml"), toml);
      writeFileSync(join(root, ".codex", "AGENTS.md"), mdText);

      exec(e, "setup", "all");
      expect(readFileSync(join(root, ".codex", "config.toml"), "utf8")).toContain("agent_v_native");
      const first = JSON.parse(exec(e, "uninstall").stdout);
      expect(first.removed.claude.hooks).toEqual([settings()]);
      expect(first.memoryStores.note).toMatch(/NOT deleted/);

      expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual(JSON.parse(settingsText));
      expect(JSON.parse(readFileSync(mcpFile(), "utf8"))).toEqual(JSON.parse(mcpText));
      expect(readFileSync(join(root, ".claude", "CLAUDE.md"), "utf8")).toBe(mdText);
      expect(readFileSync(join(root, ".gemini", "GEMINI.md"), "utf8")).toBe(mdText);
      expect(readFileSync(join(root, ".codex", "config.toml"), "utf8")).toBe(toml);
      expect(readFileSync(join(root, ".codex", "AGENTS.md"), "utf8")).toBe(mdText);
      expect(existsSync(join(root, ".gemini", "config", "mcp_config.json"))).toBe(false);

      const second = JSON.parse(exec(e, "uninstall").stdout);
      expect(second.removed.claude).toEqual({ mcp: [], instructions: [], hooks: [], shadowLinks: [] });
      expect(readFileSync(join(root, ".codex", "config.toml"), "utf8")).toBe(toml);
    });

    it("uninstall on a clean HOME is a no-op and keeps memory stores", () => {
      const e = bare();
      const memory = new FolderMemory(folder);
      memory.propose("Keep this", "test");
      const out = JSON.parse(exec(e, "uninstall", "all").stdout);
      expect(Object.values<any>(out.removed).every(v => Object.values<string[]>(v).every(a => a.length === 0))).toBe(true);
      expect(existsSync(join(folder, ".agent-v"))).toBe(true);
      expect(out.memoryStores.folder).toContain(join(folder, ".agent-v"));
    });

    it("removes only our T3 shadow symlinks and Codex sub-tables", () => {
      const e = bare();
      const shadow = join(root, ".t3", "userdata", "providers", "codex", "c1", "shadow");
      mkdirSync(shadow, { recursive: true });
      writeFileSync(join(shadow, "keep.txt"), "x");
      exec(e, "setup", "codex");
      expect(lstatSync(join(shadow, "config.toml")).isSymbolicLink()).toBe(true);
      const cfg = join(root, ".codex", "config.toml");
      writeFileSync(cfg, readFileSync(cfg, "utf8") + '\n[mcp_servers.agent_v_native.env]\nA = "1"\n\n[other]\nz = 1\n');
      const out = JSON.parse(exec(e, "uninstall", "codex").stdout);
      expect(out.removed.codex.shadowLinks).toEqual([join(shadow, "config.toml"), join(shadow, "AGENTS.md")]);
      expect(existsSync(join(shadow, "config.toml"))).toBe(false);
      expect(readFileSync(join(shadow, "keep.txt"), "utf8")).toBe("x");
      expect(readFileSync(cfg, "utf8")).toBe("[other]\nz = 1\n");
    });

    it("status is ok after setup and not ok after uninstall", () => {
      const e = bare();
      mkdirSync(join(root, ".claude"));
      expect(JSON.parse(exec(e, "status").stdout).ok).toBe(false);
      exec(e, "setup", "claude");
      const ok = JSON.parse(exec(e, "status").stdout);
      expect(ok.ok).toBe(true);
      expect(ok.clients.claude.user.hooks.events).toHaveLength(8);
      expect(ok.clients.claude.user.mcp).toEqual({ path: mcpFile(), registered: true });
      expect(ok.launcher.node).toMatch(/^v24/);
      expect(ok.selfTest.ok).toBe(true);
      expect(ok.folder.storeExists).toBe(false);
      expect(existsSync(join(folder, ".agent-v"))).toBe(false);
      exec(e, "uninstall", "claude");
      expect(JSON.parse(exec(e, "status").stdout).ok).toBe(false);
    });
  });

  it("exposes memory_graph, handoff_brief, and memory_review over MCP and CLI", () => {
    const req = (id: number, method: string, params = {}) => ({ jsonrpc: "2.0", id, method, params });
    const call = (id: number, name: string, args = {}) => req(id, "tools/call", { name, arguments: args });
    const first = JSON.parse(native("propose", "Always validate SQLite schemas before migration", "migration guide", JSON.stringify({
      kind: "procedural",
      category: "constraint",
      priority: "important",
      files: ["src/db.ts"],
    })));
    native("accept", first.id);

    const replies = run(cli, ["native", "mcp"], [
      JSON.stringify(req(1, "initialize", { protocolVersion: "2025-03-26" })),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify(call(2, "propose_learning", {
        text: "Never validate SQLite schemas before migration",
        evidence: "conflicting rule",
        kind: "procedural",
        category: "correction",
      })),
      JSON.stringify(call(3, "memory_graph", { query: "SQLite" })),
      JSON.stringify(call(4, "handoff_brief", { goal: "Update SQLite schema", files: ["src/db.ts"] })),
      JSON.stringify(call(5, "memory_review", {})),
    ].join("\n")).trim().split("\n").map(line => JSON.parse(line));

    const proposed = JSON.parse(replies[1].result.content[0].text);
    expect(proposed.evaluation.decision).toBe("contradiction_flagged");
    const graphRes = JSON.parse(replies[2].result.content[0].text);
    expect(graphRes.edgeCount).toBeGreaterThan(0);
    const briefRes = JSON.parse(replies[3].result.content[0].text);
    expect(briefRes.bindingRules.some((e: { id: string }) => e.id === first.id)).toBe(true);
    expect(briefRes.humanInvolvement.required).toBe(true);
    const reviewRes = JSON.parse(replies[4].result.content[0].text);
    expect(reviewRes.needsHumanReview.some((e: { id: string }) => e.id === proposed.id)).toBe(true);

    expect(JSON.parse(native("graph", JSON.stringify({ query: "SQLite" }))).edgeCount).toBeGreaterThan(0);
    expect(JSON.parse(native("handoff", "Update SQLite schema")).bindingRules.some((e: { id: string }) => e.id === first.id)).toBe(true);
  });

  it("resolves --folder auto to the enclosing git root while keeping worktrees isolated and updates reformatted Codex TOML", () => {
    const repo = join(root, "repo");
    const sub = join(repo, "packages", "web");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    const wt = join(root, "repo-wt");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), "gitdir: ../repo/.git/worktrees/repo-wt\n");

    const fromSub = spawnSync(cli, ["native", "--folder", "auto", "propose", "Share repo root memory", "subdir check"], { cwd: sub, env, encoding: "utf8", timeout: 25000 });
    expect(fromSub.status, fromSub.stderr).toBe(0);
    const ctxRoot = JSON.parse(spawnSync(cli, ["native", "--folder", "auto", "context", "candidate"], { cwd: repo, env, encoding: "utf8", timeout: 25000 }).stdout);
    expect(ctxRoot.folder).toBe(repo);
    expect(ctxRoot.total).toBe(1);

    const ctxWt = JSON.parse(spawnSync(cli, ["native", "--folder", "auto", "context", "candidate"], { cwd: wt, env, encoding: "utf8", timeout: 25000 }).stdout);
    expect(ctxWt.folder).toBe(wt);
    expect(ctxWt.total).toBe(0);

    mkdirSync(join(folder, ".codex"), { recursive: true });
    const tomlPath = join(folder, ".codex", "config.toml");
    writeFileSync(tomlPath, [
      "# custom header",
      "[mcp_servers.agent_v_native]",
      "startup_timeout_sec = 30",
      `command = ${JSON.stringify(cli)}`,
      `args = ["native", "--folder", ${JSON.stringify(folder)}, "mcp"]`,
      "",
    ].join("\n"));
    native("--storage", join(root, "reformatted-storage"), "codex-project");
    const updatedToml = readFileSync(tomlPath, "utf8");
    expect(updatedToml).toContain("startup_timeout_sec = 30");
    expect(updatedToml).toContain("reformatted-storage");
  });
});

const installed = (bin: string) => spawnSync("sh", ["-c", 'command -v "$1"', "sh", bin]).status === 0;
it.runIf(installed("codex"))("installed Codex parses launch overrides without a model", () => {
  const result = JSON.parse(native("--storage", join(root, "external space"), "codex", "mcp", "get", "agent_v_native", "--json"));
  expect(result.transport.args).toEqual(JSON.parse(native("--storage", join(root, "external space"), "config")).mcpServers.agent_v_native.args);
  mkdirSync(join(folder, ".codex"));
  const file = join(folder, ".codex", "config.toml");
  const original = '# preserve formatting\n[mcp_servers.other]\ncommand = "other"\n';
  writeFileSync(file, original);
  native("codex-project");
  native("codex-project");
  expect(readFileSync(file, "utf8").startsWith(original)).toBe(true);
  native("--storage", join(root, "updated storage"), "codex-project");
  expect(readFileSync(file, "utf8").startsWith(original)).toBe(true);
  writeFileSync(join(root, ".codex", "config.toml"), `[projects.${JSON.stringify(folder)}]\ntrust_level="trusted"\n`);
  const updated = JSON.parse(run("codex", ["mcp", "get", "agent_v_native", "--json"]));
  expect(updated.transport.args).toContain(folder);
  expect(updated.transport.args).toContain(join(root, "updated storage"));
});
it.runIf(installed("claude"))("installed Claude parses launch options and connects to the generated server", () => {
  expect(native("claude", "--version")).toMatch(/Claude Code/);
  const server = JSON.parse(native("config")).mcpServers.agent_v_native;
  run("claude", ["mcp", "add-json", "--scope", "local", "agent_v_native", JSON.stringify(server)]);
  expect(run("claude", ["mcp", "get", "agent_v_native"])).toContain("Connected");
});
