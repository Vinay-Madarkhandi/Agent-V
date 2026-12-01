import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";

// Parse existing TOML before appending. Keep the original text, including comments and formatting.
const parseToml = `
import json, sys, tomllib
servers = tomllib.loads(sys.stdin.read()).get("mcp_servers", {})
if not isinstance(servers, dict):
    sys.exit(1)
print(json.dumps(servers.get(sys.argv[1]), default=str))
`;

export function registerCodexProject(folder: string, id: string, server: { command: string; args: string[] }): string {
  const file = join(folder, ".codex", "config.toml");
  const block = `[mcp_servers.${id}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n`;
  return withFileLock(file + ".agent-v.lock", "configure Codex project", () => {
    const original = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (original === block) return file;
    if (original.trim()) {
      const parse = (input: string) => {
        const r = spawnSync("python3", ["-I", "-c", parseToml, id], { input, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`could not validate TOML with Python 3.11+; inspect the file and merge this table manually:\n${block}`);
        return JSON.parse(r.stdout);
      };
      const entry = parse(original);
      if (entry !== null) {
        if (entry?.command === server.command && JSON.stringify(entry.args) === JSON.stringify(server.args)) return file;
        throw new Error("Codex MCP server name already in use");
      }
      parse(original + "\n" + block);
    }
    if (existsSync(file) && !lstatSync(file).isFile()) throw new Error("expected a regular project config file");
    atomicWrite(file, original ? original + "\n" + block : block);
    return file;
  });
}
