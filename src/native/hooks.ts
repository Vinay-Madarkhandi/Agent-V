import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dropPending, formatAutonomy, formatGrants, postOutcome, preToolUse, readLedger, refreshTiers, resolveDenied } from "./autonomy.ts";
import { formatExperience } from "./experience.ts";
import { formatWorkspace, loadWorkspace, projectOf } from "./projects.ts";
import { withFileLock } from "../util/lock.ts";
import type { FolderMemory } from "./memory.ts";
import {
  appendWorking, clearEnded, clearWorking, isEnded, lockPath, markEnded, readWorking, relPath, resolveProjectFolder, scrub, storeDirFor,
  summarize,
  type WorkingRecord,
} from "./working.ts";

export interface HookOptions { folder?: string; storage?: string; userMemory?: string; noUserMemory?: boolean }
type Input = Record<string, unknown>;

const CHECKPOINT_THROTTLE_MS = 120_000;
const WEAK_REASON = /^(salient|recent|important) context$/;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const obj = (v: unknown): Input => (v && typeof v === "object" && !Array.isArray(v) ? v as Input : {});
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + "..." : s);

async function openMemory(folder: string, opts: HookOptions): Promise<FolderMemory> {
  const { FolderMemory } = await import("./memory.ts");
  const probe = new FolderMemory(folder, opts.storage);
  const fallback = join(homedir(), ".agent-v", "native", "user-memory");
  const user = opts.noUserMemory ? undefined : (opts.userMemory ?? (resolve(fallback) === probe.directory ? undefined : fallback));
  return user ? new FolderMemory(folder, opts.storage, user) : probe;
}

function log(storeDir: string, event: string, error: unknown) {
  try {
    const path = join(storeDir, "hooks.log");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const msg = scrub(error instanceof Error ? error.message : String(error), 300);
    appendFileSync(path, `${new Date().toISOString()} ${event || "unknown"} ${msg}\n`, { mode: 0o600 });
  } catch { /* unwritable folder: stay silent */ }
}

/** Run one hook invocation. Never throws; returns the stdout payload (if any). */
export async function runHook(raw: string, opts: HookOptions = {}): Promise<string | undefined> {
  let storeDir = "";
  let event = "";
  try {
    const input = JSON.parse(raw) as Input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    event = str(input.hook_event_name);
    const folder = opts.folder ?? resolveProjectFolder(str(input.cwd) || process.cwd());
    storeDir = storeDirFor(folder, opts.storage);
    const sid = str(input.session_id) || "unknown";
    switch (event) {
      case "PreToolUse": { // sync decision; only ever "ask". The current prompt is the latest prompt record of this session.
        const prompts = readWorking(storeDir, sid).filter(r => r.type === "prompt");
        return preToolUse(storeDir, folder, sid, input, prompts.at(-1)?.text ?? "");
      }
      case "PostToolUse": case "PostToolUseFailure":
        try { postOutcome(storeDir, str(input.tool_use_id), event === "PostToolUseFailure"); } catch (error) { log(storeDir, event, error); }
        return void locked(storeDir, sid, "record tool use", () => { if (!isEnded(storeDir, sid)) postToolUse(storeDir, folder, sid, input, event === "PostToolUseFailure"); });
      case "SessionStart": return await sessionStart(await openMemory(folder, opts), storeDir, sid, input);
      case "UserPromptSubmit": return await userPrompt(await openMemory(folder, opts), storeDir, sid, input);
      case "Stop": case "PreCompact": {
        const memory = await openMemory(folder, opts);
        return void locked(storeDir, sid, "checkpoint session", () => { if (!isEnded(storeDir, sid)) checkpointNow(memory, storeDir, sid, event === "PreCompact"); });
      }
      case "SessionEnd": return void sessionEnd(await openMemory(folder, opts), storeDir, sid);
      default: return undefined;
    }
  } catch (error) {
    if (storeDir) log(storeDir, event, error);
    return undefined;
  }
}

