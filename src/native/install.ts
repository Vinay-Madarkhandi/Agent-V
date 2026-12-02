import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, unlinkSync, accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { atomicWrite, readJson, writeJson } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { launcher } from "./server.ts";

export const START_MARKER = "<!-- agent-v:native:start -->";
export const END_MARKER = "<!-- agent-v:native:end -->";
export const SERVER_ID = "agent_v_native";
export type Client = "claude" | "codex" | "antigravity";
export const CLIENTS: Client[] = ["claude", "codex", "antigravity"];

export const HOOK_EVENTS: { event: string; matcher?: string; timeout: number; async?: boolean }[] = [
  { event: "SessionStart", timeout: 15 },
  { event: "UserPromptSubmit", timeout: 10 },
  { event: "PreToolUse", matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit", timeout: 5 },
  { event: "PostToolUse", matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit", timeout: 10, async: true },
  { event: "PostToolUseFailure", matcher: "Bash", timeout: 10, async: true },
  { event: "Stop", timeout: 15, async: true },
  { event: "PreCompact", timeout: 15 },
  { event: "SessionEnd", timeout: 30 },
];

export const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const shellQuote = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/** Our hook commands start with this checkout's launcher (shell-quoted or not), carry the `native` subcommand and end in `hook`. */
export const isOurHook = (hook: unknown) => {
  if (!object(hook) || typeof hook.command !== "string") return false;
  const command = hook.command;
  const launched = [launcher, shellQuote(launcher)].some(l => command.startsWith(l + " "));
  return launched && command.includes(" native ") && command.endsWith(" hook");
};

/** Any native server definition we could have generated (any checkout), so uninstall still works after a repo move. */
const looksNative = (v: unknown) => object(v) && Array.isArray(v.args) && v.args.every(a => typeof a === "string") &&
  v.args.at(-1) === "mcp" && v.args.includes("--folder") && (v.args.includes("native") || v.args.includes("--no-warnings"));

export function onPath(bin: string): boolean {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, bin), constants.X_OK); return true; } catch { /* keep looking */ }
  }
  return false;
}

export function t3Root(): string {
  return join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "providers");
}

export function clientHomes() {
  return {
    claudeDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    codexHome: process.env.CODEX_HOME || join(homedir(), ".codex"),
  };
}

export function detectClients(): Record<Client, boolean> {
  const { claudeDir, codexHome } = clientHomes();
  const t3 = t3Root();
  return {
    claude: existsSync(claudeDir) || onPath("claude"),
    codex: existsSync(codexHome) || onPath("codex") || existsSync(join(t3, "codex")),
    antigravity: existsSync(process.env.GEMINI_HOME || join(homedir(), ".gemini")) || onPath("antigravity") || onPath("agy") || existsSync(join(t3, "antigravity")),
  };
}

export interface ClientPaths { mcp: string; instructions: string; settings?: string }

/** Where setup writes each client's files (without T3 shadow extras). */
export function clientPaths(client: Client, workspace: boolean, folder: string): ClientPaths {
  const { claudeDir, codexHome } = clientHomes();
  if (client === "claude") return {
    mcp: workspace ? join(folder, ".mcp.json") : (process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(homedir(), ".claude.json")),
    instructions: workspace ? join(folder, "CLAUDE.md") : join(claudeDir, "CLAUDE.md"),
    settings: workspace ? join(folder, ".claude", "settings.json") : join(claudeDir, "settings.json"),
  };
  if (client === "codex") return {
    mcp: workspace ? join(folder, ".codex", "config.toml") : join(codexHome, "config.toml"),
    instructions: workspace ? join(folder, "AGENTS.md") : join(codexHome, "AGENTS.md"),
  };
  if (workspace) return { mcp: join(folder, ".agents", "mcp_config.json"), instructions: join(folder, "GEMINI.md") };
  const { primaryDir } = geminiDirs();
  return { mcp: join(primaryDir, "config", "mcp_config.json"), instructions: join(primaryDir, "GEMINI.md") };
}

