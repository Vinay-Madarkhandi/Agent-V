// Learning v1 (Stage 3a), step 1: PURE extraction of candidate knowledge from one task's history.
//
// Inputs are exactly three, all from the Supervisor home being learned in:
//   - the task's reduced state and journal entries (what happened, and who decided what);
//   - the engineer's classifications of evaluation signals (evidence/classification.ts);
//   - nothing else. No file system, no evaluation material, no model text treated as fact.
//
// What may become a candidate (and only a CANDIDATE: never active, never binding on its own):
//   engineer decisions    plan-rejection reasons, change requests before the gate, material answers,
//                         finding dismissals WITH the engineer's disposition;
//   confirmed observations a post-gate change request the engineer classified as a confirmed defect
//                         (an escaped-defect lesson) or a changed preference;
//   repeated procedure    the same completion-gate rejection code at least twice in one task (fixed text per
//                         code; the Reasoner's own words are never used).
// What is WITHHELD (reported, never learned): unclassified, proposed-only, potential-defect and inconclusive
// observations; changed requirements (not evidence of a defect); dismissals without a disposition, and
// dismissals for a changed requirement (not evidence the reviewer was wrong).
//
// Usage: which memory records the task retrieved, which the approved plan applied (memoryCited) or explicitly
// did not apply (memoryNotApplied), and the task's outcome. These are ASSOCIATIONS: a successful task after a
// retrieval is never evidence that the memory caused the success. Only the engineer's own words that NAME a
// record (a rejection reason or a defect classification citing its id) count as evidence against it.
import type { NewRecord } from "../memory.ts";
import type { SubjectStatus } from "../evidence/classification.ts";
import { lastApprovedPlan, type TaskState } from "../state.ts";
import type { JournalEntry } from "../journal.ts";
import { sha256 } from "../util/misc.ts";

export type Uncertainty = "low" | "medium" | "high";
export const DISMISSAL_DISPOSITIONS = ["false-positive", "changed-requirement", "preference", "accepted-trade-off", "risk-accepted"] as const;
export type DismissalDisposition = (typeof DISMISSAL_DISPOSITIONS)[number];

export type SignalKind = "plan-rejection" | "change-request" | "answer" | "escaped-defect" | "changed-preference" | "dismissal" | "repeated-gate-code";

/** Learning metadata stored on the candidate record (memory.ts MemoryRecord.learning). */
export interface LearningMeta {
  signal: SignalKind | "consolidated";
  /** Where the evidence is, precisely enough to re-read it: task id, journal seq, requirement/finding/classification id. */
  evidence: { taskId: string; ref: string; seq?: number }[];
  uncertainty: Uncertainty;
  uncertaintyNote: string;
  /** Project knowledge stays project knowledge; reuse elsewhere is only ever proposed, and only by consolidation. */
  transfer: "project-only" | "proposed-reusable";
  transferNote: string;
  /** Consolidated candidates: the member records and the number of independent tasks behind them. */
  members?: string[];
  independentTasks?: number;
  /** Active records this candidate contradicts (same subject, different statement); the engineer decides. */
  contradicts?: string[];
}

export interface Candidate { key: string; record: NewRecord & { learning: LearningMeta } }
export interface Withheld { signal: string; ref: string; why: string }
export type TaskOutcome = "accepted" | "cancelled" | "handed-over" | "failed" | "open";
export interface Usage {
  recordId: string; taskId: string; retrieved: boolean; applied: boolean;
  /** The approved plan declared it not applicable, with a reason (an engineer-approved applicability exception). */
  notApplied?: string;
  outcome: TaskOutcome;
  /** A post-gate change request in this task was confirmed by the engineer as an escaped defect. */
  escapedDefect: boolean;
  /** The record was cited by a plan the engineer rejected. */
  citedByRejectedPlan: boolean;
}
/** Engineer-attributed evidence about an existing record: only the engineer's words naming the record's id. */
export interface EvidenceLink { recordId: string; kind: "contradicts" | "applicability-exception"; taskId: string; ref: string; text: string }
export interface Extraction { taskId: string; projectId: string; candidates: Candidate[]; withheld: Withheld[]; usage: Usage[]; evidence: EvidenceLink[] }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const MEMORY_ID = /\bmem-[a-z0-9]{6,}\b/g;
const OUTCOME: Record<string, TaskOutcome> = { Done: "accepted", Cancelled: "cancelled", HandedOver: "handed-over", Failed: "failed" };

