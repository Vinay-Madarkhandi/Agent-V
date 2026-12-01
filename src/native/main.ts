import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJson, writeJson } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { serveTools } from "../mcp/stdio.ts";
import { FolderMemory } from "./memory.ts";
import { registerCodexProject } from "./codex-project.ts";
import { isNativeServer, launcher } from "./server.ts";
import { memoryTools, startupGuidance } from "./tools.ts";
import type { ProposalOptions } from "./model.ts";

const usage = `agent-v native [--folder DIR] [--storage DIR] [--user-memory DIR] COMMAND
  codex | claude [client arguments...]     Launch the client in this folder
  antigravity                              Register workspace MCP configuration
  codex-project                            Create trusted-project MCP configuration
  config [JSON-FILE]                       Print or merge an MCP server definition
  mcp                                      Serve native memory on stdin/stdout
  context [STATUS] [query] [offset]
  propose TEXT EVIDENCE [OPTIONS_JSON] | accept ID | reject ID
  show ID | invalidate ID REASON | feedback ID useful|unhelpful|contradicted EVIDENCE
  checkpoint JSON | session ID | finish JSON`;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function main(args: string[]) {
  let folder = process.cwd(), storage = process.env.AGENT_V_NATIVE_STORAGE, userMemory = process.env.AGENT_V_USER_MEMORY;
  while (args[0] === "--folder" || args[0] === "--storage" || args[0] === "--user-memory") {
    const option = args.shift(), value = args.shift();
    if (!value) throw new Error("expected directory for " + option);
    if (option === "--folder") folder = value;
    else if (option === "--storage") storage = value;
    else userMemory = value;
  }
  const action = args.shift();
  if (!action || ["help", "--help", "-h"].includes(action)) return console.log(usage);
  const memory = new FolderMemory(folder, storage, userMemory);
  const server = { command: launcher, args: ["native", "--folder", memory.folder,
    ...(storage ? ["--storage", resolve(storage)] : []), ...(userMemory ? ["--user-memory", resolve(userMemory)] : []), "mcp"] };
  const id = "agent_v_native";
  const config = { mcpServers: { [id]: server } };
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  switch (action) {
    case "mcp": return serveTools(memoryTools(memory), id, startupGuidance(memory));
    case "context": return print(memory.context(args[1], args[0], Number(args[2] ?? 0)));
    case "propose": return print(memory.propose(args[0], args[1], args[2] ? JSON.parse(args[2]) as ProposalOptions : {}));
    case "show": return print(memory.get(args[0]));
    case "invalidate": return print(memory.invalidate(args[0], args[1]));
    case "feedback": return print(memory.feedback(args[0], args[1], args[2]));
    case "checkpoint": return print(memory.checkpoint(JSON.parse(args[0])));
    case "session": return print(memory.session(args[0]));
    case "finish": return print(memory.finish(JSON.parse(args[0])));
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
