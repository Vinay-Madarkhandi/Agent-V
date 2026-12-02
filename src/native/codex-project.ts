import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { isNativeServer } from "./server.ts";

// Parse existing TOML before appending. Keep the original text, including comments and formatting.
const parseToml = `
import json, sys
try:
    import tomllib
except ImportError:
    import tomli as tomllib
servers = tomllib.loads(sys.stdin.read()).get("mcp_servers", {})
if not isinstance(servers, dict):
    sys.exit(1)
print(json.dumps(servers.get(sys.argv[1]), default=str))
`;

const probeScript = "try:\n import tomllib\nexcept ImportError:\n import tomli";
let pythonChoice: string | null | undefined;

/** First interpreter that can import tomllib (3.11+) or tomli; null when none. AGENT_V_PYTHON=none forces null. Cached per process. */
function tomlPython(): string | null {
  if (pythonChoice !== undefined) return pythonChoice;
  pythonChoice = null;
  if (process.env.AGENT_V_PYTHON === "none") return pythonChoice;
  for (const py of ["python3.13", "python3.12", "python3.11", "python3"]) {
    const r = spawnSync(py, ["-I", "-c", probeScript], { encoding: "utf8" });
    if (r.status === 0) { pythonChoice = py; break; }
  }
  return pythonChoice;
}

function serverHeaderRe(id: string): RegExp {
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:${escapedId}|"${escapedId}"|'${escapedId}')\\s*\\]\\s*(?:#.*)?$`);
}

function replaceTomlServerSection(original: string, id: string, server: { command: string; args: string[] }): string | undefined {
  const lines = original.split(/\r?\n/);
  const headerRe = serverHeaderRe(id);
  const anyTableRe = /^\s*\[.*\]\s*(?:#.*)?$/;
  const start = lines.findIndex(line => headerRe.test(line));
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (anyTableRe.test(lines[i])) {
      end = i;
      break;
    }
  }
  const section = lines.slice(start, end);
  const cmdLine = `command = ${JSON.stringify(server.command)}`;
  const argsLine = `args = ${JSON.stringify(server.args)}`;
  let replacedCmd = false;
  let replacedArgs = false;
  const updatedSection: string[] = [];
  for (let i = 0; i < section.length; i++) {
    const line = section[i];
    if (!replacedCmd && /^\s*command\s*=/.test(line)) {
      updatedSection.push(cmdLine);
      replacedCmd = true;
      continue;
    }
    if (!replacedArgs && /^\s*args\s*=/.test(line)) {
      updatedSection.push(argsLine);
      replacedArgs = true;
      // Consume multi-line array continuation if args spans lines.
      let depth = (line.match(/\[/g)?.length ?? 0) - (line.match(/\]/g)?.length ?? 0);
      while (depth > 0 && i + 1 < section.length) {
        i++;
        depth += (section[i].match(/\[/g)?.length ?? 0) - (section[i].match(/\]/g)?.length ?? 0);
      }
      continue;
    }
    updatedSection.push(line);
  }
  if (!replacedCmd) updatedSection.splice(1, 0, cmdLine);
  if (!replacedArgs) updatedSection.splice(replacedCmd ? 2 : 2, 0, argsLine);
  return [...lines.slice(0, start), ...updatedSection, ...lines.slice(end)].join("\n");
}

const manualMessage = (block: string) => `could not validate TOML with Python 3.11+ (or tomli); inspect the file and merge this table manually:\n${block}`;

/** Line-based edit for hosts without a TOML-capable Python. Refuses files with multi-line strings, where line scanning is unsafe. */
function registerWithoutPython(original: string, id: string, server: { command: string; args: string[] }, block: string): string {
  if (original.includes("'''") || original.includes('"""')) throw new Error(manualMessage(block));
  const headerRe = serverHeaderRe(id);
  const lines = original.split(/\r?\n/);
  const start = lines.findIndex(line => headerRe.test(line));
  if (start < 0) return original + (original.endsWith("\n") ? "\n" : "\n\n") + block;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^\s*\[.*\]\s*(?:#.*)?$/.test(lines[i])) { end = i; break; }
  const body = lines.slice(start + 1, end).join("\n");
  if (!/^\s*command\s*=/m.test(body) || !/["']mcp["']/.test(body) || !/--folder/.test(body)) throw new Error("Codex MCP server name already in use");
  const updated = replaceTomlServerSection(original, id, server);
  if (!updated) throw new Error("Agent V's project table could not be located; update its command and args manually");
  return updated;
}

export function registerCodexToml(file: string, id: string, server: { command: string; args: string[] }): string {
  const block = `[mcp_servers.${id}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n`;
  return withFileLock(file + ".agent-v.lock", "configure Codex project", () => {
    const original = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (original === block) return file;
    if (original.trim()) {
      const py = tomlPython();
      if (!py) {
        const updated = registerWithoutPython(original, id, server, block);
        if (updated === original) return file;
        if (existsSync(file) && !lstatSync(file).isFile()) throw new Error("expected a regular project config file");
        atomicWrite(file, updated);
        return file;
      }
      const parse = (input: string) => {
        const r = spawnSync(py, ["-I", "-c", parseToml, id], { input, encoding: "utf8" });
        if (r.status !== 0) throw new Error(manualMessage(block));
        return JSON.parse(r.stdout);
      };
      const entry = parse(original);
      if (entry !== null) {
        if (entry?.command === server.command && JSON.stringify(entry.args) === JSON.stringify(server.args)) return file;
        if (!isNativeServer(entry)) throw new Error("Codex MCP server name already in use");
        const updated = replaceTomlServerSection(original, id, server);
        if (!updated) throw new Error("Agent V's project table could not be located; update its command and args manually");
        const checked = parse(updated);
        if (checked?.command !== server.command || JSON.stringify(checked.args) !== JSON.stringify(server.args)) throw new Error("could not validate the updated Agent V table");
        if (!lstatSync(file).isFile()) throw new Error("expected a regular project config file");
        atomicWrite(file, updated);
        return file;
      }
      parse(original + "\n" + block);
    }
    if (existsSync(file) && !lstatSync(file).isFile()) throw new Error("expected a regular project config file");
    atomicWrite(file, original ? original + "\n" + block : block);
    return file;
  });
}

export function registerCodexProject(folder: string, id: string, server: { command: string; args: string[] }): string {
  return registerCodexToml(join(folder, ".codex", "config.toml"), id, server);
}
