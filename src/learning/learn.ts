// Learning v1 (Stage 3a), the store-facing half. Uses ONLY the existing memory store (records + its write-ahead
// op log) and the existing journals; there is no new database, role or model call.
//
//   applyExtraction   candidates from one task (extract.ts) → candidate records, idempotent by key; near-duplicates
//                     of existing knowledge become SUPPORT observations instead of new records; a candidate that
//                     contradicts an active record is kept as a candidate with the contradiction recorded on both.
//   consolidate       the same lesson from ≥2 INDEPENDENT tasks → one consolidated candidate (project scope);
//                     the same lesson in ≥2 projects → a reusable (profession-scope) candidate ONLY if its text
//                     carries nothing project-specific (confidential-leakage check); otherwise reported, not made.
//   accept/reject/revise   the engineer's decisions (CLI only). Nothing here promotes anything by itself.
//
// Environment gate: writing learned candidates is enabled only in an EXPLICITLY OPTED-IN DISPOSABLE EVALUATION home
// (config.learning.environment = "disposable-evaluation"), never in the default professional home, and never in a
// home that overlaps held-out evaluation material.
import { join, resolve } from "node:path";
import { isDefaultHome, supervisorHome, type SupervisorConfig } from "../config.ts";
import { MemoryRejected, type MemoryObservation, type MemoryRecord, type MemoryStore, type NewRecord } from "../memory.ts";
import { categoryOf } from "../memory/model.ts";
import { terms } from "../memory/retrieval.ts";
import { heldOutOverlap } from "../security/held-out.ts";
import { jaccard, normalizeText } from "../util/misc.ts";
import { statementDigest, type Candidate, type Extraction, type LearningMeta } from "./extract.ts";

export interface LearningConfig {
  /** Must be exactly this value for any learned candidate to be written. */
  environment?: "disposable-evaluation";
  /** Extract candidates automatically when a task finalizes (only in that environment). */
  autoExtract?: boolean;
  /** Profession scope that reusable candidates are PROPOSED into (e.g. "java-backend"). */
  professionId?: string;
  /** Terms that must never leave their project (customer names, product code names, hosts). */
  confidentialTerms?: string[];
  /**
   * Cross-project transfer is DEFAULT-DENY. A project's lessons may contribute to a reusable (profession-scope)
   * candidate only if the project is listed here, and, when it belongs to an organization, that organization is listed
   * in `shareableOrgs` too. Name detection (projectSpecificTerms) is an additional check, never the only one.
   */
  shareableProjects?: string[];
  shareableOrgs?: string[];
}

export class LearningDisabled extends Error {}

export function learningEnvironment(cfg: Pick<SupervisorConfig, never> & { learning?: LearningConfig }): { enabled: boolean; auto: boolean; reason: string } {
  const home = resolve(supervisorHome());
  if (isDefaultHome(home)) return { enabled: false, auto: false, reason: "this is the default professional home: learning validation never writes there" };
  const ho = heldOutOverlap(home);
  if (ho) return { enabled: false, auto: false, reason: `the home overlaps held-out evaluation material (${ho})` };
  if (cfg.learning?.environment !== "disposable-evaluation") return { enabled: false, auto: false, reason: 'not opted in: set config learning.environment = "disposable-evaluation" in a disposable home' };
  return { enabled: true, auto: !!cfg.learning.autoExtract, reason: "opted-in disposable evaluation home" };
}

export function assertLearningEnabled(cfg: { learning?: LearningConfig }): void {
  const e = learningEnvironment(cfg);
  if (!e.enabled) throw new LearningDisabled(`learning is disabled here: ${e.reason}`);
}

