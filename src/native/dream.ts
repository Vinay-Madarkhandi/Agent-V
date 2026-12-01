import { randomUUID } from "node:crypto";
import { jaccard } from "../util/misc.ts";
import { normalized, tokens, type Document, type Entry } from "./model.ts";
import { retention } from "./retrieval.ts";

export interface DreamOptions {
  staleDays?: number;
  nowMs?: number;
}

export interface DreamReport {
  expired: number;
  contradicted: number;
  deduplicated: number;
  promoted: number;
  pruned: number;
  faded: number;
  generalized: number;
  activeCount: number;
  candidateCount: number;
}

const rankForSurvival = (a: Entry, b: Entry): number => {
  const statusWeight = (e: Entry) => (e.status === "accepted" ? 2 : 1);
  const originWeight = (e: Entry) => (e.origin === "human" ? 3 : e.origin === "outcome" ? 2 : 1);
  const usefulCount = (e: Entry) => e.feedback.filter(f => f.outcome === "useful").length;
  return (
    statusWeight(b) - statusWeight(a) ||
    Number(b.priority === "important") - Number(a.priority === "important") ||
    originWeight(b) - originWeight(a) ||
    (b.support.length + usefulCount(b)) - (a.support.length + usefulCount(a)) ||
    a.created.localeCompare(b.created) ||
    a.id.localeCompare(b.id)
  );
};

function mergeInto(survivor: Entry, duplicate: Entry, now: string): void {
  for (const s of duplicate.support) {
    if (!survivor.support.some(x => normalized(x.evidence) === normalized(s.evidence) && x.sessionId === s.sessionId)) {
      survivor.support.push(s);
    }
  }
  for (const f of duplicate.feedback) {
    if (!survivor.feedback.some(x => x.outcome === f.outcome && normalized(x.evidence) === normalized(f.evidence))) {
      survivor.feedback.push(f);
    }
  }
  survivor.tags = [...new Set([...survivor.tags, ...duplicate.tags])].sort();
  if (duplicate.files?.length) survivor.files = [...new Set([...(survivor.files ?? []), ...duplicate.files])];
  if (duplicate.priority === "important") survivor.priority = "important";
  if (!survivor.key && duplicate.key) survivor.key = duplicate.key;
  if (!survivor.category && duplicate.category) survivor.category = duplicate.category;
  if (!survivor.appliesWhen && duplicate.appliesWhen) survivor.appliesWhen = duplicate.appliesWhen;
  if (!survivor.notWhen && duplicate.notWhen) survivor.notWhen = duplicate.notWhen;
  duplicate.status = "superseded";
  duplicate.supersededBy = survivor.id;
  duplicate.decided = now;
}

function nearDuplicate(a: Entry, b: Entry, aTokens: Set<string>, bTokens: Set<string>): boolean {
  if (a.kind !== b.kind || a.scope !== b.scope) return false;
  if (a.key && b.key && a.key !== b.key) return false;
  if (normalized(a.text) === normalized(b.text)) return true;
  if (aTokens.size < 4 || bTokens.size < 4) return false;
  return jaccard(aTokens, bTokens) >= 0.85;
}

const GENERIC_TOKENS = new Set("task outcome success failure partial session when failed resolved by ran command".split(" "));

const PATTERN_DEPENDS_CAP = 12;
const CORRECTION_REVIEW_REASON = (n: number) => `User repeatedly corrected this across ${n} sessions; confirm as a rule?`;

/**
 * Cluster live lesson episodes (never session summaries) and distil recurring patterns.
 * A pattern keeps one identity: later runs update the live pattern whose dependsOn intersects the cluster.
 * Returns the number of new patterns created.
 */
