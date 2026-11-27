// Persistent memory: one Markdown file per record (frontmatter = `key: <JSON>`
// lines, valid YAML), under memory/<scope>/. Raw task history lives in task
// journals, never here. Every change is a write-ahead op in memory/ops.jsonl;
// readers only see records whose creating op is marked applied, so a crash
// can never leave two contradicting ACTIVE records (supersession is recoverable).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { appendDurable, atomicWrite, ensureDir } from "./util/fs.ts";
import { findSecret, jaccard, newId, normalizeText, nowIso } from "./util/misc.ts";
import { withFileLock } from "./util/lock.ts";
import type { LearningMeta } from "./learning/extract.ts";

/**
 * Stage 3a: conditions under which a record should be RECONSIDERED (learning/reconsider.ts). None of them expires a
 * record by age; each names evidence that can be checked. Retrieval treats a failed version or dependency condition
 * as STALE (shown, never binding); everything else is listed for the engineer's decision.
 */
export interface RecordConditions {
  /** Technology versions the record was learned under (name → version prefix, e.g. {"spring-boot": "3"}). */
  versions?: Record<string, string>;
  /** Records this one assumes still hold; invalidating or superseding one of them invalidates the assumption. */
  dependsOn?: string[];
  /** Repository files the record describes, with their sha256 when learned (an architecture change is a trigger). */
  basis?: { path: string; digest: string }[];
  /** A date after which the record is due for review. Time only prompts review; it never invalidates. */
  reviewAfter?: string;
}

/** Stage 3a: an observation ABOUT a record (usage, support, contradiction), never a change to it. */
export interface MemoryObservation {
  key: string;
  recordId: string;
  /** `task-outcome` (recordId "*"): a later fact about a whole task, e.g. its artifact was refused at project integration. */
  kind: "usage" | "supports" | "contradicts" | "applicability-exception" | "task-outcome";
  taskId?: string;
  ref?: string;
  detail: Record<string, unknown>;
  at: string;
}