const LEARNABLE = new Set(["correction", "lesson", "procedure", "preference", "decision", "convention"]);
const statementTerms = (r: Pick<MemoryRecord, "statement">) => new Set(terms(r.statement));
/** Same knowledge: identical normalised statement, or ≥0.6 term overlap within the same category. */
export function sameKnowledge(a: Pick<MemoryRecord, "statement" | "kind">, b: Pick<MemoryRecord, "statement" | "kind">): boolean {
  if (categoryOf(a.kind) !== categoryOf(b.kind)) return false;
  return normalizeText(a.statement) === normalizeText(b.statement) || jaccard(statementTerms(a), statementTerms(b)) >= 0.6;
}
const titleTerms = (r: Pick<MemoryRecord, "title">) => new Set(terms(r.title.replace(/^[A-Za-z -]+: /, "")));
/**
 * A POSSIBLE contradiction (for the engineer to judge): the existing record's subject (its title terms, at least two)
 * is mostly contained in the candidate's text, but the two do not say the same thing.
 */
export function sameSubjectDifferentClaim(existing: Pick<MemoryRecord, "title" | "statement" | "kind">, cand: Pick<MemoryRecord, "title" | "statement" | "kind">): boolean {
  if (existing.kind === "episode" || cand.kind === "episode" || sameKnowledge(existing, cand)) return false;
  const subject = titleTerms(existing);
  if (subject.size < 2) return false;
  const text = new Set(terms(`${cand.title} ${cand.statement}`));
  return [...subject].filter((w) => text.has(w)).length / subject.size >= 0.6;
}

export interface AppliedCandidate { key: string; outcome: "created" | "already-extracted" | "previously-rejected" | "duplicate-of"; id: string; contradicts?: string[] }
export interface ApplyResult { taskId: string; candidates: AppliedCandidate[]; withheld: Extraction["withheld"]; observations: number }

/** Write one task's extraction. Idempotent and recoverable: re-running after a crash at any point creates nothing twice. */
export function applyExtraction(store: MemoryStore, x: Extraction): ApplyResult {
  const res: ApplyResult = { taskId: x.taskId, candidates: [], withheld: x.withheld, observations: 0 };
  for (const c of x.candidates) res.candidates.push(applyCandidate(store, c));
  for (const u of x.usage) {
    if (!store.get(u.recordId)) continue; // a record from another home or since deleted: nothing to attach to
    store.observe({ key: `usage:${u.recordId}:${u.taskId}`, recordId: u.recordId, kind: "usage", taskId: u.taskId, detail: { ...u } });
    res.observations++;
  }
  for (const e of x.evidence) {
    if (!store.get(e.recordId)) continue;
    store.observe({ key: `${e.kind}:${e.recordId}:${e.taskId}:${e.ref}`, recordId: e.recordId, kind: e.kind, taskId: e.taskId, ref: e.ref, detail: { text: e.text, by: "engineer" } });
    res.observations++;
  }
  return res;
}

function applyCandidate(store: MemoryStore, c: Candidate): AppliedCandidate {
  const existing = store.list().find((r) => r.key === c.key);
  if (existing) return { key: c.key, outcome: existing.status === "invalidated" ? "previously-rejected" : "already-extracted", id: existing.id };
  const scope = c.record.scope;
  const pool = store.list({ scopes: [scope], status: ["active", "candidate"] }).filter((r) => r.kind !== "episode");
  // Redundant knowledge: support the existing record instead of accumulating a copy.
  const dup = pool.find((r) => sameKnowledge(r, c.record));
  if (dup) {
    store.observe({ key: `supports:${dup.id}:${c.key}`, recordId: dup.id, kind: "supports", taskId: c.record.learning.evidence[0]?.taskId, ref: c.key, detail: { statement: c.record.statement, signal: c.record.learning.signal } });
    return { key: c.key, outcome: "duplicate-of", id: dup.id };
  }
  // Contradiction: an ACTIVE record on the same subject (similar title) with a different statement.
  const contradicts = pool.filter((r) => r.status === "active" && sameSubjectDifferentClaim(r, c.record)).map((r) => r.id);
  const rec = store.create({ ...c.record, learning: { ...c.record.learning, ...(contradicts.length ? { contradicts } : {}) } }, { asCandidate: true, allowConflicts: true });
  for (const id of contradicts) store.observe({ key: `contradicts:${id}:${rec.id}`, recordId: id, kind: "contradicts", taskId: c.record.learning.evidence[0]?.taskId, ref: rec.id, detail: { candidate: rec.id, statement: c.record.statement, by: "candidate (not yet confirmed)" } });
  return { key: c.key, outcome: "created", id: rec.id, ...(contradicts.length ? { contradicts } : {}) };
}