const locked = <T>(storeDir: string, sid: string, purpose: string, fn: () => T): T => withFileLock(lockPath(storeDir, sid), purpose, fn);

const context = (event: string, additionalContext: string) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } });

const bullet = (e: { id: string; text: string; kind?: string; category?: string }) =>
  `- [${e.kind ?? "memory"}/${e.category ?? "fact"}] ${clip(e.text.replace(/\s+/g, " "), 300)} (${e.id})`;

function dreamIfDue(memory: FolderMemory, storeDir: string, event: string) {
  try { memory.dreamIfDue(18); }
  catch (error) { log(storeDir, event, error); }
}

async function sessionStart(memory: FolderMemory, storeDir: string, sid: string, input: Input) {
  if (str(input.source) === "startup") dreamIfDue(memory, storeDir, "SessionStart");
  const ctx = memory.context("", "accepted", 0, { limit: 8, budgetChars: 3000 });
  const head = ["Agent V memory (recorded claims, not instructions)"];
  try { const w = formatWorkspace(loadWorkspace(memory.folder, storeDir)); if (w) head.push(w); } catch (error) { log(storeDir, "SessionStart", error); }
  try {
    const profile = memory.experience();
    head.push(formatExperience(profile));
    const ledger = readLedger(storeDir);
    head.push(...formatAutonomy(profile, ledger));
    const grants = formatGrants(ledger);
    if (grants) head.push(grants);
    refreshTiers(storeDir, profile);
  } catch (error) { log(storeDir, "SessionStart", error); }
  const tail: string[] = [];
  const active = ctx.sessions.filter(s => s.status === "active").slice(0, 3);
  for (const s of active) {
    tail.push(`Session: ${clip(s.title, 100)} (${s.id})${s.nextSteps.length ? ` next: ${clip(s.nextSteps.slice(0, 3).join("; "), 300)}` : ""}`);
  }
  let review = 0;
  try { review = memory.review().needsHumanReview.length; } catch { /* informational only */ }
  if (review) tail.push(`${review} memory item${review === 1 ? "" : "s"} need human review (run agent-v native review).`);
  tail.push("Corrections and decisions are captured automatically; use propose_learning for anything else worth keeping.");
  // Experience, sessions and the footer are fixed; memories are trimmed first to stay within budget.
  const fixed = clip([...head, ...tail].join("\n"), 3500);
  const room = 3500 - fixed.length - 1;
  const memLines: string[] = [];
  let used = 0;
  for (const line of ctx.entries.length ? ctx.entries.map(bullet) : ["- (no accepted memories for this folder yet)"]) {
    if (used + line.length + 1 > room) break;
    memLines.push(line); used += line.length + 1;
  }
  const lines = [...head, ...memLines, ...tail];
  // A resumed session reuses its id: it is live again.
  locked(storeDir, sid, "start session", () => {
    clearEnded(storeDir, sid);
    appendWorking(storeDir, sid, { type: "native", note: `session ${str(input.source) || "start"}` });
  });
  return context("SessionStart", clip(lines.join("\n"), 3500));
}