function generalizeEpisodes(data: Document, now: string): number {
  const episodes = data.entries
    .filter(e => e.kind === "episodic" && (e.status === "candidate" || e.status === "accepted") && !e.key?.startsWith("session:") && !e.tags.includes("generalized"))
    .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
  const toks = new Map(episodes.map(e => [e.id, new Set(tokens(e.text).filter(t => !GENERIC_TOKENS.has(t)))]));
  const related = (a: Entry, b: Entry) =>
    jaccard(toks.get(a.id)!, toks.get(b.id)!) >= 0.35 ||
    (a.tags.includes("recovery") && b.tags.includes("recovery") && (a.files ?? []).some(f => (b.files ?? []).includes(f)));
  const clusters: Entry[][] = [];
  for (const e of episodes) {
    const home = clusters.find(c => related(c[0], e));
    if (home) home.push(e); else clusters.push([e]);
  }
  const keys = new Set(data.entries.flatMap(e => e.key ? [e.key] : []));
  const createdAt = new Map(data.entries.map(e => [e.id, e.created]));
  const patterns = data.entries.filter(e => e.tags.includes("generalized") && (e.status === "candidate" || e.status === "accepted"));
  let created = 0;
  for (const cluster of clusters) {
    const sessionIds = new Set(cluster.flatMap(e => e.support.flatMap(s => s.sessionId ? [s.sessionId] : [])));
    if (sessionIds.size < 3) continue;
    const ids = cluster.map(e => e.id);
    const recovery = cluster.some(e => e.tags.includes("recovery"));
    const corrected = cluster.some(e => e.tags.includes("user-correction"));
    const best = cluster.slice().sort((a, b) => b.support.length - a.support.length || a.created.localeCompare(b.created))[0];
    const evidenceFor = (sessionId: string) => cluster.flatMap(e => e.support).find(x => x.sessionId === sessionId)!.evidence;
    const files = [...new Set(cluster.flatMap(e => e.files ?? []))].slice(0, 20);

    let pattern = patterns.find(p => (p.dependsOn ?? []).some(id => ids.includes(id)));
    if (!pattern) {
      const key = `pattern:${cluster[0].id}`;
      if (keys.has(key)) continue;
      pattern = {
        id: randomUUID(), text: "", evidence: "", status: "candidate", created: now,
        kind: recovery ? "procedural" : "semantic", category: recovery ? "procedure" : "fact",
        authority: "consolidated", scope: cluster[0].scope, origin: "consolidated", key,
        tags: ["generalized"], priority: "normal", dependsOn: [], support: [], feedback: [],
      };
      data.entries.push(pattern);
      patterns.push(pattern);
      keys.add(key);
      created++;
    }
    const known = new Set(pattern.support.flatMap(s => s.sessionId ? [s.sessionId] : []));
    for (const sessionId of sessionIds) if (!known.has(sessionId)) pattern.support.push({ evidence: evidenceFor(sessionId), at: now, sessionId });
    const total = new Set(pattern.support.flatMap(s => s.sessionId ? [s.sessionId] : [])).size;
    const merged = [...new Set([...(pattern.dependsOn ?? []), ...ids])]
      .sort((a, b) => (createdAt.get(a) ?? "").localeCompare(createdAt.get(b) ?? "") || a.localeCompare(b));
    pattern.dependsOn = merged.slice(-PATTERN_DEPENDS_CAP);
    pattern.text = `Recurring pattern across ${total} sessions: ${best.text}`.slice(0, 600);
    pattern.evidence = `Generalized during dreaming from episodes ${pattern.dependsOn.join(", ")}`.slice(0, 2000);
    if (files.length) pattern.files = [...new Set([...(pattern.files ?? []), ...files])].slice(0, 20);
    if (corrected) {
      if (!pattern.tags.includes("user-correction")) pattern.tags = [...pattern.tags, "user-correction"].sort();
      pattern.evaluation = {
        decision: "stored", score: pattern.evaluation?.score ?? 0, flags: [...new Set([...(pattern.evaluation?.flags ?? []), "user-correction"])],
        needsHumanReview: true, reason: CORRECTION_REVIEW_REASON(total),
      };
    }
  }
  return created;
}

/**
 * Consolidate a native memory document atomically:
 * expire past-due entries, retire repeatedly contradicted items,
 * deduplicate overlapping memories, promote proven observations, and prune stale noise.
 */
