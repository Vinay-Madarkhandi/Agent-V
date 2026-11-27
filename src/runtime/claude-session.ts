// `agent-v claude`: launch the unmodified Claude Code CLI in the current directory with Agent V connected.
//
// It adds, for this session only: the Agent V MCP server (submit and follow engineering work; read memory), a small
// Agent V skill (--plugin-dir), and an ENFORCEMENT settings file (--settings) built only from Claude Code's
// supported mechanisms:
//   - the Bash sandbox (macOS Seatbelt), fail-closed and without the unsandboxed escape hatch, denying writes to
//     Agent V's state, its source, the T3 home, configuration and the project repository itself, and reads of
//     credentials, the Agent Server key and held-out evaluation material;
//   - permission deny rules (which hold in every permission mode and cannot be lifted by project or local settings)
//     on the built-in file tools for the same locations.
// The built-in Edit/Write/NotebookEdit tools are removed for the session (they run outside the sandbox). The
// engineer's own settings, plugins, hooks and MCP servers keep loading: nothing global is changed. The project
// repository changes only through Agent V (accepted artifacts, delivered by the engineer's CLI decision).
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { heldOutRoots } from "../security/held-out.ts";
import { REPO, runtimePaths, type RuntimeConfig } from "./runtime.ts";

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** Permission-rule path: `//abs` is an absolute filesystem path in Claude Code rules. */
const abs = (p: string) => `/${real(p)}`;

export interface SessionPlan { settings: Record<string, unknown>; mcp: Record<string, unknown>; specsDir: string; protectedWrite: string[]; protectedRead: string[] }

export function claudeSessionPlan(home: string, cfg: RuntimeConfig, cwd: string, projectRepo?: string): SessionPlan {
  const p = runtimePaths(home, cfg.t3.home);
  const specsDir = join(homedir(), "agent-v-specs");
  const protectedWrite = [...new Set([
    home, REPO, p.t3Home, join(homedir(), ".config", "agent-v"), join(homedir(), ".config", "engineering-supervisor"),
    ...(projectRepo ? [projectRepo] : []), ...heldOutRoots(),
  ].map(real))];
  const protectedRead = [...new Set([
    join(home, "secrets"), join(home, "agent-server"), join(home, "run"), join(p.t3Home, "userdata", "secrets"), ...heldOutRoots(),
  ].map(real))];
  const tools = ["agent_v_context", "agent_v_memory_search", "agent_v_memory_get", "agent_v_task_status", "agent_v_list_tasks", "agent_v_validate_spec"];
  const settings = {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      filesystem: { allowWrite: [real(specsDir)], denyWrite: protectedWrite, denyRead: protectedRead },
    },
    permissions: {
      // The built-in file tools run OUTSIDE the Bash sandbox, so they are removed altogether: otherwise they could
      // plant code that a later unsandboxed process runs (a hook in ~/.claude, the agent-v link, a shell rc file).
      // The session writes only through sandboxed Bash, whose writes are confined to the specs folder and temp
      // space (Claude Code also keeps its own settings and shell rc files unwritable inside the sandbox).
      deny: ["Edit", "Write", "NotebookEdit", ...protectedRead.map((d) => `Read(${abs(d)}/**)`)],
      ask: ["mcp__agent-v__agent_v_submit_task", "mcp__agent-v__agent_v_continue"],
      allow: tools.map((t) => `mcp__agent-v__${t}`),
    },
  };
  const mcp = {
    mcpServers: {
      "agent-v": { type: "stdio", command: cfg.node, args: ["--no-warnings", join(REPO, "src", "cli.ts"), "mcp"], env: { AGENT_V_HOME: home, AGENT_V_SPECS_DIR: real(specsDir) } },
    },
  };
  void cwd;
  return { settings, mcp, specsDir, protectedWrite, protectedRead };
}

/** Write the session files into Agent V's state (which the session itself cannot modify); the shim then execs `claude`. */
export function prepareClaudeSession(home: string, cfg: RuntimeConfig, cwd: string, projectRepo?: string): { settingsFile: string; mcpFile: string; pluginDir: string; plan: SessionPlan } {
  const plan = claudeSessionPlan(home, cfg, cwd, projectRepo);
  // One settings file per working directory: concurrent sessions in different projects never share (or overwrite)
  // each other's enforcement settings.
  const dir = join(home, "claude-session", createHash("sha256").update(real(cwd)).digest("hex").slice(0, 16));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(plan.specsDir, { recursive: true, mode: 0o700 });
  const settingsFile = join(dir, "settings.json"), mcpFile = join(dir, "mcp.json");
  writeFileSync(settingsFile, JSON.stringify(plan.settings, null, 2) + "\n", { mode: 0o600 });
  writeFileSync(mcpFile, JSON.stringify(plan.mcp, null, 2) + "\n", { mode: 0o600 });
  return { settingsFile, mcpFile, pluginDir: join(REPO, "integrations", "claude-code", "plugin"), plan };
}
