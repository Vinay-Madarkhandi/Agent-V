// Deterministic, explainable memory retrieval (Phase 4, ME-05). Local and dependency-free: a lexical BM25
// index over the records visible to the task, combined with explicit applicability, authority, scope
// specificity, validity, supersession and conflict rules. No vector store, embeddings or extra model.
//
// Pipeline:
//   1. candidates   ACTIVE records in the task's scopes only (personal, its professions, its organization,
//                   its project, the task). Superseded, invalidated and candidate records never enter.
//   2. applicable   technologies must intersect the task's; a matching notWhen excludes; a failed
//                   revalidation (path no longer exists) marks the record STALE.
//   3. relevant     Binding records (engineer-approved rules and defaults; P5B-N10) are APPLICABLE, not ranked
//                   into relevance: a declared technology of the task applies; an explicitly project-wide record
//                   (generic appliesWhen) applies; a CONDITIONAL record applies only when its declared condition
//                   (appliesWhen) is met by the task or repository: statement wording alone never qualifies it, and
//                   a condition naming a technology or component the task and repository do not mention is not met.
//                   Knowledge and precedents (informational): BM25 over title, statement, appliesWhen, tags and
//                   technologies; two matched terms (the whole query if shorter), or one plus a technology.
//   4. conflicts    records on the same subject (similar titles) with different statements: the more specific
//                   scope wins, then higher authority, then the newer one; the others are reported, not used.
//   5. select       (P5B-N9) mandatory policies and applicable binding records first and in full: never limited
//                   by count or characters here and never displaced by informational records (the context assembler
//                   treats them as mandatory; beyond its hard ceiling the task escalates instead of omitting them).
//                   Informational records (knowledge, then precedents) use only the space binding leaves in the
//                   budget; episodes are shown in a COMPACT form derived from the durable record (never rewritten).
//                   Every decision, included or not, is explained.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { scopesFor, type MemoryRecord, type MemoryStore, type ScopeContext } from "../memory.ts";
import { categoryOf, isBinding, roleOf, SCOPE_SPECIFICITY } from "./model.ts";
import { jaccard, normalizeText } from "../util/misc.ts";
import { conditionFailures } from "../learning/conditions.ts";

export interface RetrievalExplanation { id: string; title: string; included: boolean; role: string; score: number; reasons: string[]; excludedBecause?: string }

export interface Retrieved {
  /** Applicable mandatory policies (kind "policy", engineer authority): resolved WITHOUT relevance ranking or limits. */
  policies: MemoryRecord[];
  /** Contradictory engineer rules of equal scope and authority: never resolved silently (the engineer decides). */
  conflicts: { ids: string[]; subject: string }[];
  binding: MemoryRecord[];    // engineer-approved rules/defaults that apply (must be applied or justified); includes policies
  knowledge: MemoryRecord[];  // verified or inferred knowledge: informative, never binding
  precedents: MemoryRecord[]; // historical cases and episodes: examples, never rules
  stale: MemoryRecord[];      // failed revalidation
  shownIds: string[];
  /** Rendered lines per role (the context assembler budgets them). */
  lines: { binding: string[]; knowledge: string[]; precedents: string[]; stale: string[] };
  text: string;
  explanations: RetrievalExplanation[];
}

const STOP = new Set("the and for with that this from into when then than are was were has have had not but all any can will should must use uses used using its it's our your their they them also only each per via add adds new make sure task tasks work".split(" "));
export const terms = (s: string): string[] =>
  (s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w)).map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));

const AUTHORITY_RANK: Record<string, number> = { "user-confirmed": 4, "user-stated": 4, verified: 3, inferred: 2, "agent-claimed": 0 };
const GENERIC = /^\s*$|^(always|all tasks|any task|every task|tasks in project \S+|this project|all (work|tasks) in (this )?(project|organization|org)( \S+)?)\s*$/i;

