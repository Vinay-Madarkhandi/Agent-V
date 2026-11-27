// Stage 0: the cross-task results ledger. Read-only aggregation over task journals: outcomes, human
// interventions (expected decisions vs problem signals), structured policy rejections, run provenance.
// Deterministic; crafted journals in a disposable Supervisor home; no model, no worker.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS, paths } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { resultsLedger } from "../src/ledger.ts";
import { sourceDigest } from "../src/core/provenance.ts";

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-ledger-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

let n = 0;
function task(events: [string, object][], o: { projectId?: string } = {}): string {
  const id = `t-ledger${String(++n).padStart(4, "0")}`;
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load();
  j.append("task.created", { id, projectId: o.projectId ?? "lib", title: `task ${n}`, description: "d", constraints: [], budgets: DEFAULT_BUDGETS });
  j.append("requirement.recorded", { id: "R1", text: "do it", source: "task" });
  for (const [t, d] of events) j.append(t, d);
  j.snapshot();
  return id;
}
const PLAN = (version: number) => ({ plan: { version, approach: "a", steps: ["s"], criteria: [{ id: "AC1", text: "c", evidenceType: "command", requirementIds: ["R1"], revision: 1 }], touchSet: ["*.md"], risks: [], alternatives: [], memoryCited: [], status: "draft" } });
const env = (sourceDigest: string, configDigest: string) => ({ sourceDigest, configDigest, config: {}, node: "v24" });
const row = (id: string) => resultsLedger().tasks.find((t) => t.taskId === id)!;

describe("results ledger (read-only, derived from task journals)", () => {
  it("separates the decisions every task needs from interventions that signal a problem, including a change after the gate passed", () => {
    const id = task([
      ["plan.proposed", PLAN(1)], ["plan.rejected", { version: 1, reason: "too broad" }],
      ["plan.proposed", PLAN(2)], ["plan.approved", { version: 2 }], ["mode.changed", { mode: "Executing", reason: "approved" }],
      ["mode.changed", { mode: "ReadyForReview", reason: "gate passed" }],
      ["requirement.recorded", { id: "R2", text: "also log refusals", source: "change-request", decisionId: "dec-1" }],
      ["mode.changed", { mode: "Executing", reason: "change request" }],
      ["mode.changed", { mode: "Waiting", wait: "escalation", reason: "stuck" }], ["escalation.resumed", { reason: "resume" }],
      ["budget.raised", { field: "maxReasonerCalls", from: 40, to: 50 }],
      ["mode.changed", { mode: "Waiting", reason: "escalated: task wall-clock budget exhausted" }], ["escalation.resumed", { reason: "resume" }], // journaled before wait kinds existed
      ["task.accepted", {}], ["mode.changed", { mode: "Done", reason: "accepted" }],
    ]);
    const r = row(id);
    expect(r.outcome).toBe("done");
    expect(r.interventions.expected).toEqual({ planApprovals: 1, answers: 0, acceptances: 1 });
    expect(r.interventions.unplanned).toEqual({
      planRejections: 1, changeRequests: 1, changeRequestsAfterReadyForReview: 1, findingDismissals: 0, budgetRaises: 1,
      escalations: 2, resumes: 2, uncertainInstructions: 0, ownershipSuspensions: 0,
    });
    expect(r.interventions.total).toBe(9); // the post-gate change request is one act, counted once
    expect(r.requirements).toEqual({ total: 2, task: 1, changeRequests: 1, answers: 0, inherited: 0 });
    expect(r.plans).toEqual({ proposed: 2, approved: 1, rejected: 1, finalCriteria: 1 });
  });

  it("classifies policy rejections by code; journals from before Stage 0 are counted but marked unclassified", () => {
    const structured = task([
      ["policy.rejected", { action: "PROPOSE_PLAN", code: "PLAN_GROUNDING", reason: "x", forceEscalate: false, consecutive: 1 }],
      ["policy.rejected", { action: "PROPOSE_PLAN", code: "PLAN_GROUNDING", reason: "y", forceEscalate: false, consecutive: 2 }],
      ["policy.rejected", { action: "ASK_USER", code: "QUESTION_NOT_MATERIAL", reason: "z", forceEscalate: false, consecutive: 1 }],
    ]);
    const legacy = task([["observation", { kind: "action", summary: "ASK_USER proposed: r → REJECTED by policy: do not ask" }], ["observation", { kind: "action", summary: "PROPOSE_PLAN proposed: r" }]]);
    expect(row(structured).reasoner.policyRejections).toEqual({ total: 3, byCode: { PLAN_GROUNDING: 2, QUESTION_NOT_MATERIAL: 1 }, structured: true });
    expect(row(legacy).reasoner.policyRejections).toEqual({ total: 1, byCode: { "UNCLASSIFIED (pre-Stage-0 journal)": 1 }, structured: false });
  });

  it("records which Supervisor code and configuration ran each task, so results stay comparable", () => {
    const id = task([
      ["run.started", { pid: 1 }], ["run.ended", {}],
      ["run.started", { pid: 2, environment: env("a".repeat(64), "c".repeat(64)) }], ["run.ended", {}],
      ["run.started", { pid: 3, environment: env("a".repeat(64), "c".repeat(64)) }], ["run.ended", {}],
      ["run.started", { pid: 4, environment: env("b".repeat(64), "c".repeat(64)) }], ["run.ended", {}],
    ]);
    expect(row(id).provenance).toEqual({ runs: 4, runsWithoutProvenance: 1, environments: [{ sourceDigest: "a".repeat(64), configDigest: "c".repeat(64) }, { sourceDigest: "b".repeat(64), configDigest: "c".repeat(64) }], models: { reasoner: [], worker: [] } });
    expect(resultsLedger().supervisor.sourceDigest).toBe(sourceDigest());
  });

  it("filters by project, reports a corrupt journal without guessing, and never writes to any journal", () => {
    const other = task([], { projectId: "other" });
    const corrupt = "t-ledgercorrupt";
    mkdirSync(paths.task(corrupt), { recursive: true });
    writeFileSync(join(paths.task(corrupt), "journal.jsonl"), "{not json}\n{\"also\": \"bad\"}\n");
    const files = resultsLedger().tasks.map((t) => join(paths.task(t.taskId), "journal.jsonl"));
    const before = files.map((f) => [readFileSync(f, "utf8"), statSync(f).mtimeMs]);
    const all = resultsLedger();
    expect(files.map((f) => [readFileSync(f, "utf8"), statSync(f).mtimeMs])).toEqual(before);
    expect(all.tasks.find((t) => t.taskId === corrupt)).toMatchObject({ integrity: "corrupt", outcome: "open" });
    const only = resultsLedger({ projectId: "other" });
    expect(only.tasks.map((t) => t.taskId)).toEqual([other]);
    expect(only.totals).toMatchObject({ tasks: 1, byOutcome: { open: 1, done: 0 } });
  });
});
