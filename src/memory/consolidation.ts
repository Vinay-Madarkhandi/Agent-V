// Memory consolidation (Phase 4, L17). Pure builders: what may become memory, and how.
//
// An EPISODE describes what was actually delivered and verified: the original problem (requirements), the
// engineer's decisions, the delivered artifact (changed files), the constraints, the verification evidence
// and the outcome. It is never built from plan prose (approach text, revision notes) or worker messages,
// which are claims, can be stale and are attacker-influenced. Only a task whose delivery was INSPECTED as
// applied becomes a verified precedent; failed, cancelled, uncertain or undelivered work never does.
import type { ScopeContext, NewRecord } from "../memory.ts";
import type { TaskState } from "../state.ts";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function episodeRecord(s: TaskState, ctx: Pick<ScopeContext, "projectId">, extra: { seq?: number; ledgerFile?: string } = {}): NewRecord {
  const v = s.verifications.at(-1);
  if (!s.delivery || s.delivery.state !== "applied" || !v || ["Cancelled", "Failed", "HandedOver"].includes(s.mode)) {
    throw new Error(`task ${s.id} is not a delivered, inspected outcome; it cannot become a verified precedent`);
  }
  const reqs = (s.requirements ?? []).filter((r) => r.status === "active");
  const problem = reqs.length ? reqs.map((r) => `${r.id} (${r.source}): ${clip(r.text, 300)}`).join("; ") : clip(`${s.title}: ${s.description}`, 400);
  const decisions = s.decisions.filter((d) => d.by === "user" && !/^Delivery artifact /.test(d.text)).map((d) => clip(d.text, 200));
  const answers = s.questions.filter((q) => q.answer !== undefined).map((q) => `${clip(q.text, 120)} → ${clip(q.answer!, 160)}`);
  const tests = v.tests.filter((t) => t.status === "passed").length;
  const statement = [
    `Problem: ${problem}.`,
    decisions.length || answers.length ? `Decisions: ${[...decisions, ...answers].join("; ")}.` : "",
    s.constraints.length ? `Constraints: ${s.constraints.map((c) => clip(c, 160)).join("; ")}.` : "",
    `Delivered: ${v.changedFiles.slice(0, 40).join(", ")}${v.changedFiles.length > 40 ? ` (+${v.changedFiles.length - 40} more)` : ""}.`,
    s.plan ? `Acceptance criteria met: ${s.plan.criteria.map((c) => `${c.id} ${clip(c.text, 120)}`).join("; ")}.` : "",
    `Evidence: verified by ${v.commands.map((c) => c.id).join(", ") || "no command"}; ${tests} test(s) passed; verification ${v.id} at ${v.stateId.slice(0, 12)}.`,
    `Outcome: delivered and accepted; artifact ${s.delivery.artifactSha.slice(0, 12)}.`,
  ].filter(Boolean).join(" ");
  // Reusable lessons only from the engineer's own corrections (rejected plans), never from model text.
  const lessons = s.planHistory.filter((p) => p.status === "rejected" && p.rejectionReason).map((p) => clip(p.rejectionReason!, 200));
  return {
    key: `episode:${s.id}`, scope: `project:${ctx.projectId}`, kind: "episode", generality: "case", title: clip(`Delivered: ${s.title}`, 120),
    statement, context: clip(s.description, 800),
    rationale: lessons.length ? `Engineer corrections during the task: ${lessons.join("; ")}` : "Accepted by the engineer after inspected delivery.",
    alternatives: [], appliesWhen: `similar work in project ${ctx.projectId}`, notWhen: "", authority: "verified",
    provenance: [{ taskId: s.id, ...(extra.seq !== undefined ? { seq: extra.seq } : {}), kind: "acceptance", at: new Date().toISOString() }], tags: ["episode"],
    evidence: { taskId: s.id, artifactSha: s.delivery.artifactSha, verificationId: v.id, ...(extra.ledgerFile ? { ledgerFile: extra.ledgerFile } : {}) },
  };
}
