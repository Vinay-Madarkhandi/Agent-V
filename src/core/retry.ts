// What a retry inherits (Phase 5B). Pure.
//
// A retry is a continuation of the same engineering objective, not an unrelated task. It inherits the engineer's
// approved, task-specific requirements and decisions WITH their provenance, and nothing else: no plan (a fresh plan
// is proposed and approved again), no execution evidence (verifications, reviews, findings, dispatches, workers),
// and nothing is turned into persistent memory (persistent preferences reach the retry only through retrieval).
//
// Inherited:
//  - every active requirement except the task itself (R1 is re-created from the same title and description):
//    material clarification answers and change requests (and, transitively, what an earlier retry inherited);
//  - the acceptance criteria of the LAST plan the engineer approved, each as a requirement the new plan must
//    cover (an approval is the engineer's decision on what "done" means for this objective);
//  - the engineer's task-specific decisions: clarification answers, change requests, the approved plan's
//    assumptions, and the reason of a plan rejection that no later approval superseded.
// Not inherited: plan approvals/rejections that a later approval superseded, budget decisions, resumes and
// other operational decisions.
import { lastApprovedPlan, type Decision, type Requirement, type TaskState } from "../state.ts";

export interface InheritedRequirement { text: string; inheritedFrom: { taskId: string; ref: string } }
export interface Inheritance { from: string; requirements: InheritedRequirement[]; decisions: string[] }

const TASK_DECISION = /^(Answer to |Change request from the engineer: |Requirement change from the engineer: )/;

export function retryInheritance(old: TaskState): Inheritance {
  const reqs: InheritedRequirement[] = [];
  const seen = new Set<string>();
  const add = (r: InheritedRequirement) => { const k = r.text.trim().toLowerCase(); if (!seen.has(k)) { seen.add(k); reqs.push(r); } };
  for (const r of (old.requirements ?? []).filter((x: Requirement) => x.status === "active" && x.source !== "task")) {
    add({ text: r.text, inheritedFrom: r.inheritedFrom ?? { taskId: old.id, ref: r.id } });
  }
  const approved = lastApprovedPlan(old);
  for (const c of approved?.criteria ?? []) {
    add({ text: `${c.text} [approved acceptance criterion ${c.id} of plan v${approved!.version}; evidence: ${c.evidenceType}${c.regression ? ", regression" : ""}]`, inheritedFrom: { taskId: old.id, ref: `plan-v${approved!.version}:${c.id}` } });
  }
  const decisions: string[] = [];
  for (const d of (old.decisions ?? []).filter((x: Decision) => x.by === "user" && TASK_DECISION.test(x.text))) decisions.push(`${d.text} (decision ${d.id})`);
  for (const a of approved?.assumptions ?? []) decisions.push(`Approved assumption ${a.id} of plan v${approved!.version}: ${a.text}`);
  const latest = old.plan;
  if (latest?.status === "rejected" && (!approved || approved.version < latest.version) && latest.rejectionReason) {
    decisions.push(`Plan v${latest.version} rejected by the engineer (not superseded by a later approval): ${latest.rejectionReason}`);
  }
  return { from: old.id, requirements: reqs, decisions: decisions.map((t) => `Inherited from ${old.id}: ${t}`) };
}
