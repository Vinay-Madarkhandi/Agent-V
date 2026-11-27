// Progress shown in the conversation, derived only from the task's persisted journal (the source of truth).
// An allowlist of meaningful records; bookkeeping is never shown. Every line is redacted and length-limited.
// Model reasoning prompts are not journal records and never appear; Reasoner rationales appear as recorded
// observations, the same text the Canvas dashboard shows.
import { redact } from "../util/misc.ts";
import type { JournalEntry } from "../journal.ts";
import type { Plan } from "../state.ts";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const clip = (s: string, n = 300) => {
  const r = redact(s.replace(/\s+/g, " ").trim());
  return r.length > n ? `${r.slice(0, n - 1)}…` : r;
};
const OBSERVATION_KINDS = new Set(["memory", "facts", "verification", "review", "gate", "workspace", "security", "cancel", "decision", "worker", "action", "escalation", "delivery"]);
const DISPATCH_STATES = new Set(["PROMPTING", "COMPLETED", "UNCERTAIN", "FAILED", "ABANDONED", "SUPERSEDED"]);

export interface ProgressLine {
  /** Stable per journal record, so re-showing the same record never duplicates it in the conversation. */
  id: string;
  kind: "read" | "think" | "execute" | "other";
  title: string;
}

/** One line for a journal record, or undefined when the record is bookkeeping. */
export function progressLine(taskId: string, e: Pick<JournalEntry, "seq" | "type" | "data">): ProgressLine | undefined {
  const d = (e.data ?? {}) as Record<string, unknown>;
  // Always ACP kind "other": T3 0.1.10 renders "read"/"execute"/"think" items with its own generic labels
  // (e.g. "Read file") and hides the title, which is the information shown here (verified in the T3 trial).
  const line = (_kind: ProgressLine["kind"], title: string): ProgressLine => ({ id: `sv-${taskId}-${e.seq}`, kind: "other", title: clip(title) });
  switch (e.type) {
    case "task.created": return line("other", `Task created: ${str(d.title)}`);
    case "requirement.recorded": return line("read", `Requirement ${str(d.id)} (${str(d.source)}): ${str(d.text)}`);
    case "facts.discovered": return line("read", `Repository facts discovered: ${String(d.factCount ?? "?")} facts at baseline ${str(d.identity).slice(0, 12)}`);
    case "memory.retrieved": return line("read", `Memory retrieved: ${Array.isArray(d.ids) ? d.ids.length : 0} record(s) applied to this task`);
    case "memory.captured": return line("other", `Memory captured: ${Array.isArray(d.ids) ? d.ids.join(", ") : ""}`);
    case "plan.proposed": {
      const p = (d.plan ?? {}) as Partial<Plan>;
      return line("think", `Plan v${p.version ?? "?"} proposed: ${str(p.approach)}`);
    }
    case "plan.approved": return line("other", `Plan v${String(d.version ?? "?")} approved`);
    case "plan.rejected": return line("other", `Plan v${String(d.version ?? "?")} rejected: ${str(d.reason)}`);
    case "decision.recorded": return line("other", `Decision (${str(d.by) || "user"}): ${str(d.text)}`);
    case "questions.asked": return line("think", `Questions for you: ${((d.questions as { id?: string; text?: string }[] | undefined) ?? []).map((q) => `${str(q.id)}: ${str(q.text)}`).join(" | ")}`);
    case "question.answered": return line("other", `Answered ${str(d.id)}: ${str(d.answer)}`);
    case "worker.created": return line("execute", `Worker allocated: ${str(d.role)} (${str(d.engine)})${d.readOnly ? ", read-only" : ""}`);
    case "worker.status": return ["retired", "closed"].includes(str(d.status)) ? line("other", `Worker ${str(d.status)}`) : undefined;
    case "dispatch.state": return DISPATCH_STATES.has(str(d.state)) ? line("execute", `Instruction ${str(d.id)}: ${str(d.state)}${d.note ? ` (${str(d.note)})` : ""}`) : undefined;
    case "verification.recorded": {
      const tests = (d.tests as unknown[] | undefined) ?? [];
      const cand = (d.candidate ?? {}) as { artifactSha?: string };
      return line("execute", `Verification ${str(d.id)}: ${d.passed ? "PASSED" : "FAILED"} · ${tests.length} test(s)${cand.artifactSha ? ` · candidate ${cand.artifactSha.slice(0, 12)}` : ""}`);
    }
    case "review.recorded": {
      const list = (v: unknown) => ((v as unknown[] | undefined) ?? []).map((x) => (typeof x === "string" ? x : str((x as { text?: unknown }).text)));
      const blocking = list(d.blocking);
      const nonBlocking = list(d.nonBlocking);
      return line("think", `Review ${str(d.id)}: ${str(d.outcome)}${d.scope ? ` (${str(d.scope)})` : ""} · blocking findings: ${blocking.length ? blocking.join("; ") : "none"} · suggestions: ${nonBlocking.length ? nonBlocking.join("; ") : "none"}`);
    }
    case "finding.dismissed": return line("other", `Finding ${str(d.id)} dismissed by the engineer: ${str(d.reason)}`);
    case "investigation.recorded": return line("read", `Investigation: ${str(d.question) || str(d.summary)}`);
    case "ownership.suspended": return line("other", `Suspended: ${((d.reasons as string[] | undefined) ?? []).join("; ")}`);
    case "escalation.resumed": return line("other", "Escalation resolved; work resumes");
    case "task.accepted": return line("other", "Accepted by the engineer");
    case "gate.rejected": return line("think", `Completion refused by the evidence gate: ${str(d.signature)}`);
    case "mode.changed": return line("other", `Status: ${str(d.mode)}${d.reason ? ` — ${str(d.reason)}` : ""}`);
    case "delivery.state": return line("execute", `Delivery: ${str(d.state)} ${str(d.artifactSha).slice(0, 12)}`);
    case "observation": return OBSERVATION_KINDS.has(str(d.kind)) ? line(str(d.kind) === "worker" ? "execute" : "other", `${str(d.kind)}: ${str(d.summary)}`) : undefined;
    default: return undefined;
  }
}
