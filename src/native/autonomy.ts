// Earned autonomy with a hard human gate. Tiers (supervised/guided/independent) only steer how independently
// the agent works on routine things. Business-critical ("human-gated") actions ALWAYS get permissionDecision
// "ask" at every tier, whatever the ledger says, unless the user's CURRENT prompt explicitly asked for that same
// class of action. The hook never returns allow or deny, so Claude's own permission flow is untouched.
// Unrecognised actions and errors mean "pass": no output, Claude Code behaves exactly as without us.
import { existsSync, readFileSync } from "node:fs";
import { basename, join, posix, relative, resolve } from "node:path";
import { atomicWrite } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { scrub } from "./working.ts";
import { areaOf, LEVELS, type ExperienceProfile } from "./experience.ts";

export type Tier = "supervised" | "guided" | "independent";
export type Decision = "ask" | "pass";
export interface Risk { cls: string; area: string }
export interface Stat { approved: number; denied: number; streak: number; instructed?: number; lastReason?: string; lastApprovedAt?: string; lastDeniedAt?: string }
export interface Pending { key: string; at: number; sid?: string; cmd?: string; instructed?: boolean }
export interface Ledger {
  /** Tier-based behaviour guidance on/off. NEVER affects the human gate. */
  enabled: boolean;
  classes: { [key: string]: Stat };
  pending: { [toolUseId: string]: Pending };
  tiers?: { [area: string]: Tier };
  tiersAt?: string;
  level?: string;
}

export const CLASSES = ["git-force-push", "git-push-protected", "git-history-rewrite", "recursive-delete", "db-destructive", "publish-deploy", "sensitive-edit"] as const;
/** Every class is human-gated: always asks, at every tier. */
export const GATED: readonly string[] = CLASSES;

/* ---------------- risk classifier ---------------- */

const SAFE_DIRS = new Set(["node_modules", "dist", "build", ".cache", "target", "coverage"]);
const SQL_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "mongosh", "sqlcmd", "duckdb", "clickhouse-client", "cockroach", "usql"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "time", "command", "nohup", "nice", "exec", "builtin"]);

/** Quote-aware split on && || ; | & and newlines. Operators inside quotes stay in their segment. */
function splitSegments(cmd: string): string[] {
  const out: string[] = [];
  let cur = "", q = "";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { cur += c; if (c === q) q = ""; else if (c === "\\" && q === '"') cur += cmd[++i] ?? ""; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === "\\") { cur += c + (cmd[++i] ?? ""); continue; }
    if (c === ";" || c === "|" || c === "&" || c === "\n") { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(Boolean);
}

function words(seg: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+)/g;
  // adjacent quoted/unquoted pieces form one word
  let cur = "", last = -1, m: RegExpExecArray | null;
  while ((m = re.exec(seg))) {
    if (m.index !== last && cur) { out.push(cur); cur = ""; }
    cur += m[1] ?? m[2] ?? (m[3] ?? "").replace(/\\(.)/g, "$1");
    last = re.lastIndex;
  }
  if (cur) out.push(cur);
  return out;
}

function pathArea(folder: string, p: string): string {
  if (!p || /[$`*?{~]/.test(p)) return "*";
  const abs = resolve(folder, p);
  const rel = relative(folder, abs);
  if (!rel || rel.startsWith("..")) return "*";
  return areaOf(rel) ?? "*";
}

function isSafeDelete(folder: string, p: string): boolean {
  if (/[$`]/.test(p)) return false;
  const abs = posix.normalize(resolve(folder, p));
  return (abs.startsWith("/tmp/") && !(abs + "/").startsWith(folder + "/")) || abs.split("/").some(s => SAFE_DIRS.has(s));
}