/** Fixed, Supervisor-authored procedure text per completion-gate code (never the Reasoner's words). */
export const GATE_PROCEDURES: Record<string, string> = {
  TESTS_NOT_EXECUTED: "Before claiming completion, run the project's verification so the tests named as evidence actually executed.",
  TEST_NOT_EXECUTED: "Before claiming completion, make sure every test cited as evidence ran in the latest verification.",
  VERIFICATION_FAILED: "Do not claim completion while the latest verification fails; fix the failure and verify again first.",
  VERIFICATION_STALE: "Re-run verification after the last change before claiming completion; evidence must match the final state.",
  NO_VERIFICATION: "Run verification before claiming completion.",
  SEMANTIC_EVIDENCE_MISSING: "For each acceptance criterion, cite a test that exercises the criterion itself, not only related code.",
  TEST_COVERAGE_UNCONFIRMED: "Name, for each criterion, the test that verifies it, and make sure the review confirms that coverage.",
  TEST_NOT_NEW_OR_CHANGED: "Behaviour changes need a new or changed test as evidence; pre-existing tests only show regressions.",
  TEST_NO_ASSERTIONS: "Evidence tests must assert the behaviour; a test without assertions is not evidence.",
  TEST_DISABLED: "Never disable or skip a test to obtain a passing verification.",
  TEST_SKIPPED: "Never disable or skip a test to obtain a passing verification.",
  TEST_WEAKENING: "Do not weaken existing tests or assertions; change the code, or ask the engineer to change the requirement.",
  EVIDENCE_REF_INVALID: "Cite evidence only by the identifiers the Supervisor reported (verification, test, review ids).",
  EVIDENCE_TYPE_UNSUPPORTED: "Use only the supported evidence types (test, diff, command, review) for acceptance criteria.",
  EVIDENCE_CONTRADICTS: "Do not claim a criterion is met when the recorded evidence shows otherwise.",
  REVIEW_MISSING: "Obtain an independent review of the final candidate before claiming completion.",
  REVIEW_NOT_COMPLETED: "Wait for the review of the final candidate to complete before claiming completion.",
  REVIEW_SCOPE_MISMATCH: "The review must cover the final candidate and the current criteria; request it after the last change.",
  FINDING_OPEN: "Resolve every open blocking finding with corrective evidence before claiming completion.",
  SCOPE_VIOLATION: "Keep changes inside the approved touch set; propose a plan revision before touching other files.",
  FORBIDDEN_CHANGE: "Never change files the project marks as forbidden.",
  NO_CHANGES: "Do not claim completion before the change exists in the workspace.",
};

/**
 * One task → candidates, withheld signals, usage and engineer-attributed evidence. Deterministic: the same journal
 * and classifications always give the same keys and records (idempotent extraction).
 */
