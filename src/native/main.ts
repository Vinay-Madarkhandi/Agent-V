import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJson, writeJson } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { serveTools } from "../mcp/stdio.ts";
import { FolderMemory } from "./memory.ts";
import { registerCodexProject, registerCodexToml } from "./codex-project.ts";
import { isNativeServer, launcher } from "./server.ts";
import { memoryTools, startupGuidance } from "./tools.ts";
import type { ProposalOptions } from "./model.ts";

const usage = `agent-v native [--folder DIR|auto] [--storage DIR] [--user-memory DIR|--no-user-memory] COMMAND
  setup [claude|codex|antigravity|all] [--workspace]  Plug into clients (global by default)
  codex | claude [client arguments...]                Launch the client in this folder
  antigravity | codex-project                         Register workspace MCP configuration
  config [JSON-FILE]                                  Print or merge an MCP server definition
  mcp [--no-auto-dream]                               Serve native memory on stdin/stdout
  seed | dream | review [accept-all|dream]            Onboard, consolidate, or bulk review
  context [STATUS] [query] [offset]
  graph [OPTIONS_JSON] | handoff GOAL [OPTIONS_JSON]
  propose TEXT EVIDENCE [OPTIONS_JSON] | accept ID | reject ID
  show ID | invalidate ID REASON | feedback ID useful|unhelpful|contradicted EVIDENCE
  checkpoint JSON | session ID | finish JSON`;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeJsonMcp(path: string, id: string, server: { command: string; args: string[] }): string {
  withFileLock(path + ".agent-v.lock", "configure folder MCP", () => {
    const existing = existsSync(path) ? readJson<unknown>(path) : {};
    if (!object(existing) || ("mcpServers" in existing && !object(existing.mcpServers))) throw new Error("invalid MCP config");
    const servers = existing.mcpServers as Record<string, unknown> | undefined;
    if (servers && Object.hasOwn(servers, id)) {
      if (isDeepStrictEqual(servers[id], server)) return;
      if (!isNativeServer(servers[id])) throw new Error("MCP server name already in use");
    }
    const previous = servers?.[id];
    writeJson(path, { ...existing, mcpServers: { ...servers, [id]: { ...(isNativeServer(previous) ? previous : {}), ...server } } });
  });
  return path;
}