function gitRisk(args: string[], folder: string): Risk | null {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += /^-[Cc]$|^--(git-dir|work-tree|namespace)$/.test(args[i]) ? 2 : 1;
  const sub = args[i], rest = args.slice(i + 1);
  const flags = rest.filter(a => a.startsWith("-")), pos = rest.filter(a => !a.startsWith("-"));
  const star = (cls: string): Risk => ({ cls, area: "*" });
  switch (sub) {
    case "push": {
      if (flags.some(f => /^(-f|--force(-with-lease|-if-includes)?(=.*)?)$/.test(f) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f)) || pos.some(a => a.startsWith("+"))) return star("git-force-push");
      for (const ref of pos.slice(1)) {
        const dst = ref.replace(/^\+/, "").split(":").pop()!.replace(/^refs\/heads\//, "");
        if (/^(main|master|release([/\-._].*)?)$/.test(dst)) return star("git-push-protected");
      }
      return null;
    }
    case "reset": return flags.includes("--hard") ? star("git-history-rewrite") : null;
    case "clean": {
      const f = flags.some(x => x === "--force" || /^-[a-zA-Z]*f/.test(x));
      const d = flags.some(x => /^-[a-zA-Z]*[dx]/.test(x));
      return f && d ? star("git-history-rewrite") : null;
    }
    case "checkout": return (rest[0] === "--" && rest[1] === ".") || (rest.length === 1 && rest[0] === ".") ? star("git-history-rewrite") : null;
    case "restore": return pos.includes(".") && !flags.includes("--staged") ? star("git-history-rewrite") : null;
    case "branch": return flags.includes("-D") || (flags.includes("--delete") && flags.some(f => f === "--force" || f === "-f")) ? star("git-history-rewrite") : null;
    case "filter-branch": case "filter-repo": return star("git-history-rewrite");
  }
  void folder;
  return null;
}

function segmentRisk(seg: string, whole: string, folder: string, depth: number): Risk | null {
  let t = words(seg);
  // env-var prefixes and wrappers (sudo -u x, env A=1, ...)
  for (;;) {
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t = t.slice(1);
    if (t.length && WRAPPERS.has(basename(t[0]))) { t = t.slice(1); while (t.length && (t[0].startsWith("-") || /^[A-Za-z_]\w*=/.test(t[0]))) t = t.slice(1); continue; }
    break;
  }
  if (!t.length) return null;
  const cmd = basename(t[0]), args = t.slice(1);
  const star = (cls: string): Risk => ({ cls, area: "*" });
  if (/^(bash|sh|zsh|dash)$/.test(cmd)) {
    const c = args.indexOf("-c");
    if (c >= 0 && args[c + 1] && depth < 3) return commandRisk(args[c + 1], folder, depth + 1);
    return null;
  }
  if (cmd === "git") return gitRisk(args, folder);
  if (cmd === "rm") {
    const flags = args.filter(a => a.startsWith("-")), targets = args.filter(a => !a.startsWith("-"));
    const recursive = flags.some(f => f === "--recursive" || /^-[a-zA-Z]*[rR]/.test(f) && !f.startsWith("--"));
    if (!recursive) return null;
    const risky = targets.filter(p => !isSafeDelete(folder, p));
    if (targets.length && !risky.length) return null;
    return { cls: "recursive-delete", area: risky.length ? pathArea(folder, risky[0]) : "*" };
  }
  const sub = args.find(a => !a.startsWith("-"));
  if (/^(npm|pnpm|yarn|bun)$/.test(cmd) && sub === "publish") return star("publish-deploy");
  if (cmd === "cargo" && sub === "publish") return star("publish-deploy");
  if (cmd === "twine" && sub === "upload") return star("publish-deploy");
  if (cmd === "gh" && args[0] === "release" && args[1] === "create") return star("publish-deploy");
  if (cmd === "kubectl" && (sub === "apply" || sub === "delete")) return star("publish-deploy");
  if ((cmd === "terraform" || cmd === "tofu") && (sub === "apply" || sub === "destroy")) return star("publish-deploy");
  if (cmd === "vercel" && args.includes("--prod")) return star("publish-deploy");
  if ((cmd === "fly" || cmd === "flyctl") && sub === "deploy") return star("publish-deploy");
  if (cmd === "docker" && sub === "push") return star("publish-deploy");
  if (/^(npx|pnpx|bunx)$/.test(cmd) && args.includes("prisma") && args.includes("reset")) return star("db-destructive");
  if (cmd === "prisma" && args[0] === "migrate" && args[1] === "reset") return star("db-destructive");
  if (/^(rails|rake|bin\/rails)$/.test(cmd) && args.some(a => /^db:(drop|reset)/.test(a))) return star("db-destructive");
  if (SQL_CLIENTS.has(cmd) && sqlDestructive(whole)) return star("db-destructive");
  return null;
}

