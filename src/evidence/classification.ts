// Observation classification (Stage 2b). An evaluation signal (a change request after the gate passed, a review
// finding, a failed verification, an observation) gets exactly one class:
//
//   confirmed-defect     the artifact violates a stated requirement, answer, convention or decision (reproducible oracle)
//   potential-defect     plausible but unconfirmed, or confirmed only against an unstated invariant or another environment
//   changed-requirement  a requirement the frozen requirements and answers did not contain or imply
//   changed-preference   the same thing done differently, with no correctness impact
//   inconclusive         the evidence cannot decide; say what would
//
// Classifications live in their OWN append-only journal ($SUPERVISOR_HOME/classifications/), never in the task
// journal they describe: the original record is preserved byte for byte and the classification sits beside it.
//
// Two kinds of record that are never confused:
//   proposed   by an agent (the Supervisor or an evaluator), with its evidence. Never binding.
//   confirmed  by the engineer, through the CLI only. It may agree with or overrule a proposal.
// Only an engineer-confirmed classification of a DEFINITE class is binding (`isBinding`). A potential defect or an
// inconclusive observation is never binding, whoever recorded it, so uncertain observations cannot become
// engineering knowledge. Nothing in the Supervisor's decision path or memory reads this journal; the ledger reads it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { paths, supervisorHome } from "../config.ts";
import { Journal, type JournalEntry } from "../journal.ts";
import { emptyTask, reduce, type TaskState } from "../state.ts";
import { withFileLock } from "../util/lock.ts";
import { newId, nowIso, redact } from "../util/misc.ts";

export const CLASSES = ["confirmed-defect", "potential-defect", "changed-requirement", "changed-preference", "inconclusive"] as const;
export type ObservationClass = (typeof CLASSES)[number];
/** Classes that settle an observation. The other two keep it open, even after the engineer confirms them. */
export const DEFINITE: readonly ObservationClass[] = ["confirmed-defect", "changed-requirement", "changed-preference"];

export const SUBJECT_KINDS = ["change-request", "finding", "verification", "observation"] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];
export interface Subject { taskId: string; kind: SubjectKind; ref: string }

export interface Proposed {
  kind: "proposed"; id: string; at: string; subject: Subject; class: ObservationClass; rationale: string; evidence: string[];
  by: { kind: "agent"; name: string };
}
export interface Confirmed {
  kind: "confirmed"; id: string; at: string; subject: Subject; class: ObservationClass; rationale: string;
  /** The proposal this decision answers, and whether it agrees with it (false = the engineer overruled it). */
  proposalId?: string; agreesWithProposal?: boolean;
  by: { kind: "engineer" };
}
export type ClassificationRecord = Proposed | Confirmed;

export interface ClassificationState { records: ClassificationRecord[] }
const SCHEMA = "1";
const initial = (): ClassificationState => ({ records: [] });
function reducer(s: ClassificationState, e: JournalEntry): ClassificationState {
  if (e.type === "classification.proposed" || e.type === "classification.confirmed") return { records: [...s.records, e.data as ClassificationRecord] };
  return s;
}

export const classificationsDir = () => join(supervisorHome(), "classifications");
export const subjectKey = (s: Subject) => `${s.taskId}/${s.kind}/${s.ref}`;
export const isBinding = (r: ClassificationRecord): boolean => r.kind === "confirmed" && DEFINITE.includes(r.class);

export class ClassificationError extends Error {}

function assertClass(c: string): asserts c is ObservationClass {
  if (!(CLASSES as readonly string[]).includes(c)) throw new ClassificationError(`unknown class "${c}"; one of: ${CLASSES.join(", ")}`);
}

/** The subject must exist in its task journal (read-only; the task journal is never written here). */
export function assertSubject(s: Subject): void {
  if (!(SUBJECT_KINDS as readonly string[]).includes(s.kind)) throw new ClassificationError(`unknown subject kind "${s.kind}"; one of: ${SUBJECT_KINDS.join(", ")}`);
  const file = join(paths.task(s.taskId), "journal.jsonl");
  if (!existsSync(file)) throw new ClassificationError(`unknown task ${s.taskId}`);
  const { entries } = Journal.readEntries(file);
  let st: TaskState = emptyTask();
  for (const e of entries) st = reduce(st, e);
  const found =
    s.kind === "change-request" ? (st.requirements ?? []).some((r) => r.id === s.ref && r.source === "change-request")
    : s.kind === "finding" ? (st.findings ?? []).some((f) => f.id === s.ref)
    : s.kind === "verification" ? st.verifications.some((v) => v.id === s.ref)
    : entries.some((e) => String(e.seq) === s.ref);
  if (!found) throw new ClassificationError(`${s.kind} ${s.ref} does not exist in task ${s.taskId}`);
}