// ------------------------------------------------------------------ consolidation and transfer

/** Text that must not leave its project: identifiers, paths, hosts, emails, project/org ids, configured terms. */
export function projectSpecificTerms(text: string, o: { projectIds?: string[]; orgIds?: string[]; confidentialTerms?: string[] } = {}): string[] {
  const hits = new Set<string>();
  const add = (re: RegExp) => { for (const m of text.match(re) ?? []) hits.add(m); };
  add(/\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+/g);                         // paths
  add(/\b\w+\.(java|kt|xml|ya?ml|properties|json|ts|js|py|sql|gradle)\b/g); // file names
  add(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g);                       // CamelCase identifiers (class names)
  add(/\b[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,}\b/g);                    // dotted package names
  add(/https?:\/\/\S+|\b[\w-]+\.(?:com|io|net|org|internal|local|corp|dev)\b/g); // URLs and hosts
  add(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g);                                  // emails
  const lower = text.toLowerCase();
  for (const t of [...(o.projectIds ?? []), ...(o.orgIds ?? []), ...(o.confidentialTerms ?? [])].filter((x) => x && x.length >= 3)) if (lower.includes(t.toLowerCase())) hits.add(t);
  return [...hits].sort();
}

export interface Consolidation {
  scope: string; key: string; outcome: "created" | "exists" | "previously-rejected" | "not-transferable";
  id?: string; members: string[]; independentTasks: number; projects: string[]; blockedTerms?: string[];
  /** Why transfer was refused by policy (authorization, organization, authority, kind), independent of the text. */
  blockedBy?: string[];
}

/** Kinds that may ever become reusable professional knowledge: general engineering lessons, not decisions or tastes. */
export const TRANSFERABLE_KINDS = new Set(["lesson", "procedure", "correction", "convention"]);
const TRANSFER_EXCLUDED_TAGS = ["risk-acceptance", "trade-off", "preference-difference"];

/**
 * Explicit transfer policy (Stage 3 closure), checked before and independently of the text:
 *   authorization   every contributing project is listed in learning.shareableProjects, and its organization (if any)
 *                   in learning.shareableOrgs (default-deny: confidentiality is opt-in, never inferred from wording);
 *   authority       members are engineer-stated or engineer-confirmed, or Supervisor-verified; inferred members only
 *                   with Supervisor-authored fixed text (repeated gate codes); never agent claims;
 *   kind            only lessons, procedures, corrections and conventions; never decisions, preferences, trade-offs
 *                   or risk acceptances, which are contextual by nature;
 *   independence    at least two projects.
 */
export function transferBlockers(members: MemoryRecord[], o: { orgOf?: (projectId: string) => string | undefined; shareableProjects?: string[]; shareableOrgs?: string[] }): string[] {
  const out: string[] = [];
  const projects = [...new Set(members.map(projectOf).filter((p): p is string => !!p))].sort();
  for (const p of projects) {
    if (!(o.shareableProjects ?? []).includes(p)) out.push(`project ${p} is not authorized to contribute reusable knowledge (learning.shareableProjects)`);
    const org = o.orgOf?.(p);
    if (org && !(o.shareableOrgs ?? []).includes(org)) out.push(`organization ${org} (project ${p}) is not authorized to share knowledge (learning.shareableOrgs)`);
  }
  for (const m of members) {
    if (!TRANSFERABLE_KINDS.has(m.kind)) out.push(`${m.id} is a ${m.kind}: contextual, never transferred`);
    if (m.tags.some((t) => TRANSFER_EXCLUDED_TAGS.includes(t))) out.push(`${m.id} records a ${m.tags.find((t) => TRANSFER_EXCLUDED_TAGS.includes(t))}: contextual, never transferred`);
    const ok = ["user-stated", "user-confirmed", "verified"].includes(m.authority) || (m.authority === "inferred" && m.learning?.signal === "repeated-gate-code");
    if (!ok) out.push(`${m.id} has authority ${m.authority}: not a basis for professional knowledge`);
  }
  if (projects.length < 2) out.push("fewer than two independent projects");
  return [...new Set(out)];
}