function sqlDestructive(text: string): boolean {
  if (/\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i.test(text) || /\bTRUNCATE\b/i.test(text)) return true;
  const del = /\bDELETE\s+FROM\b([^;]*)/i.exec(text);
  return !!del && !/\bWHERE\b/i.test(del[1]);
}

function commandRisk(cmd: string, folder: string, depth: number): Risk | null {
  for (const seg of splitSegments(cmd)) {
    const r = segmentRisk(seg, cmd, folder, depth);
    if (r) return r;
  }
  return null;
}

const SENSITIVE_BASENAME = [/^\.env(\.(?!example$|sample$|template$|dist$).+)?$/i, /(^|[._-])secrets?([._-]|$)/i, /^credentials?([._-]|$)/i, /\.(pem|key)$/i,
  /^(\.gitlab-ci\.ya?ml|\.travis\.ya?ml|Jenkinsfile|azure-pipelines\.ya?ml|bitbucket-pipelines\.ya?ml|appveyor\.ya?ml)$/i];
const SENSITIVE_PATH = /(^|\/)(\.github\/workflows|\.circleci|migrations?)\//;

/** ONLY irreversible/high-impact actions; everything else is null (routine work is never touched). */
export function classifyRisk(toolName: string, toolInput: unknown, folder: string): Risk | null {
  try {
    const ti = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
    if (toolName === "Bash") return typeof ti.command === "string" ? commandRisk(ti.command, folder, 0) : null;
    if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(toolName)) {
      const file = ti.file_path ?? ti.notebook_path ?? ti.path;
      if (typeof file !== "string" || !file) return null;
      const abs = resolve(folder, file), rel = relative(folder, abs);
      const inside = !!rel && !rel.startsWith("..");
      const norm = (inside ? rel : abs).replace(/\\/g, "/");
      if (SENSITIVE_BASENAME.some(re => re.test(basename(norm))) || SENSITIVE_PATH.test(norm)) {
        return { cls: "sensitive-edit", area: inside ? areaOf(rel) ?? "*" : "*" };
      }
    }
  } catch { /* classifier failure means "not risky" */ }
  return null;
}

/* ---------------- tiers and decisions ---------------- */

const levelIndex = (p: ExperienceProfile) => Math.max(0, LEVELS.findIndex(l => l.name === p.level));

/** supervised: Intern/Junior or <3 sessions in the area. guided: >=Mid, >=70% over >=3. independent: >=Senior, >=80% over >=8. */
export function tierFor(profile: ExperienceProfile, area: string): Tier {
  const st = area === "*" ? { sessions: profile.sessions.total, success: profile.sessions.success } : profile.areas?.[area];
  const li = levelIndex(profile);
  if (!st || st.sessions < 3 || li < 2) return "supervised";
  const rate = st.success / st.sessions;
  if (li >= 3 && st.sessions >= 8 && rate >= 0.8) return "independent";
  if (rate >= 0.7) return "guided";
  return "supervised";
}

export function tiersFor(profile: ExperienceProfile): { [area: string]: Tier } {
  const out: { [area: string]: Tier } = { "*": tierFor(profile, "*") };
  for (const a of Object.keys(profile.areas ?? {})) out[a] = tierFor(profile, a);
  return out;
}

const INSTRUCTED: Record<string, RegExp> = {
  "git-force-push": /\bforce[- ]?push|\bpush\b.*(--force|--force-with-lease|\s-f\b)|\bpush\b.*\bforce(fully)?\b/,
  "git-push-protected": /\bpush\b.*\b(main|master|release\w*)\b/,
  "git-history-rewrite": /reset\s+--hard|\bhard reset\b|discard (my |the |all |any )?(local |uncommitted )?changes|\bgit clean\b|\b(delete|remove) (the |that |this )?(local )?branch\b|filter-branch|\bgit restore \./,
  "recursive-delete": /\brm\s+-\w*[rR]|\b(delete|remove|wipe|nuke)\b.*\b(folders?|director(y|ies)|dirs?|recursively|tree)\b/,
  "db-destructive": /\bdrop\b.*\b(table|database|schema)\b|\btruncate\b|\b(wipe|reset) (the )?(db|database)\b|migrate reset|db:drop|\bdelete (all )?(rows|records)\b/,
  "publish-deploy": /\b(deploy|publish|release|ship)\b.*\b(prod|production|staging|npm|package|registry|crate|image|release)\b|\bnpm publish\b|\bdocker push\b|\bterraform apply\b|\bkubectl apply\b/,
  "sensitive-edit": /\b(edit|update|change|modify|add to|write to|rotate|fix)\b.*(\.env\b|\bsecrets?\b|credentials?|\.github\/workflows|\bworkflows?\b|\bci\b|pipeline|migrations?\b|\.pem\b|\.key\b)/,
};
const NEGATED = /\b(don'?t|do not|never|without|no need to|shouldn'?t|should not|avoid)\b/;