export function geminiDirs() {
  const geminiHome = process.env.GEMINI_HOME;
  const t3AgyRoot = join(t3Root(), "antigravity");
  const isT3GeminiHome = !!geminiHome && resolve(geminiHome).startsWith(resolve(t3AgyRoot) + "/");
  const primaryDir = (!geminiHome || isT3GeminiHome) ? join(homedir(), ".gemini") : geminiHome;
  return { geminiHome, t3AgyRoot, isT3GeminiHome, primaryDir, withExtras: !geminiHome || isT3GeminiHome };
}

const blockPresent = (file: string) => existsSync(file) && readFileSync(file, "utf8").includes(START_MARKER);

export function mcpRegistered(file: string): boolean {
  if (!existsSync(file)) return false;
  try {
    if (file.endsWith(".toml")) return /^\s*\[\s*mcp_servers\.(?:agent_v_native|"agent_v_native"|'agent_v_native')\s*\]/m.test(readFileSync(file, "utf8"));
    const data = readJson<unknown>(file);
    return object(data) && object(data.mcpServers) && Object.hasOwn(data.mcpServers, SERVER_ID);
  } catch { return false; }
}

export const instructionsPresent = blockPresent;

/** Which of our hook events are installed in a Claude settings file. */
export function installedHookEvents(file: string): string[] {
  try {
    const data = existsSync(file) ? readJson<unknown>(file) : undefined;
    if (!object(data) || !object(data.hooks)) return [];
    return HOOK_EVENTS.map(h => h.event).filter(event => {
      const groups = (data.hooks as Record<string, unknown>)[event];
      return Array.isArray(groups) && groups.some(g => object(g) && Array.isArray(g.hooks) && g.hooks.some(isOurHook));
    });
  } catch { return []; }
}

/* ---------- removal (exact inverse of setup) ---------- */

/** Pure: text with our fenced block removed; undefined when no block is present. */
export function withoutFencedBlock(text: string): string | undefined {
  const start = text.indexOf(START_MARKER);
  const end = text.indexOf(END_MARKER);
  if (start < 0 || end <= start) return undefined;
  let before = text.slice(0, start);
  let after = text.slice(end + END_MARKER.length);
  if (after.startsWith("\n")) after = after.slice(1);
  if (!after.trim()) {
    before = before.trim() ? before.replace(/\s+$/, "") + "\n" : "";
    return before;
  }
  return before + after;
}

/** Remove the fenced block from a file. Returns "removed", "deleted" (file became empty) or undefined (nothing to do). */
export function removeFencedBlock(file: string): "removed" | "deleted" | undefined {
  return withFileLock(file + ".agent-v.lock", "remove agent instructions", () => {
    if (!existsSync(file) || !lstatSync(file).isFile()) return undefined;
    const text = readFileSync(file, "utf8");
    const next = withoutFencedBlock(text);
    if (next === undefined) return undefined;
    if (!next.trim()) { unlinkSync(file); return "deleted" as const; }
    atomicWrite(file, next);
    return "removed" as const;
  });
}

/** Remove our MCP entry from a JSON config, keeping every other key and server. */
export function removeJsonMcp(file: string): "removed" | "deleted" | undefined {
  return withFileLock(file + ".agent-v.lock", "remove folder MCP", () => {
    if (!existsSync(file)) return undefined;
    const data = readJson<unknown>(file);
    if (!object(data) || !object(data.mcpServers) || !Object.hasOwn(data.mcpServers, SERVER_ID) || !looksNative(data.mcpServers[SERVER_ID])) return undefined;
    const { [SERVER_ID]: _gone, ...servers } = data.mcpServers;
    const { mcpServers: _old, ...rest } = data;
    const next = Object.keys(servers).length ? { ...rest, mcpServers: servers } : rest;
    // Keep key order: rebuild with mcpServers in its original position.
    const ordered = Object.keys(servers).length ? Object.fromEntries(Object.keys(data).map(k => [k, k === "mcpServers" ? servers : data[k]])) : next;
    if (!Object.keys(ordered).length) { unlinkSync(file); return "deleted" as const; }
    writeJson(file, ordered);
    return "removed" as const;
  });
}