async function main(args: string[]) {
  let folder = process.cwd(), storage = process.env.AGENT_V_NATIVE_STORAGE, userMemory = process.env.AGENT_V_USER_MEMORY;
  let noUserMemory = false, noAutoDream = false, workspace = false;
  while (args[0]?.startsWith("--")) {
    const option = args.shift()!;
    if (option === "--no-user-memory") { noUserMemory = true; userMemory = undefined; continue; }
    if (option === "--no-auto-dream") { noAutoDream = true; continue; }
    if (option === "--workspace") { workspace = true; continue; }
    if (option === "--folder" || option === "--storage" || option === "--user-memory") {
      const value = args.shift();
      if (!value) throw new Error("expected directory for " + option);
      if (option === "--folder") folder = value === "auto" ? process.cwd() : value;
      else if (option === "--storage") storage = value;
      else userMemory = value;
      continue;
    }
    args.unshift(option);
    break;
  }
  const action = args.shift();
  if (!action || ["help", "--help", "-h"].includes(action)) return console.log(usage);

  const defaultUserMemory = join(homedir(), ".agent-v", "native", "user-memory");
  const probeMemory = new FolderMemory(folder, storage);
  const resolvedUserMemory = noUserMemory ? undefined : (userMemory ?? (resolve(defaultUserMemory) === probeMemory.directory ? undefined : defaultUserMemory));
  const memory = resolvedUserMemory ? new FolderMemory(folder, storage, resolvedUserMemory) : probeMemory;

  const id = "agent_v_native";
  const makeServer = (folderArg: string) => ({
    command: launcher,
    args: [
      "native",
      "--folder",
      folderArg,
      ...(storage ? ["--storage", resolve(storage)] : []),
      ...(noUserMemory ? ["--no-user-memory"] : (resolvedUserMemory ? ["--user-memory", resolve(resolvedUserMemory)] : [])),
      "mcp",
    ],
  });
  const server = makeServer(memory.folder);
  const config = { mcpServers: { [id]: server } };
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

  switch (action) {
    case "mcp": {
      if (!noAutoDream && !args.includes("--no-auto-dream")) memory.dream({ onlyIfExists: true });
      return serveTools(memoryTools(memory), id, startupGuidance(memory));
    }
    case "seed": return print(memory.seed());
    case "dream": return print(memory.dream());
    case "review": {
      const sub = args[0];
      if (sub === "dream") return print(memory.dream());
      if (sub === "accept-all") {
        const accepted: unknown[] = [], skipped: { id: string; reason: string }[] = [];
        for (const c of memory.review().candidates) {
          try { accepted.push(memory.decide(c.id, "accepted")); }
          catch (e) { skipped.push({ id: c.id, reason: (e as Error).message }); }
        }
        return print({ acceptedCount: accepted.length, skipped });
      }
      return print(memory.review());
    }
    case "context": return print(memory.context(args[1], args[0], Number(args[2] ?? 0)));
    case "graph": return print(memory.graph(args[0] ? JSON.parse(args[0]) : {}));
    case "handoff": return print(memory.handoffBrief({ ...(args[1] ? JSON.parse(args[1]) : {}), goal: args[0] }));
    case "propose": return print(memory.propose(args[0], args[1], args[2] ? JSON.parse(args[2]) as ProposalOptions : {}));
    case "show": return print(memory.get(args[0]));
    case "invalidate": return print(memory.invalidate(args[0], args[1]));
    case "feedback": return print(memory.feedback(args[0], args[1], args[2]));
    case "checkpoint": return print(memory.checkpoint(JSON.parse(args[0])));
    case "session": return print(memory.session(args[0]));
    case "finish": return print(memory.finish(JSON.parse(args[0])));
    case "accept": case "reject": return print(memory.decide(args[0], action === "accept" ? "accepted" : "rejected"));
    case "setup": {
      const rest = args.filter(a => a !== "--workspace");
      if (args.includes("--workspace")) workspace = true;
      const target = rest[0] ?? "all";
      if (!["all", "claude", "codex", "antigravity"].includes(target)) throw new Error("setup target must be claude, codex, antigravity, or all");
      const setupServer = makeServer(workspace ? memory.folder : "auto");
      const targets = target === "all" ? ["codex", "claude", "antigravity"] : [target];
      const configured: Record<string, string> = {};
      const extraConfigured: Record<string, string[]> = {};
      for (const client of targets) {
        if (client === "codex") {
          const codexPath = workspace
            ? join(memory.folder, ".codex", "config.toml")
            : join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
          configured.codex = registerCodexToml(codexPath, id, setupServer);
        } else if (client === "claude") {
          const claudePath = workspace
            ? join(memory.folder, ".mcp.json")
            : (process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(homedir(), ".claude.json"));
          configured.claude = mergeJsonMcp(claudePath, id, setupServer);
        } else {
          if (workspace) {
            configured.antigravity = mergeJsonMcp(join(memory.folder, ".agents", "mcp_config.json"), id, setupServer);
          } else {
            const geminiHome = process.env.GEMINI_HOME;
            const primary = join(geminiHome || join(homedir(), ".gemini"), "config", "mcp_config.json");
            configured.antigravity = mergeJsonMcp(primary, id, setupServer);
            if (!geminiHome) {
              const extras = [join(homedir(), ".gemini", "antigravity", "mcp_config.json")];
              const t3Agy = join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "providers", "antigravity");
              if (existsSync(t3Agy)) {
                for (const entry of readdirSync(t3Agy, { withFileTypes: true })) {
                  if (entry.isDirectory()) extras.push(join(t3Agy, entry.name, "config", "mcp_config.json"));
                }
              }
              extraConfigured.antigravity = extras.map(extra => mergeJsonMcp(extra, id, setupServer));
            }
          }
        }
      }
      return print({ scope: workspace ? "workspace" : "user", folderMode: workspace ? memory.folder : "auto",
        storage: storage ? resolve(storage) : "folder .agent-v", userMemory: resolvedUserMemory ? resolve(resolvedUserMemory) : null, configured,
        ...(Object.keys(extraConfigured).length ? { extraConfigured } : {}) });
    }
    case "antigravity": case "config": {
      if (action === "config" && !args.length) return print(config);
      const path = action === "antigravity" ? join(memory.folder, ".agents", "mcp_config.json") : resolve(args[0]);
      return console.log(mergeJsonMcp(path, id, server));
    }
    case "codex-project": return console.log(registerCodexProject(memory.folder, id, server));
    case "codex": case "claude": {
      const optionArgs = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
      if (action === "codex" && optionArgs.some(arg => arg === "--cd" || arg.startsWith("--cd=") || arg.startsWith("-C"))) {
        throw new Error("use agent-v native --folder DIR codex so the client and memory open the same folder");
      }
      const options = action === "codex"
        ? ["-c", `mcp_servers.${id}.command=${JSON.stringify(server.command)}`, "-c", `mcp_servers.${id}.args=${JSON.stringify(server.args)}`]
        : ["--mcp-config", JSON.stringify(config), "--append-system-prompt", startupGuidance(memory)];
      process.chdir(memory.folder);
      // exec preserves terminal job control. All client arguments are positional shell parameters.
      process.execve!("/bin/sh", ["sh", "-c", 'exec "$@"', "agent-v", action, ...options, ...args], process.env as Record<string, string>);
      return;
    }
    default: throw new Error(usage);
  }
}
try { await main(process.argv.slice(2)); }
catch (error) { console.error((error as Error).message); process.exitCode = 1; }