const text = (t: string, what: string, max = 2000) => {
  const v = redact(String(t ?? "")).trim();
  if (!v) throw new ClassificationError(`${what} is required`);
  return v.slice(0, max);
};

function withStore<T>(fn: (j: Journal<ClassificationState>) => T): T {
  const dir = classificationsDir();
  return withFileLock(join(dir, "lock"), "classification journal", () => {
    const j = new Journal<ClassificationState>(dir, reducer, initial, 50, SCHEMA);
    j.load();
    const r = fn(j);
    j.snapshot();
    return r;
  });
}

/** An agent's proposal: evidence required, never binding. */
export function propose(o: { subject: Subject; class: string; rationale: string; evidence: string[]; by: string }): Proposed {
  assertClass(o.class);
  assertSubject(o.subject);
  const name = text(o.by, "the proposing agent's name", 120);
  const evidence = (o.evidence ?? []).map((e) => redact(String(e)).trim().slice(0, 1000)).filter(Boolean);
  if (!evidence.length) throw new ClassificationError("a proposal needs at least one piece of evidence");
  const rec: Proposed = { kind: "proposed", id: newId("cls"), at: nowIso(), subject: o.subject, class: o.class, rationale: text(o.rationale, "a rationale"), evidence, by: { kind: "agent", name } };
  return withStore((j) => { j.append("classification.proposed", rec); return rec; });
}

/**
 * The engineer's decision (CLI only; the Supervisor never calls this). Either answers a proposal (`proposalId`,
 * optionally overruling its class) or classifies a subject directly.
 */
export function confirm(o: { proposalId?: string; subject?: Subject; class?: string; rationale: string }): Confirmed {
  return withStore((j) => {
    let subject = o.subject, cls = o.class, agrees: boolean | undefined;
    if (o.proposalId) {
      const p = j.state.records.find((r): r is Proposed => r.kind === "proposed" && r.id === o.proposalId);
      if (!p) throw new ClassificationError(`unknown proposal ${o.proposalId}`);
      subject = p.subject;
      cls = cls ?? p.class;
      agrees = cls === p.class;
    }
    if (!subject || !cls) throw new ClassificationError("name a proposal, or a subject and a class");
    assertClass(cls);
    assertSubject(subject);
    const rec: Confirmed = { kind: "confirmed", id: newId("cls"), at: nowIso(), subject, class: cls, rationale: text(o.rationale, "a reason"), ...(o.proposalId ? { proposalId: o.proposalId, agreesWithProposal: agrees } : {}), by: { kind: "engineer" } };
    j.append("classification.confirmed", rec);
    return rec;
  });
}

/** Every record, read-only (no lock, no repair, no snapshot): safe for the ledger and the dashboard. */
export function readClassifications(): ClassificationRecord[] {
  const file = join(classificationsDir(), "journal.jsonl");
  if (!existsSync(file)) return [];
  let s = initial();
  for (const e of Journal.readEntries(file).entries) s = reducer(s, e);
  return s.records;
}

export interface SubjectStatus {
  subject: Subject;
  proposals: Proposed[];
  confirmations: Confirmed[];
  /** The engineer's latest decision, if any. Proposals never set it. */
  current?: Confirmed;
  /** Settled and usable as engineering knowledge: an engineer-confirmed definite class. */
  binding: boolean;
}

export function statusBySubject(records = readClassifications()): Map<string, SubjectStatus> {
  const m = new Map<string, SubjectStatus>();
  for (const r of records) {
    const k = subjectKey(r.subject);
    const st = m.get(k) ?? { subject: r.subject, proposals: [], confirmations: [], binding: false };
    if (r.kind === "proposed") st.proposals.push(r);
    else { st.confirmations.push(r); st.current = r; st.binding = isBinding(r); }
    m.set(k, st);
  }
  return m;
}