/** See memory/model.ts: only user-stated/user-confirmed records can bind the Reasoner. */
export type Authority = "user-stated" | "user-confirmed" | "verified" | "inferred" | "agent-claimed";
export type Generality = "case" | "default" | "rule";
export const MEMORY_KINDS = ["preference", "convention", "decision", "correction", "lesson", "procedure", "architecture", "domain", "policy", "episode", "semantic", "operational"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
/** The kinds the Reasoner may propose (UPDATE_MEMORY; stored agent-claimed): never corrections, episodes or derived kinds. */
export const REASONER_MEMORY_KINDS = ["preference", "convention", "decision", "lesson", "procedure", "architecture", "domain", "policy"] as const satisfies readonly MemoryKind[];

export interface MemoryRecord {
  id: string;
  /** Optional idempotency key: creating a record with an existing key returns that record (no duplicate). */
  key?: string;
  scope: string; // "user" (personal) | "profession:<id>" | "org:<id>" | "project:<id>" | "task:<id>"
  kind: MemoryKind;
  generality: Generality;
  title: string;
  statement: string;
  context: string;
  rationale: string;
  alternatives: { option: string; rejectedBecause: string }[];
  appliesWhen: string;
  notWhen: string;
  authority: Authority;
  status: "candidate" | "active" | "superseded" | "invalidated";
  provenance: { taskId?: string; seq?: number; kind: string; at: string }[];
  verify?: { kind: "path-exists"; path: string };
  /** Deterministic applicability: the record applies only to tasks using one of these technologies. */
  technologies?: string[];
  /** Evidence a verified record rests on (episodes: the accepted task and its artifact). */
  evidence?: { taskId: string; artifactSha?: string; verificationId?: string; ledgerFile?: string };
  tags: string[];
  supersedes: string[];
  supersededBy?: string;
  /** Stage 3a: how a learned candidate was derived (signal, evidence, uncertainty, transfer). */
  learning?: LearningMeta;
  conditions?: RecordConditions;
  createdOp: string;
  lastOp: string;
  createdAt: string;
  updatedAt: string;
}

export type NewRecord = Omit<MemoryRecord, "id" | "status" | "supersedes" | "supersededBy" | "createdOp" | "lastOp" | "createdAt" | "updatedAt">;

type Op =
  | { opId: string; type: "create"; record: MemoryRecord }
  | { opId: string; type: "supersede"; record: MemoryRecord; oldIds: string[] }
  | { opId: string; type: "set-status"; id: string; status: MemoryRecord["status"]; authority?: Authority; generality?: Generality; reason: string }
  | { opId: string; type: "observe"; observation: MemoryObservation };

export class MemoryRejected extends Error {}

export interface ScopeContext { projectId: string; orgId?: string; professions?: string[]; taskId?: string }

/** Scopes visible to one task: personal, its professions, ITS organization only, its project, the task itself. */
export const scopesFor = (ctx: ScopeContext): string[] => [
  "user", ...(ctx.professions ?? []).map((p) => `profession:${p}`), ...(ctx.orgId ? [`org:${ctx.orgId}`] : []), `project:${ctx.projectId}`, ...(ctx.taskId ? [`task:${ctx.taskId}`] : []),
];

const SCOPE_KINDS = ["org", "project", "profession", "task"];
function scopeDir(scope: string): string {
  if (scope === "user") return "user";
  const [kind, ...rest] = scope.split(":");
  const id = rest.join(":").replace(/[^A-Za-z0-9._-]/g, "_");
  if (SCOPE_KINDS.includes(kind) && id) return join(kind, id);
  throw new MemoryRejected(`invalid scope ${scope}`);
}

export function serialize(r: MemoryRecord): string {
  const { statement, rationale, ...front } = r;
  const fm = Object.entries({ ...front }).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n");
  return `---\n${fm}\nstatement: ${JSON.stringify(statement)}\nrationale: ${JSON.stringify(rationale)}\n---\n\n${statement}\n\n**Why:** ${rationale}\n`;
}

export function parse(text: string): MemoryRecord {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error("missing frontmatter");
  const out: Record<string, unknown> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(": ");
    if (i > 0) out[line.slice(0, i)] = JSON.parse(line.slice(i + 2));
  }
  return out as unknown as MemoryRecord;
}

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

export class MemoryStore {
  readonly root: string;
  readonly opsFile: string;
  /**
   * Local in-process index (Phase 4): every change goes through ops.jsonl, so its size identifies the store
   * version. Another process's write changes the size and forces a reload; this process updates it in place.
   */
  private cache?: { size: number; records: Map<string, MemoryRecord>; applied: Set<string> };
  constructor(root: string) {
    this.root = ensureDir(root);
    this.opsFile = join(root, "ops.jsonl");
  }

  private opsSize(): number { try { return statSync(this.opsFile).size; } catch { return 0; } }

  private index(): NonNullable<MemoryStore["cache"]> {
    const size = this.opsSize();
    if (this.cache && this.cache.size === size) return this.cache;
    const { applied } = this.readOps();
    const records = new Map<string, MemoryRecord>();
    for (const f of this.allFiles()) { try { const r = parse(readFileSync(f, "utf8")); records.set(r.id, r); } catch { /* unreadable record: skipped, never guessed */ } }
    this.cache = { size, records, applied };
    return this.cache;
  }

