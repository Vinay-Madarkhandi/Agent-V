// Earned autonomy with a hard human gate. Tiers (supervised/guided/independent) only steer how independently
// the agent works on routine things. Business-critical ("human-gated") actions ALWAYS get permissionDecision
// "ask" at every tier, whatever the ledger says, unless the user's CURRENT prompt explicitly asked for that same
// class of action. The hook never returns allow or deny, so Claude's own permission flow is untouched.
// Unrecognised actions and errors mean "pass": no output, Claude Code behaves exactly as without us.
//
// STANCE: this is a best-effort guardrail on Claude Code's tools, NOT a sandbox. Claude Code's own permission
// system and sandbox remain the hard boundary. The classifier parses shell text heuristically; commands it cannot
// see into (eval, $(...), pipes into a shell, ssh/su -c, interpreter one-liners) fail closed to "ask" whenever
// the raw text also contains a danger token (rm, push, drop, delete, publish, deploy, ...). A user instruction
// only waives the ask for an action whose class AND signature (tool, target, table, branch) it names, in an
// imperative, non-negated, non-question sentence of the CURRENT prompt, and only until the next prompt. Every
// target of the call must be named; empty signatures and broad targets (/, ., .., ~, $HOME, globs, absolute
// paths outside the project) are never authorized.
//
// EXPLICITLY OUT OF SCOPE (not detected): variable indirection ($CMD, $(...) without a danger token), shell
// aliases and functions, arbitrary script contents (only release-like script NAMES are gated), `npm run` script
// bodies (only script names such as deploy/release/publish/prod* are gated; package.json is never read), and
// container exec payloads (docker/kubectl exec, ssh remote commands beyond the opaque danger-token check).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { scrub } from "./working.ts";
import { ensureStoreIgnore } from "./store.ts";
import { authorizes, classifyAll, grantCovers, UNGRANTABLE, type Grant, type Risk } from "./risk.ts";
import { areaOf, LEVELS, type ExperienceProfile } from "./experience.ts";

export type Tier = "supervised" | "guided" | "independent";
export type Decision = "ask" | "pass";
export interface Stat { approved: number; denied: number; streak: number; instructed?: number; granted?: number; lastReason?: string; lastApprovedAt?: string; lastDeniedAt?: string }
export interface Pending { key: string; keys?: string[]; at: number; sid?: string; cmd?: string; instructed?: boolean; granted?: boolean }
export type { Grant };
export interface Ledger {
  /** Tier-based behaviour guidance on/off. NEVER affects the human gate. */
  enabled: boolean;
  classes: { [key: string]: Stat };
  pending: { [toolUseId: string]: Pending };
  tiers?: { [area: string]: Tier };
  tiersAt?: string;
  level?: string;
  /** Standing approvals set by the human with `agent-v native autonomy allow`. Never writable by the agent (see risk.ts grant-approval). */
  grants?: Grant[];
}

export const CLASSES = ["git-force-push", "git-history-rewrite", "recursive-delete", "db-destructive", "publish-deploy", "sensitive-edit", "opaque-risky", "grant-approval"] as const;
/** Classes a standing approval may name. */
export const GRANTABLE: readonly string[] = CLASSES.filter(c => !UNGRANTABLE.includes(c));
/** Every class is human-gated: always asks, at every tier. */
export const GATED: readonly string[] = CLASSES;

/* ---------------- risk classifier (see risk.ts) ---------------- */