/**
 * True when the user's current prompt explicitly asks for this class of action. Conservative: questions,
 * negations and anything unmatched are NOT instructions. Covers only `cls`; callers pass the latest prompt only.
 */
export function instructs(prompt: string, cls: string): boolean {
  const text = prompt.toLowerCase().replace(/\s+/g, " ").trim();
  if (!text || text.endsWith("?") || NEGATED.test(text)) return false;
  return !!INSTRUCTED[cls]?.test(text);
}

/* ---------------- ledger storage ---------------- */

const ledgerPath = (storeDir: string) => join(storeDir, "autonomy.json");
const emptyLedger = (): Ledger => ({ enabled: true, classes: {}, pending: {} });

export function readLedger(storeDir: string): Ledger {
  try {
    const raw = JSON.parse(readFileSync(ledgerPath(storeDir), "utf8"));
    if (!raw || typeof raw !== "object") return emptyLedger();
    return { ...raw, enabled: raw.enabled !== false, classes: raw.classes ?? {}, pending: raw.pending ?? {} };
  } catch { return emptyLedger(); }
}

/** Read-modify-write under autonomy.json's own lock (never the memory store's). */
export function updateLedger<T>(storeDir: string, fn: (l: Ledger) => T): T {
  return withFileLock(join(storeDir, "autonomy.lock"), "autonomy ledger", () => {
    const ledger = readLedger(storeDir);
    const result = fn(ledger);
    const cutoff = Date.now() - 86_400_000;
    for (const [id, p] of Object.entries(ledger.pending)) if (p.at < cutoff) delete ledger.pending[id];
    atomicWrite(ledgerPath(storeDir), JSON.stringify(ledger, null, 2) + "\n");
    return result;
  });
}

export const hasLedger = (storeDir: string) => existsSync(ledgerPath(storeDir));

/** Cache tiers so PreToolUse never opens the memory store. Called at SessionStart/SessionEnd. */
export function refreshTiers(storeDir: string, profile: ExperienceProfile) {
  updateLedger(storeDir, l => { l.tiers = tiersFor(profile); l.tiersAt = new Date().toISOString(); l.level = profile.level; });
}

const stat = (l: Ledger, key: string): Stat => (l.classes[key] ??= { approved: 0, denied: 0, streak: 0 });

/**
 * PreToolUse: returns the stdout payload, or undefined for "pass" (not risky, or the current prompt explicitly
 * instructed this class). A risky action is ALWAYS asked otherwise, regardless of tier, ledger or `enabled`.
 * Records pending[tool_use_id] (best effort) so the outcome is learned. Only ever returns "ask".
 */
export function preToolUse(storeDir: string, folder: string, sid: string, input: Record<string, unknown>, currentPrompt = ""): string | undefined {
  const risk = classifyRisk(String(input.tool_name ?? ""), input.tool_input, folder);
  if (!risk) return undefined;
  const key = `${risk.cls}@${risk.area}`;
  const ti = (input.tool_input ?? {}) as Record<string, unknown>;
  const what = scrub(String(ti.command ?? ti.file_path ?? ti.notebook_path ?? ti.path ?? ""), 120);
  const instructed = instructs(currentPrompt, risk.cls);
  const id = typeof input.tool_use_id === "string" ? input.tool_use_id : "";
  if (id) try { updateLedger(storeDir, l => { l.pending[id] = { key, at: Date.now(), sid, cmd: what, ...(instructed ? { instructed } : {}) }; }); } catch { /* history only */ }
  if (instructed) return undefined;
  const reason = `Agent V: human approval required for business-critical action (${risk.cls}: ${what || risk.cls}). This is never automated, regardless of experience.`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } });
}

