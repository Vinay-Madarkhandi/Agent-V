import { checkEntryStaleness } from "./guardrails.ts";
import { defaultAuthority, defaultCategory, normalized, tokens, type Entry, type Kind, type Status } from "./model.ts";

export { tokens };

export interface ContextOptions {
  limit?: number;
  budgetChars?: number;
  kind?: Kind;
}

export interface SelectExtras {
  ftsScores?: Map<string, number>;
  semanticScores?: Map<string, number>;
  graphRelatedIds?: Set<string>;
  folderPath?: string;
}

export function lastActivityMs(entry: Entry): number {
  const times = [Date.parse(entry.created), ...entry.support.map(s => Date.parse(s.at)), ...entry.feedback.map(f => Date.parse(f.at)),
    ...(entry.recall ? [Date.parse(entry.recall.last)] : [])].filter(Number.isFinite);
  return times.length ? Math.max(...times) : Date.now();
}

const BASE_STABILITY: Record<string, number> = {
  "human-stated": 365, "human-confirmed": 365, "outcome-verified": 120, consolidated: 60, "agent-claimed": 14,
};

/** Memory stability in days: grows with rehearsal (recalls) and confirmed usefulness. */
export function stabilityDays(entry: Entry): number {
  let base = BASE_STABILITY[defaultAuthority(entry)] ?? 14;
  if (entry.kind === "episodic") base = Math.min(base, 45);
  const recalls = entry.recall?.count ?? 0;
  const useful = entry.feedback.filter(f => f.outcome === "useful").length;
  return base * (1 + 0.5 * Math.log(1 + recalls)) * (1 + 0.3 * useful);
}

/** Retention R = exp(-ageDays / stability) since last activity (forgetting curve). */
export function retention(entry: Entry, nowMs = Date.now()): number {
  const ageDays = Math.max(0, (nowMs - lastActivityMs(entry)) / 86_400_000);
  return Math.exp(-ageDays / stabilityDays(entry));
}

export function salience(entry: Entry, nowMs = Date.now()): { factor: number; ageDays: number } {
  const ageDays = Math.max(0, (nowMs - lastActivityMs(entry)) / 86_400_000);
  const recency = entry.priority === "important" ? 0.9 + 0.1 / (1 + ageDays / 90) : 0.35 + 0.65 * retention(entry, nowMs);
  const useful = entry.feedback.filter(f => f.outcome === "useful").length;
  const unhelpful = entry.feedback.filter(f => f.outcome === "unhelpful").length;
  const supportBoost = 1 + 0.15 * Math.log2(Math.max(1, entry.support.length));
  const qualityPenalty = entry.evaluation?.flags.includes("low_specificity") ? 0.75 : 1;
  const signal = Math.max(0.25, (supportBoost + 0.15 * useful - 0.25 * unhelpful) * qualityPenalty);
  return { factor: recency * signal, ageDays };
}