const taskOf = (r: MemoryRecord) => r.learning?.evidence[0]?.taskId ?? r.provenance[0]?.taskId ?? r.id;
/** Tasks behind a record: its own, plus every task whose near-duplicate was recorded as SUPPORT instead of a copy. */
const tasksBehind = (store: MemoryStore, rs: MemoryRecord[]) => new Set(rs.flatMap((r) => [taskOf(r), ...store.observations(r.id).filter((o) => o.kind === "supports" && o.taskId).map((o) => o.taskId!)]));
const projectOf = (r: MemoryRecord) => (r.scope.startsWith("project:") ? r.scope.slice(8) : undefined);

/**
 * Deterministic merging (never a model summary). Clusters learnable records (candidates and active, engineer- or
 * Supervisor-derived; never agent claims or episodes) by sameKnowledge; the canonical statement is the oldest
 * member's own text. A consolidated record is a CANDIDATE citing every member; it binds only once the engineer
 * accepts it, and its members are left untouched.
 */
export function consolidate(store: MemoryStore, o: { professionId?: string; orgOf?: (projectId: string) => string | undefined; confidentialTerms?: string[]; shareableProjects?: string[]; shareableOrgs?: string[] } = {}): Consolidation[] {
  const pool = store.list({ status: ["active", "candidate"] })
    .filter((r) => LEARNABLE.has(r.kind) && r.authority !== "agent-claimed" && r.scope.startsWith("project:") && r.learning?.signal !== "consolidated")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const parent = pool.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) if (sameKnowledge(pool[i], pool[j])) parent[find(j)] = find(i);
  const clusters = new Map<number, MemoryRecord[]>();
  pool.forEach((r, i) => clusters.set(find(i), [...(clusters.get(find(i)) ?? []), r]));
  const out: Consolidation[] = [];
  for (const members of clusters.values()) {
    const canonical = members[0];
    const byProject = new Map<string, MemoryRecord[]>();
    for (const m of members) byProject.set(m.scope, [...(byProject.get(m.scope) ?? []), m]);
    // Within one project: ≥2 independent tasks.
    for (const [scope, ms] of byProject) {
      const tasks = tasksBehind(store, ms);
      if (tasks.size < 2) continue;
      out.push(makeConsolidated(store, scope, ms, tasks.size, [projectOf(ms[0])!]));
    }
    // Across projects: a reusable candidate, only if nothing project-specific would leave its project.
    const projects = [...new Set(members.map(projectOf).filter((p): p is string => !!p))].sort();
    if (projects.length >= 2 && o.professionId) {
      const scope = `profession:${o.professionId}`;
      const blocked = projectSpecificTerms(canonical.statement + " " + canonical.title, { projectIds: projects, orgIds: projects.map((p) => o.orgOf?.(p)).filter((x): x is string => !!x), confidentialTerms: o.confidentialTerms });
      const policy = transferBlockers(members, o);
      const key = `consolidated:${scope}:${statementDigest(canonical.statement)}`;
      if (blocked.length || policy.length) { out.push({ scope, key, outcome: "not-transferable", members: members.map((m) => m.id), independentTasks: tasksBehind(store, members).size, projects, ...(blocked.length ? { blockedTerms: blocked } : {}), ...(policy.length ? { blockedBy: policy } : {}) }); continue; }
      out.push(makeConsolidated(store, scope, members, tasksBehind(store, members).size, projects));
    }
  }
  return out;
}