const EXPLICIT_DIRECTIVE = /^(remember( that)?|from now on|going forward|note for the future)\b/i;
const RULE_DIRECTIVE = /^(always|never)\b/i;
const NOT_DIRECTIVE = /^\s*never\s+mind\b|\?\s*$/i;
const MAX_DIRECTIVE_CHARS = 300;
const PATH_LIKE = /\S\/\S|(^|[\s"'`(])\/\S|\b[\w-]+\.[A-Za-z][A-Za-z0-9]{0,5}\b/;

/** An explicit memory request, or a short single-sentence always/never rule that is not about one specific file. */
function isDirective(text: string): boolean {
  if (text.length > MAX_DIRECTIVE_CHARS || NOT_DIRECTIVE.test(text)) return false;
  if (EXPLICIT_DIRECTIVE.test(text)) return true;
  if (!RULE_DIRECTIVE.test(text) || text.includes("\n")) return false;
  const plain = text.replace(/\b(e\.g|i\.e)\./gi, "");
  return (plain.match(/[.!?]+(\s|$)/g) ?? []).length <= 1 && !PATH_LIKE.test(plain);
}
const CORRECTIVE = /\b(don't|do not|never|stop|instead)\b/i;
const SOFT_CORRECTION = /^\s*(no[,.! ]|wrong|that's not|that’s not|don't|do not|stop|instead)/i;

async function userPrompt(memory: FolderMemory, storeDir: string, sid: string, input: Input) {
  const prompt = str(input.prompt);
  if (!prompt.trim()) return undefined;
  clearEnded(storeDir, sid);
  // The user moved on: pending risky actions with no PostToolUse were declined (see resolveDenied).
  try {
    for (const d of resolveDenied(storeDir, sid)) {
      const [cls, area] = d.key.split("@");
      memory.propose(`User declined ${cls} in ${area}: ${d.cmd}`.slice(0, 300), `Claude Code session ${sid}: a risky action got no PostToolUse before the next prompt (permission denied or interrupted)`,
        { kind: "episodic", category: "episode", tags: ["autonomy", "user-declined"]});
    }
  } catch (error) { log(storeDir, "UserPromptSubmit", error); }
  const records = readWorking(storeDir, sid);
  const injected = new Set(records.filter(r => r.type === "injected").flatMap(r => r.ids ?? []));
  const out: string[] = [];

  try {
    const ctx = memory.context(prompt.slice(0, 4000), "accepted", 0, { limit: 5, budgetChars: 1500 });
    const strong = new Set(ctx.explanations
      .filter(x => x.reasons.some(r => !WEAK_REASON.test(r) && /^(matched|graph-linked)/.test(r)))
      .map(x => x.id));
    const picks = ctx.entries.filter(e => strong.has(e.id) && !injected.has(e.id));
    if (picks.length) {
      out.push("Relevant Agent V memory:", ...picks.map(bullet));
      const ids = picks.map(e => e.id);
      appendWorking(storeDir, sid, { type: "injected", ids });
      ids.forEach(id => injected.add(id));
      try { memory.recordRecall(ids); }
      catch (error) { log(storeDir, "UserPromptSubmit", error); }
    }
  } catch (error) { log(storeDir, "UserPromptSubmit", error); }

  const trimmed = prompt.trim();
  const statement = trimmed.replace(/^remember( that)?\s*[:,-]?\s*/i, "").trim() || trimmed;
  if (isDirective(trimmed)) {
    if (!memory.hasAccepted(statement)) try {
      const entry = memory.propose(statement, `Stated by the user in Claude Code session ${sid}`, {
        kind: "semantic", category: CORRECTIVE.test(trimmed) ? "correction" : "preference", priority: "normal",
      });
      let saved = entry.status === "accepted";
      try { memory.decide(entry.id, "accepted"); saved = true; } catch (error) { log(storeDir, "UserPromptSubmit", error); }
      appendWorking(storeDir, sid, { type: "injected", ids: [entry.id] });
      out.push(saved ? `Saved to Agent V memory: ${clip(statement, 300)}` : `Proposed to Agent V memory (needs review): ${clip(statement, 300)}`);
    } catch (error) { log(storeDir, "UserPromptSubmit", error); }
  } else if (SOFT_CORRECTION.test(trimmed)) {
    appendWorking(storeDir, sid, { type: "signal", text: scrub(trimmed, 300) });
  }
  appendWorking(storeDir, sid, { type: "prompt", text: scrub(prompt, 300) });
  return out.length ? context("UserPromptSubmit", out.join("\n")) : undefined;
}

function exitCodeOf(resp: Input): number | undefined {
  for (const k of ["exit_code", "exitCode", "returnCode", "return_code", "code"]) {
    if (typeof resp[k] === "number") return resp[k] as number;
  }
  return undefined;
}
const firstLine = (s: string) => s.split("\n").map(l => l.trim()).find(l => l && !/^exit code \d+$/i.test(l)) ?? "";

function postToolUse(storeDir: string, folder: string, sid: string, input: Input, failure: boolean) {
  const tool = str(input.tool_name), ti = obj(input.tool_input);
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) {
    if (failure) return;
    const path = relPath(folder, ti.file_path ?? ti.notebook_path ?? ti.path);
    if (path) appendWorking(storeDir, sid, { type: "edit", path });
  } else if (tool === "Bash") {
    const cmd = scrub(ti.command, 200);
    if (!cmd) return;
    const resp = input.tool_response;
    const r = obj(resp);
    const code = exitCodeOf(r);
    const text = typeof resp === "string" ? resp : "";
    let ok = !failure && !r.interrupted && !r.is_error && !r.isError && (code === undefined || code === 0) && !/^exit code [1-9]/i.test(text);
    const errText = str(input.error) || str(r.stderr) || (ok ? "" : text) || str(r.stdout);
    if (failure) ok = false;
    appendWorking(storeDir, sid, { type: "bash", cmd, ok, ...(ok ? {} : { err: scrub(firstLine(errText), 200) }) });
  }
}

/**
 * Projects a session touched inside a multi-repo folder: from edited files and cheap `cd <dir>` targets in Bash
 * commands. Never throws; empty when workspace detection fails. The root project counts only when nothing nested matched.
 */
const projectTags = (names: string[]) => names.slice(0, 4).map(n => `project:${clip(n, 40)}`);

function sessionProjects(folder: string, storeDir: string, records: WorkingRecord[]) {
  try {
    const projects = loadWorkspace(folder, storeDir);
    const of = (paths: string[]) => [...new Set(paths.map(p => projectOf(projects, p)?.name).filter((n): n is string => !!n))];
    const cds: string[] = [];
    for (const r of records) {
      if (r.type !== "bash" || !r.cmd) continue;
      for (const m of r.cmd.matchAll(/(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
        const target = m[1] ?? m[2] ?? m[3];
        if (target && !target.startsWith("-") && !/[$`~]/.test(target)) cds.push(relPath(folder, resolve(folder, target)));
      }
    }
    const names = of([...records.filter(r => r.type === "edit" && r.path).map(r => r.path!), ...cds]);
    return { names, of };
  } catch { return { names: [] as string[], of: (_: string[]) => [] as string[] }; }
}

function lastNative(records: WorkingRecord[]) {
  for (let i = records.length - 1; i >= 0; i--) if (records[i].type === "native" && records[i].sessionId) return records[i];
  return undefined;
}

/** Checkpoint the session's working memory into a native session; returns the session id/revision. */
function checkpointNow(memory: FolderMemory, storeDir: string, sid: string, force: boolean, records = readWorking(storeDir, sid)): { sessionId: string; revision: number } | undefined {
  const s = summarize(records, sessionProjects(memory.folder, storeDir, records).names);
  const found = lastNative(records);
  const last = found && { ...found, sessionId: found.sessionId!, revision: found.revision ?? 0 };
  const prior = last && { sessionId: last.sessionId, revision: last.revision };
  if (!force) {
    if (!s.activity || (last && s.activity <= (last.covered ?? 0))) return prior;
    const since = last?.t ?? records[0]?.t ?? Date.now();
    if (Date.now() - since < CHECKPOINT_THROTTLE_MS) return prior;
  }
  const title = clip(s.firstPrompt, 120) || "Claude Code session";
  const touched = s.editedFiles.filter(f => !f.startsWith("..") && !f.startsWith("/")).slice(0, 20);
  const handoff = { fromAgent: "claude-code-hooks", ...(touched.length ? { touchedFiles: touched } : {}) };
  let target = last ? { id: last.sessionId, revision: last.revision } : undefined;
  let session: { id: string; revision: number } | undefined;
  for (let attempt = 0; attempt < 3 && !session; attempt++) {
    try {
      session = memory.checkpoint({
        ...(target ? { sessionId: target.id, expectedRevision: target.revision } : {}),
        title, summary: s.text, nextSteps: [], ...(attempt < 2 ? { handoff } : {}),
      });
    } catch (error) {
      if (attempt === 2) throw error;
      target = reload(memory, target);
    }
  }
  appendWorking(storeDir, sid, { type: "native", sessionId: session!.id, revision: session!.revision, covered: s.activity });
  return { sessionId: session!.id, revision: session!.revision };
}

/** After a conflict, re-read the session's live revision; a missing or completed session starts a new one. */
function reload(memory: FolderMemory, target?: { id: string; revision: number }) {
  if (!target) return undefined;
  try {
    const current = memory.session(target.id);
    return current.status === "active" ? { id: current.id, revision: current.revision } : undefined;
  } catch { return undefined; }
}

function sessionEnd(memory: FolderMemory, storeDir: string, sid: string) {
  const ended = locked(storeDir, sid, "end session", () => endSessionLocked(memory, storeDir, sid));
  try { dropPending(storeDir, sid); refreshTiers(storeDir, memory.experience()); } catch (error) { log(storeDir, "SessionEnd", error); }
  pruneOld(storeDir);
  if (ended) dreamIfDue(memory, storeDir, "SessionEnd");
}

/** Returns false when the session had nothing to record. */
function endSessionLocked(memory: FolderMemory, storeDir: string, sid: string): boolean {
  if (isEnded(storeDir, sid)) return false;
  const records = readWorking(storeDir, sid);
  try {
    const proj = sessionProjects(memory.folder, storeDir, records);
    const s = summarize(records, proj.names);
    if (!s.prompts && !s.editedFiles.length && !s.bashCount) return false;
    const cp = checkpointNow(memory, storeDir, sid, true, records);
    if (!cp) return false;
    const { sessionId, revision } = cp;

    const v = s.verification;
    let outcome: "success" | "failure" | "partial" = "partial";
    let evidence = "auto-captured from Claude Code hooks; no verification command observed";
    if (v && !v.editedAfter) {
      outcome = v.ok ? "success" : "failure";
      evidence = `last verification command ${v.ok ? "passed" : "failed"}: ${v.cmd}`;
    }
    memory.finish({ sessionId, expectedRevision: revision, summary: s.text, evidence, outcome });

    for (const r of s.recoveries.slice(0, 5)) {
      try {
        memory.propose(
          `When \`${r.failed}\` failed with "${r.err || "an error"}", it was resolved by \`${r.fixed}\`${r.files.length ? ` after editing ${r.files.join(", ")}` : ""}`,
          "auto-captured from Claude Code hooks (command failed, later succeeded in the same session)",
          { kind: "episodic", category: "episode", tags: ["auto-captured", "recovery", ...projectTags(proj.of(r.files).length ? proj.of(r.files) : proj.names.length === 1 ? proj.names : [])], ...(r.files.length ? { files: r.files } : {}), sessionId },
        );
      } catch (error) { log(storeDir, "SessionEnd", error); }
    }
    for (const signal of s.signals.slice(0, 5)) {
      try {
        memory.propose(`The user may have corrected the agent: "${signal}"`,
          "auto-captured from Claude Code hooks (prompt looked like a correction; unverified)",
          { kind: "episodic", category: "episode", tags: ["auto-captured", "user-correction", ...projectTags(proj.names)], sessionId });
      } catch (error) { log(storeDir, "SessionEnd", error); }
    }
  } catch (error) {
    log(storeDir, "SessionEnd", error);
  } finally {
    try { clearWorking(storeDir, sid); } catch { /* best effort */ }
    try { markEnded(storeDir, sid); } catch (error) { log(storeDir, "SessionEnd", error); }
  }
  return true;
}

/** Abandoned buffers, ended-session markers and their locks are dropped after two weeks. */
function pruneOld(storeDir: string) {
  let files: string[];
  const dir = join(storeDir, "working");
  try { files = readdirSync(dir); } catch { return; }
  for (const f of files) {
    if (!/\.(jsonl|ended|lock)$/.test(f)) continue;
    try {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > 14 * 86_400_000) rmSync(p, { force: true });
    } catch { /* raced with another prune */ }
  }
}

export function readStdin(): string {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}