/** History only. PostToolUse for a pending id = approved (confirmed by the user, or instructed); plain failure = neither. */
export function postOutcome(storeDir: string, id: string, failure: boolean) {
  if (!id) return;
  if (!(id in readLedger(storeDir).pending)) return;
  updateLedger(storeDir, l => {
    const p = l.pending[id];
    if (!p) return;
    delete l.pending[id];
    if (failure) return;
    const s = stat(l, p.key);
    s.approved++; s.streak++; s.lastApprovedAt = new Date().toISOString();
    s.lastReason = p.instructed ? "instructed" : "confirmed";
    if (p.instructed) s.instructed = (s.instructed ?? 0) + 1;
  });
}

/**
 * Denial detection. Per the hooks reference, a permission denial fires PreToolUse but NEITHER PostToolUse nor
 * PostToolUseFailure ("Permission denials fire PreToolUse but not this event"), and PermissionDenied only covers
 * auto mode. So a pending id with no follow-up is the only denial signal. It is resolved when the user
 * submits a later prompt in the same session (they moved on); a slow command can't still be pending then in
 * practice. Pending entries left at SessionEnd with no later prompt are dropped, not counted.
 */
export function resolveDenied(storeDir: string, sid: string): { key: string; cmd: string }[] {
  const ledger = readLedger(storeDir);
  if (!Object.values(ledger.pending).some(p => p.sid === sid)) return [];
  return updateLedger(storeDir, l => {
    const out: { key: string; cmd: string }[] = [];
    for (const [id, p] of Object.entries(l.pending)) {
      if (p.sid !== sid) continue;
      delete l.pending[id];
      const s = stat(l, p.key);
      s.denied++; s.streak = 0; s.lastDeniedAt = new Date().toISOString();
      out.push({ key: p.key, cmd: p.cmd ?? "" });
    }
    return out;
  });
}

export function dropPending(storeDir: string, sid: string) {
  if (!Object.values(readLedger(storeDir).pending).some(p => p.sid === sid)) return;
  updateLedger(storeDir, l => { for (const [id, p] of Object.entries(l.pending)) if (p.sid === sid) delete l.pending[id]; });
}

/* ---------------- summaries ---------------- */

export function summary(l: Ledger) {
  return { guidance: l.enabled, tiers: l.tiers ?? {}, humanGated: [...GATED] };
}

const GATE = "Business-critical actions (force-push, protected-branch push, history rewrite, recursive delete, destructive DB, publish/deploy, secrets/CI edits) always require explicit human approval.";
const GUIDANCE: Record<Tier, string> = {
  supervised: "Ask when requirements are ambiguous; check in before large or uncertain changes.",
  guided: "Proceed on routine and previously-proven work without asking; ask on novel or risky changes.",
  independent: "Work end to end without check-ins; before declaring done, verify with a fresh read-only subagent and tests instead of asking the human; still stop for contradictions with recorded rules or high-impact decisions.",
};

/** The SessionStart "Autonomy:" line, tier guidance and the always-on human gate reminder. */
export function formatAutonomy(profile: ExperienceProfile, ledger: Ledger): string[] {
  if (!ledger.enabled) return [GATE];
  const tiers = tiersFor(profile);
  const pct = (a: string) => { const s = profile.areas[a]; return s ? `${s.sessions} sessions, ${Math.round(100 * s.success / s.sessions)}%` : ""; };
  const parts = Object.keys(profile.areas).filter(a => tiers[a] !== "supervised")
    .sort((a, b) => (tiers[b] === "independent" ? 1 : 0) - (tiers[a] === "independent" ? 1 : 0) || profile.areas[b].sessions - profile.areas[a].sessions)
    .slice(0, 4).map(a => `${tiers[a]} in ${a} (${pct(a)})`);
  return [`Autonomy: ${[...parts, "supervised elsewhere"].join(" · ")}.`, GUIDANCE[tiers["*"]], GATE];
}

/** What the gate does at each cached tier: every class always asks. */
export function effective(l: Ledger) {
  const out: { [area: string]: { tier: Tier; alwaysAsk: string[] } } = {};
  for (const [area, tier] of Object.entries(l.tiers ?? { "*": "supervised" as Tier })) out[area] = { tier, alwaysAsk: [...GATED] };
  return out;
}