function makeConsolidated(store: MemoryStore, scope: string, members: MemoryRecord[], independentTasks: number, projects: string[]): Consolidation {
  const canonical = members[0];
  const key = `consolidated:${scope}:${statementDigest(canonical.statement)}`;
  const ids = members.map((m) => m.id);
  const existing = store.list().find((r) => r.key === key);
  if (existing) {
    // New supporting members are observations on the existing consolidated record, never a second copy.
    for (const id of ids.filter((i) => !existing.learning?.members?.includes(i))) store.observe({ key: `supports:${existing.id}:${id}`, recordId: existing.id, kind: "supports", ref: id, detail: { member: id } });
    return { scope, key, outcome: existing.status === "invalidated" ? "previously-rejected" : "exists", id: existing.id, members: ids, independentTasks, projects };
  }
  const reusable = scope.startsWith("profession:");
  const meta: LearningMeta = {
    signal: "consolidated",
    evidence: members.flatMap((m) => [...(m.learning?.evidence ?? [{ taskId: taskOf(m), ref: m.id }]), ...store.observations(m.id).filter((o) => o.kind === "supports" && o.taskId).map((o) => ({ taskId: o.taskId!, ref: o.ref ?? o.key }))]),
    members: ids, independentTasks,
    uncertainty: "medium", uncertaintyNote: `recurred in ${independentTasks} independent task(s)${reusable ? ` across ${projects.length} projects` : ""}; recurrence is not proof that it is generally valid`,
    transfer: reusable ? "proposed-reusable" : "project-only",
    transferNote: reusable ? `proposed as reusable professional knowledge from authorized projects ${projects.join(", ")}; its applicability is NOT stated: the engineer must state where it applies (--applies-when) when accepting it into ${scope}` : `project knowledge of ${projects[0]}`,
  };
  const rec: NewRecord = {
    key, scope, kind: "procedure", generality: "default", authority: "inferred",
    title: canonical.title.replace(/^[A-Za-z -]+: /, "Consolidated: "), statement: canonical.statement,
    // Reusable candidates carry no project context text: only the canonical statement and member ids leave the projects.
    context: reusable ? `Consolidated from ${members.length} records in ${projects.length} projects.` : `Consolidated from ${members.length} records of ${independentTasks} independent tasks.`,
    rationale: reusable ? "The same lesson recurred in independent projects." : canonical.rationale,
    alternatives: [], appliesWhen: reusable ? "" : canonical.appliesWhen, notWhen: reusable ? "" : canonical.notWhen, tags: ["learning", "consolidated"],
    provenance: members.flatMap((m) => m.provenance.map((p) => (reusable ? { kind: p.kind, at: p.at, ...(p.taskId ? { taskId: p.taskId } : {}) } : p))),
    learning: meta,
  };
  const r = store.create(rec, { asCandidate: true, allowConflicts: true });
  return { scope, key, outcome: "created", id: r.id, members: ids, independentTasks, projects };
}

// ------------------------------------------------------------------ the engineer's decisions (CLI only)

/**
 * Accept a candidate. Without edits it becomes an active, engineer-confirmed record (binding only if its generality
 * is default or rule). A candidate that contradicts an active record cannot be accepted silently: supersede it
 * (`supersedes`) or narrow the candidate (`appliesWhen`). Widening into another scope is explicit and is refused while
 * the text still names anything project-specific.
 */
