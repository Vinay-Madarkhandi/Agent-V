import { normalized, type Entry, type Kind, type Status } from "./model.ts";
const stop = new Set("a an and are as at be by for from in is it of on or that the this to use with".split(" "));
export const tokens = (s: string): string[] => (s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(t => !stop.has(t));
export interface ContextOptions { limit?: number; budgetChars?: number; kind?: Kind }
export function select(entries: Entry[], query: string, status: Status, offset: number, options: ContextOptions = {}) {
  const limit = options.limit ?? 10, budget = options.budgetChars ?? 6000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(budget) || budget < 256 || budget > 32000) throw new Error("invalid context budget or limit");
  if (options.kind !== undefined && !["semantic", "episodic", "procedural"].includes(options.kind)) throw new Error("invalid memory kind");
  const terms = [...new Set(tokens(query))];
  const docs = entries.filter(e => e.status === status && (!options.kind || e.kind === options.kind));
  const corpus = docs.map(entry => ({ entry, terms: tokens(`${entry.text} ${entry.key ?? ""} ${entry.tags.join(" ")} ${entry.evidence}`) }));
  const avg = corpus.reduce((sum, d) => sum + d.terms.length, 0) / Math.max(1, corpus.length);
  const df = new Map(terms.map(term => [term, corpus.filter(d => d.terms.includes(term)).length]));
  const subjects = new Map<string, Entry[]>();
  for (const e of docs) if (e.key && (!e.expiresAt || Date.parse(e.expiresAt) > Date.now())) subjects.set(e.key, [...(subjects.get(e.key) ?? []), e]);
  const allConflicts = [...subjects].filter(([, values]) => new Set(values.map(e => normalized(e.text))).size > 1).map(([key, values]) => ({ key, ids: values.map(e => e.id) }));
  const conflicts = allConflicts.slice(0, 20);
  const conflicted = new Set(allConflicts.flatMap(c => c.ids));
  const excluded: { id: string; reason: string }[] = [];
  const ranked = corpus.flatMap(({ entry, terms: doc }) => {
    if (status === "accepted") {
      const reason = entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now() ? "expired" :
        entry.feedback.some(f => f.outcome === "contradicted") ? "needs review after contradictory feedback" : conflicted.has(entry.id) ? "conflicting subject" : undefined;
      if (reason) { excluded.push({ id: entry.id, reason }); return []; }
    }
    const matches = terms.filter(t => doc.includes(t));
    if (terms.length && !matches.length && (entry.priority !== "important" || status !== "accepted")) return [];
    const score = matches.reduce((sum, term) => {
      const tf = doc.filter(t => t === term).length;
      const idf = Math.log(1 + (corpus.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      return sum + idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * doc.length / Math.max(1, avg)));
    }, 0);
    return [{ entry, score, reasons: [entry.priority === "important" ? "explicitly important" : "normal priority",
      terms.length ? `matched: ${matches.slice(0, 8).join(", ") || "important context"}` : "recent context", `${entry.scope} scope`, `${entry.kind} memory`] }];
  }).sort((a, b) => Number(b.entry.priority === "important") - Number(a.entry.priority === "important") || b.score - a.score || b.entry.created.localeCompare(a.entry.created) || a.entry.id.localeCompare(b.entry.id));
  let used = 0, cursor = offset, importantOmittedCount = 0;
  const chosen: ReturnType<typeof view>[] = [], explanations: { id: string; score: number; reasons: string[] }[] = [];
  for (; cursor < ranked.length && chosen.length < limit; cursor++) {
    const r = ranked[cursor], entry = view(r.entry), size = JSON.stringify(entry).length;
    if (used + size > budget) {
      if (entry.priority === "important") importantOmittedCount++;
      excluded.push({ id: entry.id, reason: "context character budget; retrieve individually" }); continue;
    }
    chosen.push(entry); used += size;
    explanations.push({ id: entry.id, score: Number(r.score.toFixed(4)), reasons: r.reasons });
  }
  return { total: ranked.length, entries: chosen, explanations, conflicts, conflictCount: allConflicts.length, excluded: excluded.slice(0, 20), excludedCount: excluded.length,
    budget: { limitChars: budget, usedChars: used, importantOmittedCount }, nextOffset: cursor < ranked.length ? cursor : null };
}
/** A compact projection; the durable evidence history remains in the store. */
export function view(entry: Entry) {
  const { support, feedback, ...record } = entry;
  return { ...record, supportCount: support.length, sourceSessions: [...new Set(support.flatMap(s => s.sessionId ? [s.sessionId] : []))].slice(-5), feedbackCounts: {
    useful: feedback.filter(f => f.outcome === "useful").length,
    unhelpful: feedback.filter(f => f.outcome === "unhelpful").length,
    contradicted: feedback.filter(f => f.outcome === "contradicted").length,
  }, needsReview: feedback.some(f => f.outcome === "contradicted") };
}