  private readOps(): { ops: Op[]; applied: Set<string> } {
    const ops: Op[] = [];
    const applied = new Set<string>();
    if (!existsSync(this.opsFile)) return { ops, applied };
    for (const line of readFileSync(this.opsFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let o: { crc: number; body: string };
      try { o = JSON.parse(line); } catch { continue; } // torn tail: ignored (op never applied)
      if (crc32(o.body) !== o.crc) continue;
      const body = JSON.parse(o.body) as { applied?: string } & Op;
      if (body.applied) applied.add(body.applied);
      else ops.push(body);
    }
    return { ops, applied };
  }

  private appendOp(body: object): void {
    const s = JSON.stringify(body);
    const before = this.opsSize();
    const fresh = this.cache?.size === before;
    appendDurable(this.opsFile, JSON.stringify({ crc: crc32(s), body: s }));
    if (fresh && this.cache) { this.cache.size = this.opsSize(); if ((body as { applied?: string }).applied) this.cache.applied.add((body as { applied: string }).applied); }
    else this.cache = undefined;
  }

  private write(r: MemoryRecord): void {
    atomicWrite(this.fileFor(r), serialize(r));
    this.cache?.records.set(r.id, r);
  }

  private fileFor(r: Pick<MemoryRecord, "id" | "scope">): string {
    return join(this.root, scopeDir(r.scope), `${r.id}.md`);
  }

  private readRaw(id: string): MemoryRecord | undefined {
    return this.index().records.get(id);
  }

  private allFiles(): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      if (!existsSync(d)) return;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".md")) out.push(p);
      }
    };
    for (const top of ["user", "org", "project", "profession", "task"]) walk(join(this.root, top));
    return out;
  }

  private apply(op: Op): void {
    const now = nowIso();
    if (op.type === "create") {
      this.write(op.record);
    } else if (op.type === "supersede") {
      this.write(op.record);
      for (const oldId of op.oldIds) {
        const old = this.readRaw(oldId);
        if (old && old.lastOp !== op.opId) this.write({ ...old, status: "superseded", supersededBy: op.record.id, lastOp: op.opId, updatedAt: now });
      }
    } else if (op.type === "observe") {
      // An observation never changes the record it is about: it is read back from the log (observations()).
    } else {
      const r = this.readRaw(op.id);
      if (r && r.lastOp !== op.opId) {
        this.write({ ...r, status: op.status, authority: op.authority ?? r.authority, generality: op.generality ?? r.generality, lastOp: op.opId, updatedAt: now });
      }
    }
    this.appendOp({ applied: op.opId });
  }

  /** Re-apply ops that were logged but not marked applied (crash recovery). Idempotent. */
  recover(): number {
    const { ops, applied } = this.readOps();
    let n = 0;
    for (const op of ops) if (!applied.has(op.opId)) { this.apply(op); n++; }
    return n;
  }

  /** Records visible to readers (creating op applied). */
  list(filter: { scopes?: string[]; status?: MemoryRecord["status"][] } = {}): MemoryRecord[] {
    const { records, applied } = this.index();
    return [...records.values()]
      .filter((r) => applied.has(r.createdOp))
      .filter((r) => !filter.scopes || filter.scopes.includes(r.scope))
      .filter((r) => !filter.status || filter.status.includes(r.status));
  }

  get(id: string): MemoryRecord | undefined {
    return this.list().find((r) => r.id === id);
  }

  /** Applied observations, oldest first (optionally about one record). */
  observations(recordId?: string): MemoryObservation[] {
    const { ops, applied } = this.readOps();
    return ops.filter((o): o is Extract<Op, { type: "observe" }> => o.type === "observe" && applied.has(o.opId)).map((o) => o.observation).filter((o) => !recordId || o.recordId === recordId);
  }

  /** Record an observation about a record. Idempotent by `key`: the same observation is never counted twice. */
  observe(o: Omit<MemoryObservation, "at">): MemoryObservation {
    return this.locked(() => {
      const existing = this.observations().find((x) => x.key === o.key);
      if (existing) return existing;
      const observation = { ...o, at: nowIso() };
      const op: Op = { opId: newId("op"), type: "observe", observation };
      this.appendOp(op);
      this.apply(op);
      return observation;
    });
  }

  private build(input: NewRecord, opId: string, supersedes: string[], asCandidate = false): MemoryRecord {
    // ME-12: every stored text field is scanned, not only the main ones.
    const fields = [input.statement, input.rationale, input.context, input.title, input.appliesWhen, input.notWhen, ...(input.tags ?? []), ...(input.technologies ?? []), ...(input.alternatives ?? []).flatMap((a) => [a.option, a.rejectedBecause])];
    for (const field of fields) {
      const hit = findSecret(field ?? "");
      if (hit) throw new MemoryRejected(`memory rejected: content matches secret pattern (${hit})`);
    }
    if (!input.title?.trim() || !input.statement?.trim()) throw new MemoryRejected("memory needs a title and a statement");
    scopeDir(input.scope); // validates scope
    const now = nowIso();
    // Agent claims never become authoritative on their own.
    // Stage 3a: learned candidates stay candidates whatever their source until the engineer accepts them.
    const status = input.authority === "agent-claimed" || asCandidate ? "candidate" : "active";
    return { ...input, id: newId("mem"), status, supersedes, createdOp: opId, lastOp: opId, createdAt: now, updatedAt: now };
  }

  /** Active records in the same scope that look like the same subject (possible contradictions). */
  findConflicts(input: Pick<NewRecord, "scope" | "title" | "statement" | "tags">): MemoryRecord[] {
    const w = words(`${input.title} ${input.tags.join(" ")}`);
    return this.list({ scopes: [input.scope], status: ["active"] }).filter((r) => jaccard(w, words(`${r.title} ${r.tags.join(" ")}`)) >= 0.5);
  }

  /** Writers hold a kernel lock on the store, so concurrent CLI commands cannot race the conflict check. */
  private locked<T>(fn: () => T): T {
    return withFileLock(join(this.root, ".lock"), "memory store", fn);
  }

  create(input: NewRecord, opts: { allowConflicts?: boolean; asCandidate?: boolean } = {}): MemoryRecord {
    return this.locked(() => {
      if (input.key) {
        const existing = this.list().find((r) => r.key === input.key);
        if (existing) return existing; // idempotent: re-running a step after a crash creates nothing new
      }
      // Deduplication: the same statement of the same kind already active in the same scope is the same memory.
      // D7: only a record of the SAME authority is the same memory (an engineer's statement is never absorbed
      // into an identical agent-claimed candidate, which would leave the engineer's rule non-binding).
      const dup = this.list({ scopes: [input.scope], status: ["active", "candidate"] }).find((r) => r.kind === input.kind && r.authority === input.authority && normalizeText(r.statement) === normalizeText(input.statement));
      if (dup) return dup;
      // Episodes are history (distinct completed tasks), never contradictory claims (ME-01).
      const conflicts = input.authority === "agent-claimed" || input.kind === "episode" || opts.asCandidate ? [] : this.findConflicts(input);
      if (conflicts.length && !opts.allowConflicts) {
        throw new MemoryRejected(`possible contradiction with active record(s) ${conflicts.map((c) => c.id).join(", ")}; supersede explicitly or narrow appliesWhen`);
      }
      const opId = newId("op");
      const record = this.build(input, opId, [], opts.asCandidate);
      const op: Op = { opId, type: "create", record };
      this.appendOp(op);
      this.apply(op);
      return record;
    });
  }

  /** Atomic-by-recovery supersession: new active record + old records marked superseded. */
  supersede(oldIds: string[], input: NewRecord): MemoryRecord {
    return this.locked(() => this.supersedeLocked(oldIds, input));
  }

  private supersedeLocked(oldIds: string[], input: NewRecord): MemoryRecord {
    for (const id of oldIds) {
      const old = this.get(id);
      if (!old) throw new MemoryRejected(`cannot supersede unknown record ${id}`);
      if (old.scope !== input.scope) throw new MemoryRejected(`cannot supersede across scopes (${old.scope} → ${input.scope})`);
    }
    if (input.authority === "agent-claimed") throw new MemoryRejected("agent claims cannot supersede records");
    const opId = newId("op");
    const record = this.build(input, opId, oldIds);
    const op: Op = { opId, type: "supersede", record, oldIds };
    this.appendOp(op);
    this.apply(op);
    return record;
  }

  setStatus(id: string, status: MemoryRecord["status"], reason: string, extra: { authority?: Authority; generality?: Generality } = {}): void {
    this.locked(() => {
      if (!this.get(id)) throw new MemoryRejected(`unknown record ${id}`);
      const op: Op = { opId: newId("op"), type: "set-status", id, status, reason, ...extra };
      this.appendOp(op);
      this.apply(op);
    });
  }
}

// Retrieval lives in memory/retrieval.ts (deterministic, explainable ranking; Phase 4).
export { retrieve, type Retrieved, type RetrievalExplanation } from "./memory/retrieval.ts";