export function acceptCandidate(store: MemoryStore, id: string, o: { generality?: MemoryRecord["generality"]; supersedes?: string[]; statement?: string; appliesWhen?: string; scope?: string; reason: string; confidentialTerms?: string[]; orgOf?: (projectId: string) => string | undefined; shareableProjects?: string[]; shareableOrgs?: string[] }): MemoryRecord {
  const c = store.get(id);
  if (!c || c.status !== "candidate") throw new MemoryRejected(`${id} is not a pending candidate`);
  if (!o.reason?.trim()) throw new MemoryRejected("a reason is required");
  const statement = o.statement?.trim() || c.statement;
  const scope = o.scope ?? c.scope;
  const reusable = !scope.startsWith("project:") && !scope.startsWith("task:");
  if (scope !== c.scope) {
    if (!scope.startsWith("profession:") && scope !== "user") throw new MemoryRejected(`accepting into ${scope} is not supported; accept into the candidate's scope, a profession scope or user`);
    const blocked = projectSpecificTerms(`${c.title} ${statement}`, { projectIds: [projectOf(c) ?? ""], confidentialTerms: o.confidentialTerms });
    if (blocked.length) throw new MemoryRejected(`widening ${id} to ${scope} would carry project-specific text out of its project (${blocked.join(", ")}); rewrite the statement with --statement first`);
    // Widening one project's record is the same transfer as consolidation: the same explicit policy applies (minus independence).
    const policy = transferBlockers([c], o).filter((b) => b !== "fewer than two independent projects");
    if (policy.length) throw new MemoryRejected(`widening ${id} to ${scope} is not authorized: ${policy.join("; ")}`);
  }
  // Reusable knowledge never applies "everywhere" by default: the engineer states where it applies.
  if (reusable && !(o.appliesWhen ?? "").trim()) throw new MemoryRejected(`${id} would become reusable knowledge in ${scope}: state where it applies with --applies-when (an empty condition would make it apply to every task)`);
  const contradictions = store.list({ scopes: [scope], status: ["active"] }).filter((r) => r.id !== id && sameSubjectDifferentClaim(r, { ...c, statement })).map((r) => r.id);
  const unresolved = contradictions.filter((x) => !(o.supersedes ?? []).includes(x));
  if (unresolved.length && !o.appliesWhen) throw new MemoryRejected(`${id} contradicts active record(s) ${unresolved.join(", ")}: supersede them (--supersedes) or narrow this one (--applies-when)`);
  const edited = statement !== c.statement || scope !== c.scope || !!o.appliesWhen || !!o.supersedes?.length;
  if (!edited) {
    store.setStatus(id, "active", `accepted by the engineer: ${o.reason}`, { authority: "user-confirmed", ...(o.generality ? { generality: o.generality } : {}) });
    return store.get(id)!;
  }
  const { id: _i, status: _s, supersedes: _ss, supersededBy: _sb, createdOp: _c, lastOp: _l, createdAt: _ca, updatedAt: _u, key: _k, ...rest } = c;
  const input: NewRecord = { ...rest, scope, statement, appliesWhen: o.appliesWhen ?? c.appliesWhen, authority: "user-confirmed", generality: o.generality ?? c.generality, provenance: [...c.provenance, { kind: `accepted-from:${id}`, at: new Date().toISOString() }] };
  const r = o.supersedes?.length ? store.supersede(o.supersedes, input) : store.create(input, { allowConflicts: true });
  store.setStatus(id, "superseded", `accepted by the engineer as ${r.id}: ${o.reason}`);
  return r;
}

/** Reject a candidate: it is invalidated with the reason and its key stays taken, so re-extraction never re-proposes it. */
export function rejectCandidate(store: MemoryStore, id: string, reason: string): void {
  const c = store.get(id);
  if (!c || c.status !== "candidate") throw new MemoryRejected(`${id} is not a pending candidate`);
  if (!reason.trim()) throw new MemoryRejected("a reason is required");
  store.setStatus(id, "invalidated", `rejected by the engineer: ${reason}`);
}