export function select(entries: Entry[], query: string, status: Status, offset: number, options: ContextOptions = {}, extras: SelectExtras = {}) {
  const limit = options.limit ?? 10, budget = options.budgetChars ?? 6000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(budget) || budget < 256 || budget > 32000) {
    throw new Error("invalid context budget or limit");
  }
  if (options.kind !== undefined && !["semantic", "episodic", "procedural"].includes(options.kind)) throw new Error("invalid memory kind");
  const nowMs = Date.now();
  const terms = [...new Set(tokens(query))];
  const docs = entries.filter(e => e.status === status && (!options.kind || e.kind === options.kind));
  const corpus = docs.map(entry => ({
    entry,
    terms: tokens(`${entry.text} ${entry.key ?? ""} ${entry.category ?? ""} ${entry.tags.join(" ")} ${entry.evidence} ${(entry.files ?? []).join(" ")} ${entry.appliesWhen ?? ""} ${entry.notWhen ?? ""}`),
  }));
  const avg = corpus.reduce((sum, d) => sum + d.terms.length, 0) / Math.max(1, corpus.length);
  const df = new Map(terms.map(term => [term, corpus.filter(d => d.terms.includes(term)).length]));

  // Same-scope duplicate keys are genuine conflicts; cross-scope (folder vs user) lets folder override user.
  const activeKeyed = docs.filter(e => e.key && (!e.expiresAt || Date.parse(e.expiresAt) > nowMs));
  const scopedSubjects = new Map<string, Entry[]>();
  const folderByKey = new Map<string, Entry[]>();
  const userByKey = new Map<string, Entry[]>();
  for (const e of activeKeyed) {
    const sk = `${e.scope}:${e.key!}`;
    scopedSubjects.set(sk, [...(scopedSubjects.get(sk) ?? []), e]);
    if (e.scope === "folder") folderByKey.set(e.key!, [...(folderByKey.get(e.key!) ?? []), e]);
    else userByKey.set(e.key!, [...(userByKey.get(e.key!) ?? []), e]);
  }
  const allConflicts = [...scopedSubjects].filter(([, values]) => new Set(values.map(e => normalized(e.text))).size > 1)
    .map(([scopeKey, values]) => ({ key: scopeKey.slice(scopeKey.indexOf(":") + 1), scope: values[0].scope, ids: values.map(e => e.id) }));
  const conflicts = allConflicts.slice(0, 20);
  const conflicted = new Set(allConflicts.flatMap(c => c.ids));

  const overrides: { key: string; winnerId: string; overriddenId: string }[] = [];
  const overriddenUser = new Set<string>();
  if (status === "accepted") {
    for (const [key, folderEntries] of folderByKey) {
      const winner = folderEntries.find(e => !conflicted.has(e.id));
      if (!winner) continue;
      for (const u of userByKey.get(key) ?? []) {
        if (normalized(u.text) !== normalized(winner.text)) {
          overriddenUser.add(u.id);
          overrides.push({ key, winnerId: winner.id, overriddenId: u.id });
        }
      }
    }
  }

  const excluded: { id: string; reason: string }[] = [];
  const staleWarnings: { id: string; reasons: string[] }[] = [];
  const ranked = corpus.flatMap(({ entry, terms: doc }) => {
    if (status === "accepted") {
      const reason = entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs ? "expired" :
        entry.feedback.some(f => f.outcome === "contradicted") ? "needs review after contradictory feedback" :
        conflicted.has(entry.id) ? "conflicting subject" :
        overriddenUser.has(entry.id) ? "overridden by folder scope" : undefined;
      if (reason) { excluded.push({ id: entry.id, reason }); return []; }
    }
    const matches = terms.filter(t => doc.includes(t));
    const ftsRank = extras.ftsScores?.get(entry.id);
    const semSim = extras.semanticScores?.get(entry.id);
    const graphNeighbor = extras.graphRelatedIds?.has(entry.id) ?? false;
    if (terms.length && !matches.length && ftsRank === undefined && semSim === undefined && !graphNeighbor && (entry.priority !== "important" || status !== "accepted")) {
      return [];
    }

    const bm25 = matches.reduce((sum, term) => {
      const tf = doc.filter(t => t === term).length;
      const idf = Math.log(1 + (corpus.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      return sum + idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * doc.length / Math.max(1, avg)));
    }, 0);
    const lexicalScore = Math.max(bm25, ftsRank ?? 0);
    const semanticBoost = semSim !== undefined ? semSim * 0.85 : 0;
    const directScore = lexicalScore > 0 ? lexicalScore + semanticBoost : semanticBoost;
    const effectiveMatch = directScore > 0 ? directScore : (graphNeighbor ? 0.35 : 0);
    const { factor, ageDays } = salience(entry, nowMs);
    const stale = extras.folderPath ? checkEntryStaleness(entry, extras.folderPath) : { reasons: [], missingCount: 0, modifiedCount: 0 };
    if (stale.reasons.length) staleWarnings.push({ id: entry.id, reasons: stale.reasons });
    const staleMultiplier = stale.missingCount > 0 ? 0.6 : (stale.modifiedCount > 0 ? 0.8 : 1);
    const score = (terms.length ? (effectiveMatch > 0 ? effectiveMatch * factor : 0.01 * factor) : factor) * staleMultiplier;

    const matchLabel = matches.length
      ? `matched: ${matches.slice(0, 8).join(", ")}`
      : ftsRank !== undefined
        ? "matched: stemmed FTS5 index"
        : semSim !== undefined
          ? `matched: semantic similarity (${semSim.toFixed(2)})`
          : graphNeighbor
            ? "graph-linked context"
            : "important context";
    const reasons = [
      entry.priority === "important" ? "explicitly important" : "normal priority",
      terms.length ? matchLabel : (ageDays < 1 ? "recent context" : "salient context"),
      `${entry.scope} scope`,
      `${entry.kind} memory`,
      ...(stale.reasons.length ? stale.reasons.map(s => `STALE (${s})`) : []),
    ];
    return [{ entry, score, reasons }];
  }).sort((a, b) =>
    Number(b.entry.priority === "important") - Number(a.entry.priority === "important") ||
    b.score - a.score ||
    b.entry.created.localeCompare(a.entry.created) ||
    a.entry.id.localeCompare(b.entry.id),
  );

  let used = 0, cursor = offset, importantOmittedCount = 0;
  const chosen: ReturnType<typeof view>[] = [], explanations: { id: string; score: number; reasons: string[] }[] = [];
  for (; cursor < ranked.length && chosen.length < limit; cursor++) {
    const r = ranked[cursor], entry = view(r.entry), size = JSON.stringify(entry).length;
    if (size > budget) {
      if (entry.priority === "important") importantOmittedCount++;
      excluded.push({ id: entry.id, reason: "exceeds context character budget; retrieve individually" });
      continue;
    }
    if (used + size > budget) {
      excluded.push({ id: entry.id, reason: "context character budget; page via nextOffset" });
      importantOmittedCount += ranked.slice(cursor).filter(x => x.entry.priority === "important").length;
      break;
    }
    chosen.push(entry);
    used += size;
    explanations.push({ id: entry.id, score: Number(r.score.toFixed(4)), reasons: r.reasons });
  }
  return {
    total: ranked.length,
    entries: chosen,
    explanations,
    conflicts,
    conflictCount: allConflicts.length,
    overrides: overrides.slice(0, 20),
    excluded: excluded.slice(0, 20),
    excludedCount: excluded.length,
    ...(staleWarnings.length ? { staleWarnings: staleWarnings.slice(0, 20) } : {}),
    budget: { limitChars: budget, usedChars: used, importantOmittedCount },
    nextOffset: cursor < ranked.length ? cursor : null,
  };
}

/** A compact projection; the durable evidence history remains in the store. */
export function view(entry: Entry) {
  const { support, feedback, ...record } = entry;
  return {
    ...record,
    category: entry.category ?? defaultCategory(entry.kind),
    authority: defaultAuthority(entry),
    origin: entry.origin ?? "observed",
    supportCount: support.length,
    sourceSessions: [...new Set(support.flatMap(s => s.sessionId ? [s.sessionId] : []))].slice(-5),
    feedbackCounts: {
      useful: feedback.filter(f => f.outcome === "useful").length,
      unhelpful: feedback.filter(f => f.outcome === "unhelpful").length,
      contradicted: feedback.filter(f => f.outcome === "contradicted").length,
    },
    needsReview: feedback.some(f => f.outcome === "contradicted") || (entry.contradicts?.length ?? 0) > 0,
  };
}
