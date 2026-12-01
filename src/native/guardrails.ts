import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { jaccard } from "../util/misc.ts";
import { normalized, tokens, type Entry, type Kind, type ProposalEvaluation, type ProposalOptions, type Scope } from "./model.ts";

const NOISE_WORDS = new Set([
  "ok", "okay", "yes", "no", "done", "fixed", "test", "testing", "none", "na", "n/a",
  "thanks", "thank you", "lgtm", "wip", "todo", "check", "hello", "hi", "idk", "same",
]);

const GENERIC_EVIDENCE = new Set(["test", "observed", "note", "notes", "memory", "session", "agent", "chat", "none", "ok"]);
const POLAR_NEG = /\b(?:never|do not|don't|dont|avoid|disable|disabled|deprecated|stop using|must not|cannot|can't|forbid|forbids|without)\b/i;
const POLAR_POS = /\b(?:always|must|prefer|enable|enabled|require|requires|required|default to|only)\b/i;
const POLARITY_FILLER = new Set([
  "always", "never", "must", "should", "shall", "prefer", "avoid", "do", "not", "dont",
  "cannot", "cant", "forbid", "forbids", "disable", "disabled", "enable", "enabled",
  "stop", "please", "only", "require", "requires", "required", "without", "using", "used",
]);

function topicTokens(text: string): Set<string> {
  return new Set(tokens(text).filter(t => !POLARITY_FILLER.has(t)));
}

function sameTopic(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  if (jaccard(a, b) >= 0.5) return true;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const minSize = Math.min(a.size, b.size);
  return inter >= 1 && minSize <= 4 && inter / minSize >= 0.75;
}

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
  const newTopics = topicTokens(statement);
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
      const oldTopics = topicTokens(existing.text);
      const oldNeg = POLAR_NEG.test(existing.text);
      const oldPos = POLAR_POS.test(existing.text);
      // Treat non-negated directives as affirmative when paired against explicit negation on the same topic.
      const oppositePolarity = (newNeg && !newPos && !oldNeg) || (oldNeg && !oldPos && !newNeg) || (newNeg && oldPos && !oldNeg) || (oldNeg && newPos && !newNeg);
      if (oppositePolarity && sameTopic(newTopics, oldTopics)) {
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

const MAX_DIGEST_BYTES = 2 * 1024 * 1024;

function hashRelativeFile(root: string, rel: string): string | undefined {
  if (!rel || rel.startsWith("/") || rel.includes("..")) return undefined;
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + "/")) return undefined;
  if (!existsSync(abs)) return undefined;
  try {
    const st = lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_DIGEST_BYTES) return undefined;
    return createHash("sha256").update(readFileSync(abs)).digest("hex").slice(0, 16);
  } catch {
    return undefined;
  }
}

export function captureFileDigests(files: string[] | undefined, folder: string): Record<string, string> | undefined {
  if (!files?.length || folder === "user") return undefined;
  const root = resolve(folder);
  const digests: Record<string, string> = {};
  for (const rel of files) {
    const hash = hashRelativeFile(root, rel);
    if (hash) digests[rel] = hash;
  }
  return Object.keys(digests).length ? digests : undefined;
}

export function checkEntryStaleness(entry: Pick<Entry, "files" | "fileDigests">, folder: string): { reasons: string[]; missingCount: number; modifiedCount: number } {
  if (!entry.files?.length || folder === "user") return { reasons: [], missingCount: 0, modifiedCount: 0 };
  const root = resolve(folder);
  const reasons: string[] = [];
  let missingCount = 0;
  let modifiedCount = 0;
  for (const rel of entry.files) {
    if (rel.startsWith("/") || rel.includes("..")) continue;
    const abs = resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + "/")) continue;
    if (!existsSync(abs)) {
      reasons.push(`referenced file missing: ${rel}`);
      missingCount++;
      continue;
    }
    const recorded = entry.fileDigests?.[rel];
    if (recorded) {
      const current = hashRelativeFile(root, rel);
      if (current && current !== recorded) {
        reasons.push(`referenced file modified: ${rel}`);
        modifiedCount++;
      }
    }
  }
  return { reasons, missingCount, modifiedCount };
}