/** Revise an active record: a new engineer record supersedes it (history kept; nothing is edited in place). */
export function reviseRecord(store: MemoryStore, id: string, o: { statement?: string; appliesWhen?: string; notWhen?: string; reason: string }): MemoryRecord {
  const r = store.get(id);
  if (!r || r.status !== "active") throw new MemoryRejected(`${id} is not an active record`);
  const { id: _i, status: _s, supersedes: _ss, supersededBy: _sb, createdOp: _c, lastOp: _l, createdAt: _ca, updatedAt: _u, key: _k, ...rest } = r;
  return store.supersede([id], { ...rest, statement: o.statement?.trim() || r.statement, appliesWhen: o.appliesWhen ?? r.appliesWhen, notWhen: o.notWhen ?? r.notWhen, authority: r.authority === "verified" || r.authority === "inferred" ? "user-confirmed" : r.authority, rationale: `${r.rationale} (revised by the engineer: ${o.reason})`, provenance: [...r.provenance, { kind: `revised-from:${id}`, at: new Date().toISOString() }] });
}

// ------------------------------------------------------------------ reading

export interface UsageSummary {
  recordId: string; retrieved: number; applied: number; notApplied: number;
  /** Tasks that applied the record and were accepted with no confirmed escaped defect. An association only. */
  appliedThenAccepted: number;
  appliedThenEscapedDefect: number; citedByRejectedPlan: number;
  /** Applied in a task that was accepted on its own but whose artifact the project refused at integration. */
  appliedThenRejectedAtIntegration: number;
  supports: number; contradictions: number; applicabilityExceptions: number;
  note: string;
}

/** Tasks whose accepted artifact was later refused at project integration (never evidence of successful engineering). */
export const rejectedAtIntegration = (store: MemoryStore): Set<string> => new Set(store.observations().filter((o) => o.kind === "task-outcome" && o.detail.outcome === "rejected-at-integration" && o.taskId).map((o) => o.taskId!));

/** Record, idempotently, that a task's individually accepted artifact was refused at project integration. */
export function recordIntegrationRejection(store: MemoryStore, o: { taskId: string; projectId: string; reason: string }): void {
  store.observe({ key: `task-outcome:${o.taskId}:rejected-at-integration`, recordId: "*", kind: "task-outcome", taskId: o.taskId, detail: { outcome: "rejected-at-integration", projectId: o.projectId, reason: o.reason.slice(0, 400) } });
}

export function usageSummary(store: MemoryStore, recordId: string): UsageSummary {
  const obs = store.observations(recordId);
  const rejected = rejectedAtIntegration(store);
  const usage = obs.filter((o) => o.kind === "usage").map((o) => ({ ...(o.detail as { retrieved: boolean; applied: boolean; notApplied?: string; outcome: string; escapedDefect: boolean; citedByRejectedPlan: boolean }), ...(o.taskId && rejected.has(o.taskId) ? { outcome: "rejected-at-integration" } : {}) }));
  return {
    recordId,
    retrieved: usage.filter((u) => u.retrieved).length, applied: usage.filter((u) => u.applied).length, notApplied: usage.filter((u) => u.notApplied).length,
    appliedThenAccepted: usage.filter((u) => u.applied && u.outcome === "accepted" && !u.escapedDefect).length,
    appliedThenEscapedDefect: usage.filter((u) => u.applied && u.escapedDefect).length,
    citedByRejectedPlan: usage.filter((u) => u.citedByRejectedPlan).length,
    appliedThenRejectedAtIntegration: usage.filter((u) => u.applied && u.outcome === "rejected-at-integration").length,
    supports: obs.filter((o) => o.kind === "supports").length, contradictions: obs.filter((o) => o.kind === "contradicts").length, applicabilityExceptions: obs.filter((o) => o.kind === "applicability-exception").length,
    note: "associations, not attribution: a task that succeeded after applying a record is not evidence that the record caused the success",
  };
}

export const pendingCandidates = (store: MemoryStore): MemoryRecord[] => store.list({ status: ["candidate"] }).filter((r) => r.learning || r.authority === "agent-claimed").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
