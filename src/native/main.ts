import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJson, writeJson } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { serveTools } from "../mcp/stdio.ts";
import { FolderMemory } from "./memory.ts";
import { registerCodexProject } from "./codex-project.ts";
import { isNativeServer, launcher } from "./server.ts";
import { guidance, memoryTools } from "./tools.ts";

const usage = `agent-v native [--folder DIR] [--storage DIR] COMMAND
  codex | claude [client arguments...]     Launch the client in this folder
  antigravity                              Register workspace MCP configuration
  codex-project                            Create trusted-project MCP configuration
  config [JSON-FILE]                       Print or merge an MCP server definition
  mcp                                      Serve native memory on stdin/stdout
  context [accepted|candidate|rejected] [query] [offset]
  propose TEXT EVIDENCE | accept ID | reject ID`;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function main(args: string[]) {
  let folder = process.cwd(), storage = process.env.AGENT_V_NATIVE_STORAGE;
  while (args[0] === "--folder" || args[0] === "--storage") {
    const option = args.shift(), value = args.shift();
    if (!value) throw new Error("expected directory for " + option);
    if (option === "--folder") folder = value;
    else storage = value;
  }
  const action = args.shift();
  if (!action || ["help", "--help", "-h"].includes(action)) return console.log(usage);
  const memory = new FolderMemory(folder, storage);
  const server = { command: launcher, args: ["native", "--folder", memory.folder,
    ...(storage ? ["--storage", resolve(storage)] : []), "mcp"] };
  const id = "agent_v_native";
  const config = { mcpServers: { [id]: server } };
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  switch (action) {
    case "mcp": return serveTools(memoryTools(memory), id, guidance);
    case "context": return print(memory.context(args[1], args[0], Number(args[2] ?? 0)));
    case "propose": return print(memory.propose(args[0], args[1]));
    case "accept": case "reject": return print(memory.decide(args[0], action === "accept" ? "accepted" : "rejected"));
    case "antigravity": case "config": {
      if (action === "config" && !args.length) return print(config);
      const path = action === "antigravity" ? join(memory.folder, ".agents", "mcp_config.json") : resolve(args[0]);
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
      return console.log(path);
    }
    case "codex-project": return console.log(registerCodexProject(memory.folder, id, server));
    case "codex": case "claude": {
      const optionArgs = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
      if (action === "codex" && optionArgs.some(arg => arg === "--cd" || arg.startsWith("--cd=") || arg.startsWith("-C"))) {
        throw new Error("use agent-v native --folder DIR codex so the client and memory open the same folder");
      }
      const options = action === "codex"
        ? ["-c", `mcp_servers.${id}.command=${JSON.stringify(server.command)}`, "-c", `mcp_servers.${id}.args=${JSON.stringify(server.args)}`]
        : ["--mcp-config", JSON.stringify(config), "--append-system-prompt", guidance];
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
