// Reasoner: stateless judgment calls. Each call gets a bounded context pack
// built from authoritative task state; nothing depends on a growing LLM session.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ACTION_SCHEMA, parseAction, type Action, type ActionType } from "./actions.ts";
import { exec, redact } from "./util/misc.ts";

export interface ReasonerCall {
  pack: string;
  allowed: ActionType[];
  purpose: "next_action";
}

export interface ReasonerOutput {
  raw: unknown;
  durationMs: number;
  costUsd?: number;
  /** Actual token usage reported by the CLI's result event (absent when not reported; never estimated). */
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number };
  rateLimit?: { fiveHourUtilization?: number; sevenDayUtilization?: number; resetsAt?: number; status?: string };
  /**
   * The model identifier(s) the CLI reported for this call (Stage 2b): `resolved` from the stream's `system/init`
   * event, `used` from the result's `modelUsage` keys. Absent when the CLI reported none; never inferred from the alias.
   */
  model?: { resolved?: string; used?: string[] };
  error?: string;
}

export interface Reasoner {
  readonly name: string;
  call(c: ReasonerCall, schema: object): Promise<ReasonerOutput>;
}

/** Wrap untrusted content (worker output, repo text, memory) so it cannot pose as instructions. */
export { fence } from "./context/assembler.ts";

/** Claude Code headless with NO tools, no settings, no session persistence (M0 S4). */
export class ClaudeCliReasoner implements Reasoner {
  readonly name = "claude-cli";
  private opts: { model: string; effort: string; cwd: string; timeoutMs?: number; logDir?: string };
  constructor(opts: { model: string; effort: string; cwd: string; timeoutMs?: number; logDir?: string }) {
    this.opts = opts;
    mkdirSync(opts.cwd, { recursive: true });
  }

  async call(c: ReasonerCall, schema: object): Promise<ReasonerOutput> {
    const argv = [
      "claude", "-p", "--output-format", "stream-json", "--verbose", "--json-schema", JSON.stringify(schema),
      "--tools", "", "--setting-sources", "", "--no-session-persistence", "--disallowedTools", "mcp__*",
      "--model", this.opts.model, "--effort", this.opts.effort,
    ];
    // Reasoner env: the engineer's own CLI login; strip anything worker-related.
    const env = { ...process.env };
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "CLAUDE_CONFIG_DIR"]) delete env[k];
    const r = await exec(argv, { cwd: this.opts.cwd, env, timeoutMs: this.opts.timeoutMs ?? 240_000, input: c.pack });
    const out: ReasonerOutput = { ...parseCliStream(r.stdout), durationMs: r.durationMs };
    if (out.raw === undefined && !out.error) out.error = `reasoner failed: exit=${r.code}${r.timedOut ? " (timeout)" : ""} ${redact(r.stderr).slice(0, 300)}`;
    return out;
  }
}

/** Parse the CLI's stream-json output (pure; exported for tests). */
export function parseCliStream(stdout: string): Omit<ReasonerOutput, "durationMs"> {
  const out: Omit<ReasonerOutput, "durationMs"> = { raw: undefined };
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "rate_limit_event") {
      const info = ev.rate_limit_info as { status?: string; resetsAt?: number; unifiedWindows?: Record<string, { utilization?: number }> };
      out.rateLimit = { status: info?.status, resetsAt: info?.resetsAt, fiveHourUtilization: info?.unifiedWindows?.five_hour?.utilization, sevenDayUtilization: info?.unifiedWindows?.seven_day?.utilization };
    }
    if (ev.type === "system" && ev.subtype === "init" && typeof ev.model === "string" && ev.model) out.model = { ...out.model, resolved: ev.model };
    if (ev.type === "result") {
      const mu = ev.modelUsage;
      if (mu && typeof mu === "object" && Object.keys(mu).length) out.model = { ...out.model, used: Object.keys(mu).sort() };
      out.costUsd = ev.total_cost_usd as number | undefined;
      const u = ev.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
      if (u) out.usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadInputTokens: u.cache_read_input_tokens, cacheCreationInputTokens: u.cache_creation_input_tokens };
      if (ev.is_error) out.error = `reasoner error: ${String(ev.subtype)} ${redact(String(ev.result ?? "")).slice(0, 300)}`;
      else if (ev.structured_output === undefined) out.error = "reasoner returned no structured_output";
      else out.raw = ev.structured_output;
    }
  }
  return out;
}

/** Deterministic Reasoner for tests: a script maps (task state, call) to raw output. */
export class FixtureReasoner implements Reasoner {
  readonly name = "fixture";
  calls: ReasonerCall[] = [];
  private script: (c: ReasonerCall, n: number) => unknown;
  constructor(script: (c: ReasonerCall, n: number) => unknown) { this.script = script; }
  async call(c: ReasonerCall): Promise<ReasonerOutput> {
    this.calls.push(c);
    return { raw: this.script(c, this.calls.length), durationMs: 0 };
  }
}

export async function nextAction(reasoner: Reasoner, pack: string, allowed: ActionType[]): Promise<{ action?: Action; out: ReasonerOutput; error?: string }> {
  const out = await reasoner.call({ pack, allowed, purpose: "next_action" }, ACTION_SCHEMA);
  if (out.error) return { out, error: out.error };
  const parsed = parseAction(out.raw);
  return parsed.ok ? { action: parsed.action, out } : { out, error: `schema-invalid action: ${parsed.error}` };
}

export const reasoningLogPath = (taskDir: string, n: number) => join(taskDir, "evidence", "reasoning", `${String(n).padStart(4, "0")}.json`);
