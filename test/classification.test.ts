// Stage 2b: observation classification. Classifications are a separate append-only journal beside the task
// journals (which are never modified); agent proposals are never binding; only an engineer-confirmed DEFINITE
// class is; potential defects and inconclusive observations never become binding. Deterministic, disposable home.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS, paths } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { classificationsDir, confirm, isBinding, propose, readClassifications, statusBySubject } from "../src/evidence/classification.ts";
import { resultsLedger } from "../src/ledger.ts";

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "sv-cls-home-")); process.env.SUPERVISOR_HOME = home; });
afterAll(() => { delete process.env.SUPERVISOR_HOME; });

let n = 0;
/** A task whose engineer added R2 after the gate passed (a post-verification change request). */
function postGateTask(): string {
  const id = `t-cls${String(++n).padStart(4, "0")}`;
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load();
  j.append("task.created", { id, projectId: "lib", title: `task ${n}`, description: "d", constraints: [], budgets: DEFAULT_BUDGETS });
  j.append("requirement.recorded", { id: "R1", text: "return name and version", source: "task" });
  j.append("mode.changed", { mode: "ReadyForReview", reason: "gate passed" });
  j.append("requirement.recorded", { id: "R2", text: "also send Cache-Control: no-store", source: "change-request", decisionId: "dec-1" });
  j.append("mode.changed", { mode: "Executing", reason: "change request" });
  j.snapshot();
  return id;
}
const digest = (id: string) => readdirSync(paths.task(id)).sort().map((f) => `${f}:${createHash("sha256").update(readFileSync(join(paths.task(id), f))).digest("hex")}`).join(",");
const cr = (taskId: string) => ({ taskId, kind: "change-request" as const, ref: "R2" });
const pg = (id: string) => resultsLedger().tasks.find((t) => t.taskId === id)!;

describe("Stage 2b: observation classification", () => {
  it("records an agent's proposal beside the task journal, which stays byte-identical; a proposal is never binding", () => {
    const id = postGateTask();
    const before = digest(id);
    const p = propose({ subject: cr(id), class: "changed-requirement", rationale: "no frozen requirement mentions caching headers", evidence: ["R1 text", "plan v1 criteria"], by: "evaluator" });
    expect(digest(id)).toBe(before);
    expect(readFileSync(join(classificationsDir(), "journal.jsonl"), "utf8")).toContain(p.id);
    expect(p).toMatchObject({ kind: "proposed", by: { kind: "agent", name: "evaluator" } });
    expect(isBinding(p)).toBe(false);
    const st = statusBySubject().get(`${id}/change-request/R2`)!;
    expect(st.current).toBeUndefined();
    expect(st.binding).toBe(false);
    // The ledger shows the proposal but keeps counting the escaped-defect signal until the engineer decides.
    expect(pg(id).interventions.unplanned.changeRequestsAfterReadyForReview).toBe(1);
    expect(pg(id).postGateChangeRequests).toEqual([{ requirementId: "R2", status: "proposed", proposed: "changed-requirement", binding: false }]);
    expect(resultsLedger().totals.postGateChangeRequests).toMatchObject({ proposedOnly: 1, escapedDefectSignals: 1 });
  });

  it("the engineer's confirmation of a definite class is binding and settles the signal without rewriting it", () => {
    const id = postGateTask();
    const p = propose({ subject: cr(id), class: "changed-requirement", rationale: "r", evidence: ["e"], by: "evaluator" });
    const c = confirm({ proposalId: p.id, rationale: "I added it after review; it was never asked for" });
    expect(c).toMatchObject({ kind: "confirmed", class: "changed-requirement", proposalId: p.id, agreesWithProposal: true, by: { kind: "engineer" } });
    expect(isBinding(c)).toBe(true);
    expect(pg(id).postGateChangeRequests).toEqual([{ requirementId: "R2", status: "confirmed", proposed: "changed-requirement", confirmed: "changed-requirement", binding: true }]);
    expect(pg(id).interventions.unplanned.changeRequestsAfterReadyForReview).toBe(1); // the signal itself is preserved
    // The proposal is kept beside the decision: the record shows who proposed and who decided.
    expect(readClassifications().filter((r) => r.subject.taskId === id).map((r) => `${r.kind}:${r.by.kind}`)).toEqual(["proposed:agent", "confirmed:engineer"]);
  });

  it("the engineer may overrule a proposal; potential and inconclusive classes never become binding, even when confirmed", () => {
    const id = postGateTask();
    const p = propose({ subject: cr(id), class: "changed-requirement", rationale: "r", evidence: ["e"], by: "evaluator" });
    const over = confirm({ proposalId: p.id, class: "confirmed-defect", rationale: "the convention already required it" });
    expect(over).toMatchObject({ class: "confirmed-defect", agreesWithProposal: false });
    expect(pg(id).postGateChangeRequests[0]).toMatchObject({ status: "confirmed", confirmed: "confirmed-defect", binding: true });
    for (const cls of ["potential-defect", "inconclusive"]) {
      const r = confirm({ subject: cr(id), class: cls, rationale: "cannot tell yet" });
      expect(isBinding(r)).toBe(false);
      expect(statusBySubject().get(`${id}/change-request/R2`)).toMatchObject({ current: { class: cls }, binding: false });
    }
  });

  it("refuses an unknown task, subject, class or kind, a proposal without evidence, and a decision without a reason", () => {
    const id = postGateTask();
    expect(() => propose({ subject: cr("t-nope"), class: "inconclusive", rationale: "r", evidence: ["e"], by: "a" })).toThrow(/unknown task/);
    expect(() => propose({ subject: { taskId: id, kind: "change-request", ref: "R1" }, class: "inconclusive", rationale: "r", evidence: ["e"], by: "a" })).toThrow(/does not exist/); // R1 is not a change request
    expect(() => propose({ subject: cr(id), class: "probably-fine", rationale: "r", evidence: ["e"], by: "a" })).toThrow(/unknown class/);
    expect(() => propose({ subject: { taskId: id, kind: "rumour" as never, ref: "x" }, class: "inconclusive", rationale: "r", evidence: ["e"], by: "a" })).toThrow(/unknown subject kind/);
    expect(() => propose({ subject: cr(id), class: "inconclusive", rationale: "r", evidence: [], by: "a" })).toThrow(/evidence/);
    expect(() => confirm({ subject: cr(id), class: "inconclusive", rationale: " " })).toThrow(/reason is required/);
    expect(() => confirm({ proposalId: "cls-missing", rationale: "x" })).toThrow(/unknown proposal/);
  });

  it("redacts secrets from rationale and evidence", () => {
    const id = postGateTask();
    const p = propose({ subject: cr(id), class: "inconclusive", rationale: "token sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123 seen", evidence: ["ghp_abcdefghijklmnopqrstuvwxyz0123456789"], by: "a" });
    expect(JSON.stringify(p)).not.toMatch(/sk-ant-oat01-abcdefghij|ghp_abcdefghij/);
  });

  it("a task with an unclassified post-gate change request still counts it as an escaped-defect signal", () => {
    const id = postGateTask();
    expect(pg(id).postGateChangeRequests).toEqual([{ requirementId: "R2", status: "unclassified", binding: false }]);
  });
});
