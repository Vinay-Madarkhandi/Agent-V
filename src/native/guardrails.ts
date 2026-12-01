import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { jaccard } from "../util/misc.ts";
import { normalized, tokens, type Entry, type Kind, type ProposalEvaluation, type ProposalOptions, type Scope } from "./model.ts";

const NOISE_WORDS = new Set([
  "ok", "okay", "yes", "no", "done", "fixed", "test", "testing", "none", "na", "n/a",
  "thanks", "thank you", "lgtm", "wip", "todo", "check", "hello", "hi", "idk", "same",
]);

const GENERIC_EVIDENCE = new Set(["test", "observed", "note", "notes", "memory", "session", "agent", "chat", "none", "ok"]);
const POLAR_NEG = /\b(?:never|do not|don't|avoid|disable|deprecated|stop using|must not|cannot|forbid)\b/i;
const POLAR_POS = /\b(?:always|must|prefer|enable|require|use|default to)\b/i;

export function projectSpecificTerms(text: string, folder?: string): string[] {
  const hits = new Set<string>();
  const add = (re: RegExp) => {
    for (const m of text.match(re) ?? []) hits.add(m);
  };
  add(/(?:^|[\s(])(?:[A-Za-z0-9_.-]+\/){1,}[A-Za-z0-9_.-]+/g);
  add(/\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|json|toml|ya?ml|sql|gradle|env|pem|key)\b/g);
  add(/\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g);
  add(/\b[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,}\b/g);
  add(/https?:\/\/\S+|\b[\w-]+\.(?:internal|local|corp|lan|home)\b/gi);
  add(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g);
  const cleanHits = [...hits].map(h => h.trim().replace(/^[(\s]+|[)\s]+$/g, "")).filter(Boolean);
  const out = new Set<string>(cleanHits);
  if (folder) {
    const base = basename(folder);
    if (base.length >= 4 && !["home", "root", "user", "work", "code", "repo", "tmp"].includes(base.toLowerCase())) {
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\b${escaped}\\b`, "i").test(text)) out.add(base);
    }
  }
  return [...out].sort();
}

export function checkProposalAdmission(
  statement: string,
  evidence: string,
  options: ProposalOptions,
  scope: Scope,
  folder: string,
  existingEntries: Entry[],
): { evaluation: ProposalEvaluation; contradictions: Entry[] } {
  const normText = normalized(statement);
  const compactChars = normText.replace(/\s+/g, "");
  if (NOISE_WORDS.has(normText) || compactChars.length < 4) {
    throw new Error("learning text is too generic or trivial to store as durable memory");
  }
  if (compactChars.length >= 6 && new Set(compactChars).size <= 2) {
    throw new Error("learning text lacks meaningful signal (repetitive characters)");
  }
  const lines = statement.split(/\r?\n/);
  const stackOrDiffLines = lines.filter(l => /^\s*(?:at\s+\S+|@@\s|\+\+\+\s|---\s|diff --git)/.test(l)).length;
  if (lines.length > 24 && stackOrDiffLines >= 6) {
    throw new Error("store concise distilled lessons instead of raw transcripts, diffs, or stack traces");
  }

  if (scope === "user" && !options.allowProjectTerms) {
    const leaks = projectSpecificTerms(`${statement} ${evidence}`, folder);
    if (leaks.length) {
      throw new Error(
        `personal (user) memory blocked project-specific terms (${leaks.slice(0, 4).join(", ")}); use folder scope or generalize`,
      );
    }
  }

  const toks = tokens(statement);
  const evToks = tokens(evidence);
  const flags: string[] = [];
  let score = 0.45;
  if (toks.length >= 4) score += 0.2;
  else flags.push("low_specificity");
  if (toks.length >= 8) score += 0.1;
  if (options.key) score += 0.1;
  if (evToks.length >= 2 && !GENERIC_EVIDENCE.has(normalized(evidence))) score += 0.1;
  else flags.push("generic_evidence");
  if (options.files?.length || options.appliesWhen) score += 0.05;

  const kind: Kind = options.kind ?? "semantic";
  const sameScopeLive = existingEntries.filter(e => e.scope === scope && (e.status === "accepted" || e.status === "candidate"));
  const newSet = new Set(toks);
  const newNeg = POLAR_NEG.test(statement);
  const newPos = POLAR_POS.test(statement);

  const contradictions: Entry[] = [];
  for (const existing of sameScopeLive) {
    if (existing.id === options.supersedes) continue;
    if (normalized(existing.text) === normText) continue;
    if (options.key && existing.key && existing.key === options.key && !options.key.startsWith("session:")) {
      contradictions.push(existing);
      continue;
    }
    if (kind === existing.kind && kind !== "episodic") {
      const oldSet = new Set(tokens(existing.text));
      const sim = jaccard(newSet, oldSet);
      const oldNeg = POLAR_NEG.test(existing.text);
      const oldPos = POLAR_POS.test(existing.text);
      const oppositePolarity = (newNeg && oldPos && !oldNeg) || (oldNeg && newPos && !newNeg);
      if (sim >= 0.55 && oppositePolarity) {
        contradictions.push(existing);
      }
    }
  }

  if (contradictions.length) flags.push("contradiction_with_existing");
  if (options.priority === "important" && (options.category === "correction" || options.category === "constraint")) {
    flags.push("high_impact_rule");
  }

  const clampedScore = Number(Math.min(1, Math.max(0.1, score)).toFixed(2));
  const needsHumanReview = contradictions.length > 0 || (options.priority === "important" && scope === "user");
  const decision: ProposalEvaluation["decision"] = contradictions.length ? "contradiction_flagged" : "stored";
  const reason = contradictions.length
    ? `Contradicts ${contradictions.length} existing ${scope} entry/entries (${contradictions.map(c => c.id).slice(0, 3).join(", ")}); human review or explicit supersession required.`
    : flags.includes("low_specificity")
      ? "Stored as candidate with low-specificity warning; needs corroboration or human review."
      : "Passed secret, noise, and scope-isolation guardrails as an unverified candidate.";

  return {
    contradictions,
    evaluation: {
      decision,
      score: clampedScore,
      flags,
      needsHumanReview,
      ...(contradictions.length ? { contradicts: contradictions.map(c => c.id) } : {}),
      reason,
    },
  };
}

export function checkEntryStaleness(entry: Pick<Entry, "files">, folder: string): string[] {
  if (!entry.files?.length || folder === "user") return [];
  const root = resolve(folder);
  const missing: string[] = [];
  for (const rel of entry.files) {
    if (rel.startsWith("/") || rel.includes("..")) continue;
    if (!existsSync(join(root, rel))) missing.push(`referenced file missing: ${rel}`);
  }
  return missing;
}