export function extractFromTask(s: TaskState, entries: JournalEntry[], classified: Map<string, SubjectStatus>): Extraction {
  const out: Extraction = { taskId: s.id, projectId: s.projectId, candidates: [], withheld: [], usage: [], evidence: [] };
  const scope = `project:${s.projectId}`;
  const at = new Date(0).toISOString(); // provenance time comes from the journal entry, never the clock (determinism)
  const ts = (seq?: number) => entries.find((e) => e.seq === seq)?.ts ?? at;
  const add = (signal: SignalKind, ref: string, seq: number | undefined, r: Omit<NewRecord, "scope" | "provenance" | "alternatives" | "tags"> & { tags?: string[] }, meta: Omit<LearningMeta, "signal" | "evidence" | "transfer" | "transferNote"> & Partial<Pick<LearningMeta, "transfer" | "transferNote">>) => {
    const key = `learn:${s.id}:${signal}:${ref}`;
    out.candidates.push({
      key,
      record: {
        ...r, key, scope, alternatives: [], tags: ["learning", signal, ...(r.tags ?? [])],
        provenance: [{ taskId: s.id, ...(seq !== undefined ? { seq } : {}), kind: `learning:${signal}`, at: ts(seq) }],
        learning: { signal, evidence: [{ taskId: s.id, ref, ...(seq !== undefined ? { seq } : {}) }], transfer: meta.transfer ?? "project-only", transferNote: meta.transferNote ?? `project knowledge of ${s.projectId}; reuse elsewhere is only proposed by consolidation across independent projects, and only the engineer widens a scope`, uncertainty: meta.uncertainty, uncertaintyNote: meta.uncertaintyNote },
      },
    });
  };
  const seqOf = (type: string, pred: (d: Record<string, unknown>) => boolean) => entries.find((e) => e.type === type && pred(e.data as Record<string, unknown>))?.seq;
  const taskLabel = clip(s.title, 100);

  // 1. Plan rejections: the engineer's own correction of a plan.
  const plans = [...s.planHistory, ...(s.plan ? [s.plan] : [])].filter((p, i, a) => a.findIndex((x) => x.version === p.version) === i);
  for (const p of plans.filter((x) => x.status === "rejected" && x.rejectionReason?.trim())) {
    const seq = seqOf("plan.rejected", (d) => d.version === p.version);
    add("plan-rejection", `plan-v${p.version}`, seq, {
      kind: "correction", generality: "case", authority: "user-stated", title: clip(`Correction: ${p.rejectionReason!}`, 110), statement: p.rejectionReason!.trim(),
      context: `The engineer rejected plan v${p.version} of task "${taskLabel}" with these words.`, rationale: "The engineer's stated reason for rejecting a plan.",
      appliesWhen: `tasks in project ${s.projectId}`, notWhen: "",
    }, { uncertainty: "medium", uncertaintyNote: "one correction of one plan; whether it applies beyond this task is unknown until it recurs or the engineer generalises it" });
    for (const id of new Set(p.rejectionReason!.match(MEMORY_ID) ?? [])) if (p.memoryCited.includes(id)) out.evidence.push({ recordId: id, kind: "contradicts", taskId: s.id, ref: `plan-v${p.version}`, text: clip(p.rejectionReason!, 300) });
  }

  // 2. Change requests: before the gate a correction; after it, only what the engineer's classification settles.
  let ready = false;
  const postGate = new Set<string>();
  for (const e of entries) {
    const d = e.data as Record<string, unknown>;
    if (e.type === "mode.changed") ready = d.mode === "ReadyForReview";
    if (e.type === "requirement.recorded" && d.source === "change-request" && ready) postGate.add(String(d.id));
  }
  let escaped = false;
  for (const r of (s.requirements ?? []).filter((x) => x.source === "change-request")) {
    const seq = seqOf("requirement.recorded", (d) => d.id === r.id);
    if (!postGate.has(r.id)) {
      add("change-request", r.id, seq, {
        kind: "correction", generality: "case", authority: "user-stated", title: clip(`Requirement added during work: ${r.text}`, 110), statement: r.text.trim(),
        context: `The engineer added requirement ${r.id} to task "${taskLabel}" before the completion gate.`, rationale: "A requirement the original request did not state.",
        appliesWhen: `tasks in project ${s.projectId}`, notWhen: "",
      }, { uncertainty: "medium", uncertaintyNote: "a requirement of one task; it may be specific to that task" });
      continue;
    }
    const st = classified.get(`${s.id}/change-request/${r.id}`);
    const cur = st?.current;
    if (!st || !cur) { out.withheld.push({ signal: "post-gate change request", ref: r.id, why: st?.proposals.length ? "only an agent proposal exists; the engineer has not classified it" : "not classified" }); continue; }
    if (!st.binding) { out.withheld.push({ signal: "post-gate change request", ref: r.id, why: `classified ${cur.class}: uncertain observations never become knowledge` }); continue; }
    if (cur.class === "confirmed-defect") {
      escaped = true;
      add("escaped-defect", r.id, seq, {
        kind: "lesson", generality: "case", authority: "verified", title: clip(`Escaped defect: ${r.text}`, 110),
        statement: `The completion gate passed, but the engineer confirmed a defect: ${r.text.trim()}`,
        context: `Post-gate change request ${r.id} in task "${taskLabel}", classified confirmed-defect by the engineer (${cur.id}).`, rationale: cur.rationale,
        appliesWhen: `tasks in project ${s.projectId}`, notWhen: "",
      }, { uncertainty: "low", uncertaintyNote: "an engineer-confirmed defect of one delivered artifact; the lesson is what was missed, not why" });
      for (const id of new Set(cur.rationale.match(MEMORY_ID) ?? [])) out.evidence.push({ recordId: id, kind: "contradicts", taskId: s.id, ref: cur.id, text: clip(cur.rationale, 300) });
    } else if (cur.class === "changed-preference") {
      add("changed-preference", r.id, seq, {
        kind: "preference", generality: "case", authority: "user-stated", title: clip(`Preference: ${r.text}`, 110), statement: r.text.trim(),
        context: `Post-gate change request ${r.id} in task "${taskLabel}", classified changed-preference by the engineer (${cur.id}).`, rationale: cur.rationale,
        appliesWhen: `tasks in project ${s.projectId}`, notWhen: "",
      }, { uncertainty: "medium", uncertaintyNote: "a preference stated once; not a correctness rule" });
    } else {
      out.withheld.push({ signal: "post-gate change request", ref: r.id, why: "changed requirement: a new requirement, not evidence of a defect or of a gate failure (the requirement itself is in the task record)" });
    }
  }

  // 3. Material answers to the Reasoner's questions: the engineer's decisions.
  for (const q of s.questions.filter((x) => x.answer?.trim() && x.kind && ["business", "security", "architecture", "requirement"].includes(x.kind))) {
    const seq = seqOf("question.answered", (d) => d.id === q.id);
    add("answer", q.id, seq, {
      kind: "decision", generality: "case", authority: "user-stated", title: clip(`Decision: ${q.answer!}`, 110), statement: `${clip(q.text, 200)} → ${q.answer!.trim()}`,
      context: `The engineer's answer to a ${q.kind} question in task "${taskLabel}".`, rationale: "The engineer's own answer.", appliesWhen: `tasks in project ${s.projectId}`, notWhen: "",
    }, { uncertainty: "medium", uncertaintyNote: "a decision for one task; it may not hold for other work" });
  }

  // 4. Finding dismissals: a dismissal is NOT evidence the reviewer was wrong unless the engineer says so.
  for (const e of entries.filter((x) => x.type === "finding.dismissed")) {
    const d = e.data as { id: string; reason: string; disposition?: DismissalDisposition };
    const f = (s.findings ?? []).find((x) => x.id === d.id);
    const claim = clip(f?.text ?? d.id, 160);
    const base = { generality: "case" as const, authority: "user-stated" as const, appliesWhen: `tasks in project ${s.projectId}`, notWhen: "" };
    const ctx = `Blocking review finding ${d.id} in task "${taskLabel}" (reviewer's claim, quoted: "${claim}"), dismissed by the engineer as ${d.disposition ?? "unspecified"}.`;
    switch (d.disposition) {
      case "false-positive":
        add("dismissal", d.id, e.seq, { ...base, kind: "lesson", title: clip(`Reviewer false positive: ${d.reason}`, 110), statement: `The engineer judged this reviewer finding a false positive: ${d.reason.trim()}`, context: ctx, rationale: d.reason, tags: ["reviewer-calibration", "false-positive"] },
          { uncertainty: "medium", uncertaintyNote: "one engineer judgement of one finding; it calibrates review in this project, it does not prove the reviewer is generally wrong" });
        break;
      case "preference":
        add("dismissal", d.id, e.seq, { ...base, kind: "preference", title: clip(`Preference: ${d.reason}`, 110), statement: d.reason.trim(), context: ctx, rationale: "The finding concerned a preference, not correctness.", tags: ["preference-difference"] },
          { uncertainty: "medium", uncertaintyNote: "a preference difference, not a defect and not a reviewer error" });
        break;
      case "accepted-trade-off":
        add("dismissal", d.id, e.seq, { ...base, kind: "decision", title: clip(`Accepted trade-off: ${d.reason}`, 110), statement: `Accepted trade-off: ${d.reason.trim()}`, context: ctx, rationale: d.reason, tags: ["trade-off"] },
          { uncertainty: "medium", uncertaintyNote: "the finding may be valid; the engineer accepted its cost in this context" });
        break;
      case "risk-accepted":
        add("dismissal", d.id, e.seq, { ...base, kind: "decision", title: clip(`Risk accepted: ${d.reason}`, 110), statement: `The engineer explicitly accepted this risk for this task: ${d.reason.trim()}`, context: ctx, rationale: d.reason, notWhen: "any other task without the engineer's own decision", tags: ["risk-acceptance"] },
          { uncertainty: "high", uncertaintyNote: "a risk acceptance is not evidence the finding was wrong and never generalises on its own" });
        break;
      case "changed-requirement":
        out.withheld.push({ signal: "finding dismissal", ref: d.id, why: "dismissed because the requirement changed: not evidence that the reviewer was wrong" });
        break;
      default:
        out.withheld.push({ signal: "finding dismissal", ref: d.id, why: "no disposition recorded: a dismissal alone is not evidence that the reviewer was wrong" });
    }
  }

  // 5. Repeated completion-gate rejections with the same code: a procedure the work kept missing (inferred).
  const codes = new Map<string, number[]>();
  for (const e of entries.filter((x) => x.type === "gate.rejected")) for (const p of ((e.data as { problems?: { code: string }[] }).problems ?? [])) codes.set(p.code, [...(codes.get(p.code) ?? []), e.seq]);
  for (const [code, seqs] of [...codes].sort(([a], [b]) => a.localeCompare(b))) {
    const uniq = [...new Set(seqs)];
    if (uniq.length < 2 || !GATE_PROCEDURES[code]) continue;
    add("repeated-gate-code", code, uniq[0], {
      kind: "procedure", generality: "case", authority: "inferred", title: clip(`Procedure: ${GATE_PROCEDURES[code]}`, 110), statement: GATE_PROCEDURES[code],
      context: `The completion gate rejected a completion claim with ${code} ${uniq.length} times in task "${taskLabel}".`, rationale: `Supervisor-authored text for gate code ${code}.`,
      appliesWhen: `tasks in project ${s.projectId}`, notWhen: "",
    }, { uncertainty: "medium", uncertaintyNote: "a recurring gate problem in one task; the fixed text is the Supervisor's, not a confirmed rule" });
  }

  // 6. Usage and outcome (associations only).
  const approved = lastApprovedPlan(s);
  const rejectedCites = new Set(plans.filter((p) => p.status === "rejected").flatMap((p) => p.memoryCited));
  const outcome = OUTCOME[s.mode] ?? "open";
  const ids = new Set([...(s.memoryRetrieved ?? []), ...(approved?.memoryCited ?? []), ...(approved?.memoryNotApplied ?? []).map((m) => m.id), ...rejectedCites]);
  for (const id of [...ids].sort()) {
    const na = approved?.memoryNotApplied?.find((m) => m.id === id);
    out.usage.push({ recordId: id, taskId: s.id, retrieved: (s.memoryRetrieved ?? []).includes(id), applied: !!approved?.memoryCited.includes(id), ...(na ? { notApplied: na.reason } : {}), outcome, escapedDefect: escaped, citedByRejectedPlan: rejectedCites.has(id) });
    if (na) out.evidence.push({ recordId: id, kind: "applicability-exception", taskId: s.id, ref: `plan-v${approved!.version}`, text: clip(na.reason, 300) });
  }
  return out;
}

export const statementDigest = (t: string) => sha256(t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()).slice(0, 16);