/** First risk of a tool call (area and class only); null when routine. */
export function classifyRisk(toolName: string, toolInput: unknown, folder: string): { cls: string; area: string } | null {
  const r = classifyAll(toolName, toolInput, folder)[0];
  return r ? { cls: r.cls, area: r.area } : null;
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

/* ---------------- ledger storage ---------------- */

const ledgerPath = (storeDir: string) => join(storeDir, "autonomy.json");
const emptyLedger = (): Ledger => ({ enabled: true, classes: {}, pending: {} });

export function readLedger(storeDir: string): Ledger {
  try {
    const raw = JSON.parse(readFileSync(ledgerPath(storeDir), "utf8"));
    if (!raw || typeof raw !== "object") return emptyLedger();
    return { ...raw, enabled: raw.enabled !== false, classes: raw.classes ?? {}, pending: raw.pending ?? {}, ...(Array.isArray(raw.grants) ? { grants: raw.grants.filter((g: unknown) => g && typeof g === "object" && typeof (g as Grant).cls === "string") } : {}) };
  } catch { return emptyLedger(); }
}

/** Read-modify-write under autonomy.json's own lock (never the memory store's). */
export function updateLedger<T>(storeDir: string, fn: (l: Ledger) => T): T {
  ensureStoreIgnore(storeDir); // never leave an untracked .agent-v behind in a git repo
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
  const risks = classifyAll(String(input.tool_name ?? ""), input.tool_input, folder);
  if (!risks.length) return undefined;
  const keys = [...new Set(risks.map(r => `${r.cls}@${r.area}`))];
  const ti = (input.tool_input ?? {}) as Record<string, unknown>;
  const what = scrub(String(ti.command ?? ti.file_path ?? ti.notebook_path ?? ti.path ?? ""), 120);
  // The exception applies only when every risky part is covered by a human standing approval or by the prompt.
  const grants = readLedger(storeDir).grants ?? [];
  const byGrant = (r: Risk) => grants.some(g => grantCovers(g, r));
  const covered = risks.every(r => byGrant(r) || authorizes(currentPrompt, r));
  const granted = covered && risks.some(r => byGrant(r) && !authorizes(currentPrompt, r));
  const instructed = covered && !granted;
  const id = typeof input.tool_use_id === "string" ? input.tool_use_id : "";
  if (id) try { updateLedger(storeDir, l => { l.pending[id] = { key: keys[0], keys, at: Date.now(), sid, cmd: what, ...(instructed ? { instructed } : {}), ...(granted ? { granted } : {}) }; }); } catch { /* history only */ }
  if (covered) return undefined;
  const classes = [...new Set(risks.map(r => r.cls))].join(", ");
  const notes = [...new Set(risks.map(r => r.note).filter(Boolean))].join(" ");
  const hint = grantHint(risks);
  const reason = `Agent V: human approval required for business-critical action (${classes}: ${what || classes}). This is never automated, regardless of experience.${notes ? " " + notes : ""}${hint ? " " + hint : ""}`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } });
}

/** The "approve permanently" hint for the first grantable risk; none when only ungrantable risks asked. */
function grantHint(risks: Risk[]): string {
  if (risks.some(r => r.cls === "grant-approval")) return "Standing approvals can only be granted by you, in your own terminal.";
  const r = risks.find(x => !x.never && !UNGRANTABLE.includes(x.cls) && !x.sig.includes("\0never"));
  if (!r) return "";
  const area = r.path ? "@" + r.path.split("/")[0] : "";
  return `To approve this kind of action permanently: agent-v native autonomy allow ${r.cls}${area}`;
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
    for (const key of p.keys ?? [p.key]) {
      const s = stat(l, key);
      s.approved++; s.streak++; s.lastApprovedAt = new Date().toISOString();
      s.lastReason = p.granted ? "granted" : p.instructed ? "instructed" : "confirmed";
      if (p.granted) s.granted = (s.granted ?? 0) + 1;
      if (p.instructed) s.instructed = (s.instructed ?? 0) + 1;
    }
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
      for (const key of p.keys ?? [p.key]) {
        const s = stat(l, key);
        s.denied++; s.streak = 0; s.lastDeniedAt = new Date().toISOString();
        out.push({ key, cmd: p.cmd ?? "" });
      }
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

const GATE = "Business-critical actions (force-push, history rewrite, recursive delete, destructive DB, publish/deploy, secrets/CI edits) always require explicit human approval.";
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

const grantLabel = (g: Grant) => {
  const ci = g.cls === "sensitive-edit" && g.area && /^(\.github|\.gitlab|\.circleci|\.gitlab-ci\.yml|\.travis\.yml|jenkinsfile|azure-pipelines\.yml|bitbucket-pipelines\.yml|appveyor\.yml)$/i.test(g.area);
  const base = ci ? `CI files (${g.area})` : g.cls === "publish-deploy" ? (g.target ? `deploys (${g.target})` : "deploys") : g.cls === "git-force-push" ? "force-push" : `${g.cls}${g.area ? ` (${g.area})` : ""}${g.target ? `:${g.target}` : ""}`;
  return g.expiresAt ? `${base} until ${g.expiresAt.slice(0, 10)}` : base;
};
export const activeGrants = (l: Ledger, now = Date.now()): Grant[] => (l.grants ?? []).filter(g => g.expiresAt === undefined || Date.parse(g.expiresAt) > now);
/** SessionStart line: the human's active standing approvals, or undefined when none. */
export function formatGrants(l: Ledger): string | undefined {
  const gs = activeGrants(l);
  if (!gs.length) return undefined;
  const shown = gs.slice(0, 4).map(grantLabel);
  return `Standing approvals: ${shown.join("; ")}${gs.length > 4 ? `; +${gs.length - 4} more` : ""}.`;
}

/** What the gate does at each cached tier: every class always asks. */
export function effective(l: Ledger) {
  const out: { [area: string]: { tier: Tier; alwaysAsk: string[] } } = {};
  for (const [area, tier] of Object.entries(l.tiers ?? { "*": "supervised" as Tier })) out[area] = { tier, alwaysAsk: [...GATED] };
  return out;
}