const tableName = (line: string) => /^\s*\[\[?\s*(.*?)\s*\]\]?\s*(?:#.*)?$/.exec(line)?.[1];
const isOurTable = (name: string) => /^mcp_servers\s*\.\s*(["']?)agent_v_native\1\s*(\..*)?$/.test(name);

/** Pure: TOML text without `[mcp_servers.agent_v_native]` and its sub-tables; undefined when absent or not ours. */
export function withoutCodexSection(text: string): string | undefined {
  const lines = text.split("\n");
  const regions: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = tableName(lines[i]);
    if (name === undefined || !isOurTable(name)) continue;
    let end = i + 1;
    while (end < lines.length && (tableName(lines[end]) === undefined || isOurTable(tableName(lines[end])!))) end++;
    regions.push([i, end]);
    i = end - 1;
  }
  if (!regions.length) return undefined;
  const body = regions.map(([s, e]) => lines.slice(s, e).join("\n")).join("\n");
  if (!/\bmcp\b/.test(body) || !body.includes("--folder")) return undefined;
  for (const [s0, e0] of regions.reverse()) {
    let s = s0, e = e0;
    if (e === lines.length) {
      if (lines[e - 1] === "") e--;
      if (s > 0 && lines[s - 1].trim() === "") s--;
    }
    lines.splice(s, e - s);
  }
  return lines.join("\n");
}

export function removeCodexToml(file: string): "removed" | "deleted" | undefined {
  return withFileLock(file + ".agent-v.lock", "remove Codex config", () => {
    if (!existsSync(file) || !lstatSync(file).isFile()) return undefined;
    const next = withoutCodexSection(readFileSync(file, "utf8"));
    if (next === undefined) return undefined;
    if (!next.trim()) { unlinkSync(file); return "deleted" as const; }
    atomicWrite(file, next);
    return "removed" as const;
  });
}

/** Pure: settings without our hooks; undefined when none were ours. Foreign hooks and every other key survive. */
export function withoutClaudeHooks(settings: unknown): Record<string, unknown> | undefined {
  if (!object(settings) || !object(settings.hooks)) return undefined;
  let changed = false;
  const hooks: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = groups.flatMap((group: unknown) => {
      if (!object(group) || !Array.isArray(group.hooks)) return [group];
      const rest = group.hooks.filter(h => !isOurHook(h));
      if (rest.length === group.hooks.length) return [group];
      changed = true;
      return rest.length ? [{ ...group, hooks: rest }] : [];
    });
    if (kept.length) hooks[event] = kept;
    else if (groups.length) changed = true; else hooks[event] = groups;
  }
  if (!changed) return undefined;
  const { hooks: _old, ...rest } = settings;
  return Object.keys(hooks).length ? Object.fromEntries(Object.keys(settings).map(k => [k, k === "hooks" ? hooks : settings[k]])) : rest;
}

export function removeClaudeHooks(file: string): "removed" | "deleted" | undefined {
  return withFileLock(file + ".agent-v.lock", "remove Claude hooks", () => {
    if (!existsSync(file)) return undefined;
    const next = withoutClaudeHooks(readJson<unknown>(file));
    if (!next) return undefined;
    if (!Object.keys(next).length) { unlinkSync(file); return "deleted" as const; }
    writeJson(file, next);
    return "removed" as const;
  });
}

/** Remove a T3 shadow symlink if it points at one of the given targets. */
export function removeShadowLink(link: string, targets: string[]): boolean {
  const st = lstatSync(link, { throwIfNoEntry: false });
  if (!st?.isSymbolicLink()) return false;
  const dest = resolve(dirname(link), readlinkSync(link));
  let real = dest;
  try { real = realpathSync(dest); } catch { /* dangling */ }
  const wanted = targets.flatMap(t => { try { return [resolve(t), realpathSync(t)]; } catch { return [resolve(t)]; } });
  if (!wanted.includes(dest) && !wanted.includes(real)) return false;
  unlinkSync(link);
  return true;
}