export function dreamDocument(data: Document, options: DreamOptions = {}): DreamReport {
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const staleMs = Math.max(1, options.staleDays ?? 30) * 86_400_000;
  let expired = 0, contradicted = 0, deduplicated = 0, promoted = 0, pruned = 0, faded = 0, generalized = 0;

  for (const entry of data.entries) {
    if (entry.status !== "candidate" && entry.status !== "accepted") continue;
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs) {
      entry.status = "invalidated";
      entry.reason = "expired";
      entry.decided = now;
      expired++;
      continue;
    }
    const useful = entry.feedback.filter(f => f.outcome === "useful").length;
    const contra = entry.feedback.filter(f => f.outcome === "contradicted").length;
    if (contra >= 2 && contra > useful) {
      entry.status = "invalidated";
      entry.reason = "contradicted by repeated evidence";
      entry.decided = now;
      contradicted++;
    }
  }

  const live = data.entries.filter(e => e.status === "candidate" || e.status === "accepted").sort(rankForSurvival);
  const tokenMap = new Map(live.map(e => [e.id, new Set(tokens(e.text))]));
  const retiredIds = new Set<string>();
  for (let i = 0; i < live.length; i++) {
    const survivor = live[i];
    if (retiredIds.has(survivor.id)) continue;
    for (let j = i + 1; j < live.length; j++) {
      const other = live[j];
      if (retiredIds.has(other.id)) continue;
      if (nearDuplicate(survivor, other, tokenMap.get(survivor.id)!, tokenMap.get(other.id)!)) {
        mergeInto(survivor, other, now);
        retiredIds.add(other.id);
        deduplicated++;
      }
    }
  }

  generalized = generalizeEpisodes(data, now);

  const entryById = new Map(data.entries.map(e => [e.id, e]));
  const successSessions = new Set(data.sessions.filter(s => s.status === "completed" && s.outcome === "success").map(s => s.id));
  const acceptedKeys = new Set(data.entries.filter(e => e.status === "accepted" && e.key).map(e => e.key!));

  for (const entry of data.entries) {
    if (entry.status !== "candidate") continue;
    const useful = entry.feedback.filter(f => f.outcome === "useful").length;
    const unhelpful = entry.feedback.filter(f => f.outcome === "unhelpful").length;
    const contra = entry.feedback.filter(f => f.outcome === "contradicted").length;
    const activeContradiction = (entry.contradicts ?? []).some(id => entryById.get(id)?.status === "accepted");
    if (contra > 0 || unhelpful > useful || activeContradiction) continue;
    if (entry.key && acceptedKeys.has(entry.key)) continue;

    // High-impact rules (personal scope, explicit important priority, constraints/corrections, or flagged candidates)
    // require explicit human confirmation and must not auto-promote during dreaming.
    const highImpact =
      entry.scope === "user" ||
      entry.priority === "important" ||
      entry.category === "constraint" ||
      entry.category === "correction" ||
      entry.evaluation?.needsHumanReview === true;
    if (highImpact) continue;

    // A passing session verifies work, not a guessed interpretation of what the user meant.
    const unverifiedSignal = entry.tags.includes("user-correction");
    const fromSuccess = !unverifiedSignal && !entry.tags.includes("generalized") && entry.support.some(s => s.sessionId && successSessions.has(s.sessionId));
    const uniqueSessions = new Set(entry.support.flatMap(s => s.sessionId ? [s.sessionId] : [])).size;
    if (fromSuccess || (uniqueSessions >= 2 && unhelpful === 0)) {
      entry.status = "accepted";
      entry.origin = fromSuccess ? "outcome" : "consolidated";
      entry.authority = fromSuccess ? "outcome-verified" : "consolidated";
      entry.decided = now;
      if (entry.key) acceptedKeys.add(entry.key);
      promoted++;
    }
  }

  for (const entry of data.entries) {
    if (entry.status !== "candidate") continue;
    const useful = entry.feedback.filter(f => f.outcome === "useful").length;
    const ageMs = nowMs - Date.parse(entry.created);
    if (entry.priority !== "important" && entry.support.length <= 1 && useful === 0 && ageMs > staleMs) {
      entry.status = "invalidated";
      entry.reason = "stale unconfirmed observation";
      entry.decided = now;
      pruned++;
      continue;
    }
    if (entry.priority !== "important" && useful === 0 && retention(entry, nowMs) < 0.05) {
      entry.status = "invalidated";
      entry.reason = "faded: not reinforced";
      entry.decided = now;
      faded++;
    }
  }

  for (const entry of data.entries) {
    if (entry.status !== "accepted" || entry.kind !== "episodic" || entry.origin === "human") continue;
    if (entry.priority === "important" || entry.category === "constraint" || entry.category === "correction") continue;
    if (retention(entry, nowMs) < 0.02) {
      entry.status = "invalidated";
      entry.reason = "faded episode; lesson retained in generalized memory if any";
      entry.decided = now;
      faded++;
    }
  }

  data.meta = { ...data.meta, lastDream: now };

  return {
    expired,
    contradicted,
    deduplicated,
    promoted,
    pruned,
    faded,
    generalized,
    activeCount: data.entries.filter(e => e.status === "accepted").length,
    candidateCount: data.entries.filter(e => e.status === "candidate").length,
  };
}