/** Named qualifiers of a condition: capitalised words after the first ("when producing Kafka messages" → kafka). */
const namedQualifiers = (cond: string): string[] => [...new Set(cond.split(/\s+/).slice(1).filter((w) => /^[A-Z][A-Za-z0-9.+#-]*[A-Za-z0-9+#]$/.test(w)).flatMap((w) => terms(w)))];

/**
 * Compact retrieval form of a verified episode (P5B-N9): objective, delivered solution, the approved approach
 * (the reusable technique) and engineer decisions, verified outcome and provenance. Derived from the durable record,
 * which is never rewritten; the full requirements, criteria and evidence stay available via the record id.
 */
export function compactEpisode(r: MemoryRecord): string {
  const sec = (label: string) => {
    const labels = ["Problem:", "Decisions:", "Constraints:", "Delivered:", "Acceptance criteria met:", "Evidence:", "Outcome:"];
    const i = r.statement.indexOf(`${label} `);
    if (i < 0) return "";
    const rest = r.statement.slice(i + label.length + 1);
    const next = labels.filter((l) => l !== label).map((l) => rest.indexOf(` ${l} `)).filter((x) => x >= 0);
    return (next.length ? rest.slice(0, Math.min(...next)) : rest).trim().replace(/\.$/, "");
  };
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const decisions = sec("Decisions:").split(/;\s(?=[A-Z])/);
  const approaches = decisions.filter((d) => /^Plan v\d+ approved: /.test(d));
  const engineer = decisions.filter((d) => /^(Change request|Requirement change) from the engineer: |^Answer to /.test(d) || / → /.test(d));
  const ev = r.evidence;
  return [
    `Objective: ${clip(r.context || r.title, 300)}`,
    sec("Delivered:") ? `Delivered: ${clip(sec("Delivered:"), 400)}` : "",
    approaches.length ? `Approved approach: ${clip(approaches.at(-1)!.replace(/^Plan v\d+ approved: /, ""), 360)}` : "",
    engineer.length ? `Engineer decisions: ${engineer.slice(0, 4).map((d) => clip(d, 180)).join("; ")}` : "",
    `Verified outcome: ${[sec("Outcome:"), sec("Evidence:")].filter(Boolean).map((x) => clip(x, 200)).join("; ")}`,
    `Provenance: task ${ev?.taskId ?? r.provenance[0]?.taskId ?? "?"}${ev?.artifactSha ? `, artifact ${ev.artifactSha.slice(0, 12)}` : ""}${ev?.verificationId ? `, verification ${ev.verificationId}` : ""}; full record ${r.id} (requirements, criteria and evidence)`,
  ].filter(Boolean).join("\n  ");
}
const titleWords = (r: MemoryRecord) => new Set(terms(r.title));
// Conflict reporting uses retrieval terms (stop words removed) and a stricter threshold than creation-time
// duplicate blocking in memory.ts (raw words, 0.5): both are intentional and unchanged.
const similarTitles = (a: MemoryRecord, b: MemoryRecord) => jaccard(titleWords(a), titleWords(b)) >= 0.6;

export function retrieve(store: MemoryStore, ctx: ScopeContext, query: string, opts: { repoPath?: string; budgetChars?: number; technologies?: string[]; taskId?: string; versions?: Record<string, string> } = {}): Retrieved {
  const budget = opts.budgetChars ?? 6000;
  const techs = new Set((opts.technologies ?? []).map((t) => t.toLowerCase()));
  const q = new Set(terms(`${query} ${[...techs].join(" ")}`));
  const recs = store.list({ scopes: scopesFor({ ...ctx, taskId: opts.taskId ?? ctx.taskId }), status: ["active"] });
  // BM25 statistics over the visible collection
  const docs = recs.map((r) => ({ r, toks: terms(`${r.title} ${r.statement} ${r.appliesWhen} ${r.tags.join(" ")} ${(r.technologies ?? []).join(" ")}`) }));
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d.toks)) df.set(w, (df.get(w) ?? 0) + 1);
  const avgdl = docs.reduce((n, d) => n + d.toks.length, 0) / Math.max(1, docs.length);
  const bm25 = (toks: string[]) => {
    let score = 0;
    const tf = new Map<string, number>();
    for (const w of toks) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const w of q) {
      const f = tf.get(w);
      if (!f) continue;
      const idf = Math.log(1 + (docs.length - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
      score += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * toks.length / Math.max(1, avgdl)));
    }
    return score;
  };
  const explanations: RetrievalExplanation[] = [];
  type Cand = { r: MemoryRecord; score: number; reasons: string[]; stale: boolean; policy?: boolean };
  const eligible: Cand[] = [];
  for (const { r, toks } of docs) {
    const role = roleOf(r);
    const reasons = [`scope ${r.scope}`, `${role.toLowerCase()} (${r.authority}, ${categoryOf(r.kind)})`];
    const out = (why: string) => explanations.push({ id: r.id, title: r.title, included: false, role, score: 0, reasons, excludedBecause: why });
    if (r.technologies?.length && techs.size && !r.technologies.some((t) => techs.has(t.toLowerCase()))) { out(`technologies ${r.technologies.join(", ")} do not apply to this task (${[...techs].join(", ")})`); continue; }
    // Phase 5A (D1): an engineer-approved POLICY is mandatory wherever its scope and deterministic applicability
    // (technologies) say it applies. Lexical relevance never decides it; an uncertain notWhen is enforced
    // conservatively (shown with a note) rather than silently dropped.
    if (r.kind === "policy" && isBinding(r)) {
      reasons.push("mandatory policy (enforced regardless of lexical relevance)");
      if (r.notWhen && terms(r.notWhen).some((w) => q.has(w))) reasons.push(`its notWhen (${r.notWhen}) may apply: enforced conservatively; verify with the engineer`);
      eligible.push({ r, score: 1000 + SCOPE_SPECIFICITY(r.scope), reasons, stale: false, policy: true });
      continue;
    }
    if (r.notWhen && terms(r.notWhen).filter((w) => q.has(w)).length >= 2) { out(`its notWhen (${r.notWhen}) matches this task`); continue; }
    const matched = [...new Set(toks.filter((w) => q.has(w)))];
    const techMatch = !!r.technologies?.some((t) => techs.has(t.toLowerCase()));
    const binding = isBinding(r);
    if (binding) {
      // P5B-N10: applicability, not lexical relevance, decides binding records.
      const projectWide = GENERIC.test(r.appliesWhen);
      if (techMatch) reasons.push(`applies: technology ${r.technologies!.filter((t) => techs.has(t.toLowerCase())).join(", ")} of this task`);
      else if (projectWide) reasons.push(`applies: explicitly project-wide (${r.appliesWhen || "no condition stated"})`);
      else {
        const noise = new Set(terms(`project organization org task work ${ctx.projectId} ${ctx.orgId ?? ""}`));
        const named = namedQualifiers(r.appliesWhen).filter((w) => !noise.has(w));
        // Like declared technologies: only when the task's technologies are known is an unmentioned named qualifier
        // evidence that the condition is not met (missing information never excludes on its own).
        if (named.length && techs.size && !named.some((w) => q.has(w))) { out(`its condition (${r.appliesWhen}) names ${named.join(", ")}, which neither this task nor its repository (technologies ${[...techs].join(", ")}) mentions`); continue; }
        const cond = [...new Set(terms(r.appliesWhen).filter((w) => !noise.has(w) && q.has(w)))];
        if (!cond.length) { out(`its condition (${r.appliesWhen}) is not met by this task or its repository (statement wording alone does not make a conditional rule apply)`); continue; }
        reasons.push(`applies: condition met (${cond.slice(0, 6).join(", ")})`);
      }
      if (matched.length) reasons.push(`matched terms: ${matched.slice(0, 8).join(", ")}`);
    } else {
      // Informational records need two matched terms (or the whole query, if it is shorter), or one plus a technology.
      const relevant = matched.length >= Math.min(2, q.size) || (matched.length >= 1 && techMatch);
      if (!relevant) { out(`not relevant enough (${matched.length} matched term(s))`); continue; }
      if (matched.length) reasons.push(`matched terms: ${matched.slice(0, 8).join(", ")}`);
      if (techMatch) reasons.push(`technology ${r.technologies!.filter((t) => techs.has(t.toLowerCase())).join(", ")}`);
    }
    const pathStale = r.verify?.kind === "path-exists" && !!opts.repoPath && !existsSync(join(opts.repoPath, r.verify.path));
    if (pathStale) reasons.push(`STALE: ${r.verify!.path} no longer exists`);
    // Stage 3a: a record whose declared version or dependency condition no longer holds is STALE (never binding).
    const failed = r.conditions ? conditionFailures(r, store, opts.versions) : [];
    for (const f of failed) reasons.push(`STALE: ${f}`);
    const stale = pathStale || failed.length > 0;
    const score = bm25(toks) + (binding ? 3 : 0) + SCOPE_SPECIFICITY(r.scope) * 0.3 + (AUTHORITY_RANK[r.authority] ?? 0) * 0.25 + (techMatch ? 1 : 0) + Math.min(0.5, Math.max(0, (Date.parse(r.updatedAt) - Date.now() + 365 * 86_400_000) / (365 * 86_400_000)) * 0.5);
    eligible.push({ r, score, reasons, stale });
  }
  // Conflicts: same subject, different statement, same category → keep the most specific / authoritative / newest.
  const rank = (c: Cand) => [SCOPE_SPECIFICITY(c.r.scope), AUTHORITY_RANK[c.r.authority] ?? 0, Date.parse(c.r.updatedAt)];
  const better = (a: Cand, b: Cand) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i]; return a.r.id > b.r.id; };
  const suppressed = new Map<string, string>();
  const conflicts: Retrieved["conflicts"] = [];
  for (const a of eligible) for (const b of eligible) {
    if (a === b || suppressed.has(a.r.id) || categoryOf(a.r.kind) !== categoryOf(b.r.kind) || a.r.kind === "episode") continue;
    if (!similarTitles(a.r, b.r) || normalizeText(a.r.statement) === normalizeText(b.r.statement)) continue;
    // D10: two contradictory ENGINEER rules at the same scope level cannot be ordered by recency: surfaced, not chosen.
    if (isBinding(a.r) && isBinding(b.r) && SCOPE_SPECIFICITY(a.r.scope) === SCOPE_SPECIFICITY(b.r.scope)) {
      if (a.r.id < b.r.id) conflicts.push({ ids: [a.r.id, b.r.id], subject: a.r.title });
      suppressed.set(a.r.id, `contradicts ${b.r.id} at the same scope level; the engineer must decide (supersede or invalidate one)`);
      continue;
    }
    if (better(b, a)) suppressed.set(a.r.id, `conflicts with ${b.r.id} (${b.r.scope}, ${b.r.authority}), which is more specific, more authoritative or newer`);
  }
  const ranked = eligible.filter((c) => { const why = suppressed.get(c.r.id); if (why) explanations.push({ id: c.r.id, title: c.r.title, included: false, role: roleOf(c.r), score: c.score, reasons: c.reasons, excludedBecause: why }); return !why; })
    .sort((a, b) => b.score - a.score || a.r.id.localeCompare(b.r.id));
  const LIMIT = { knowledge: 4, precedents: 3 };
  const out: Retrieved = { policies: [], conflicts, binding: [], knowledge: [], precedents: [], stale: [], shownIds: [], lines: { binding: [], knowledge: [], precedents: [], stale: [] }, text: "", explanations };
  let used = 0;
  const render = (c: Cand, label: string) => {
    const r = c.r;
    const body = r.kind === "episode" ? `${r.title} (compact)\n  ${compactEpisode(r)}` : `${r.title}: ${r.statement}`;
    return `- [${r.id}] ${label} · ${r.scope} · ${r.authority}\n  ${body}\n  applies when: ${r.appliesWhen || "(not stated)"}${r.notWhen ? `; not when: ${r.notWhen}` : ""}${r.rationale && r.kind !== "episode" ? `\n  why: ${r.rationale}` : ""}`;
  };
  const accept = (c: Cand, bucket: "binding" | "knowledge" | "precedents" | "stale", entry: string) => {
    used += entry.length;
    out[bucket].push(c.r);
    out.lines[bucket].push(entry);
    if (c.policy) out.policies.push(c.r);
    explanations.push({ id: c.r.id, title: c.r.title, included: true, role: roleOf(c.r), score: Math.round(c.score * 100) / 100, reasons: c.reasons });
  };
  // P5B-N9, pass 1: mandatory policies and applicable binding records, in full (no count or character limit here).
  for (const c of ranked.filter((x) => !x.stale && (x.policy || isBinding(x.r)))) {
    const role = roleOf(c.r);
    const label = c.policy ? (role === "RULE" ? "RULE (MANDATORY POLICY)" : "DEFAULT (MANDATORY POLICY)") : role === "RULE" ? "RULE" : "DEFAULT (apply unless context says otherwise)";
    accept(c, "binding", render(c, label));
  }
  // Pass 2: informational records use only the space the binding records leave; they never displace them.
  for (const c of ranked.filter((x) => x.stale || !(x.policy || isBinding(x.r)))) {
    const role = roleOf(c.r);
    const bucket = c.stale ? "stale" : role === "KNOWLEDGE" ? "knowledge" : "precedents";
    const label = c.stale ? "STALE (failed revalidation; not binding)" : role === "KNOWLEDGE" ? "KNOWLEDGE (not a rule; verify applicability)" : "PRECEDENT (history; an example, not a rule)";
    const entry = render(c, label);
    const full = bucket !== "stale" && out[bucket].length >= LIMIT[bucket];
    if (full || used + entry.length > budget) {
      explanations.push({ id: c.r.id, title: c.r.title, included: false, role, score: c.score, reasons: c.reasons, excludedBecause: full ? `the ${bucket} limit (${LIMIT[bucket as keyof typeof LIMIT]}) was reached by higher-ranked records` : `the space left for informational memory after the binding records (${Math.max(0, budget - used)} of ${budget} characters) is too small` });
      continue;
    }
    accept(c, bucket, entry);
  }
  out.shownIds = [...out.binding, ...out.knowledge, ...out.precedents, ...out.stale].map((r) => r.id);
  out.text = [...out.lines.binding, ...out.lines.knowledge, ...out.lines.precedents, ...out.lines.stale].join("\n");
  return out;
}
