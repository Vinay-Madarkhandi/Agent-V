// Reports: escalation and completion reports (pure rendering of task state and evidence).
// Extracted from the Supervisor in Phase 4 (behaviour unchanged): the Supervisor is the composition root;
// dependency direction: supervisor → delivery/evidence → workers → runtime.
import { DEFAULT_BUDGETS } from "../config.ts";
import { type TaskState } from "../state.ts";
import type { EvidenceRecord } from "../evidence/gate.ts";
import { currentReview, diagnose, readOnlyBudget, type FailureClass } from "../diagnostics.ts";

export function report(s: TaskState, headline: string, options: string[], known?: { cause: string; cls: FailureClass }): string {
  const v = s.verifications.at(-1);
  const u = s.used;
  const b = s.budgets;
  const ro = readOnlyBudget(s, DEFAULT_BUDGETS.maxReadOnlyWorkerRuns!);
  const dx = diagnose(s, known);
  return [
    `# Escalation: ${s.title} (${s.id})`,
    `**Stopping condition:** ${headline}`,
    dx.cause ? `**Underlying cause:** ${dx.cause}` : "",
    `**Mode:** ${s.mode}${s.modeReason ? ` (${s.modeReason})` : ""}`,
    `**Budgets used:** worker turns ${u.workerTurns}/${b.maxWorkerTurns}, read-only workers ${ro.used}/${ro.max}, consecutive corrections ${u.consecutiveCorrections}/${b.maxConsecutiveCorrections}, reasoner calls ${u.reasonerCalls}/${b.maxReasonerCalls}, verification runs ${u.verificationRuns}/${b.maxVerificationRuns}`,
    s.plan ? `**Plan v${s.plan.version} (${s.plan.status}):** ${s.plan.approach}\nCriteria: ${s.plan.criteria.map((c) => `${c.id} ${c.text}`).join("; ")}` : "",
    v ? `**Latest verification ${v.id}:** ${v.passed ? "passed" : "FAILED"} at ${v.stateId.slice(0, 12)}; failing tests: ${v.tests.filter((t) => t.status === "failed" || t.status === "error").map((t) => `${t.className}.${t.name}`).join(", ") || "none"}; changed: ${v.changedFiles.join(", ") || "none"}` : "**Latest verification:** none",
    `**Safe to resume:**\n${dx.safeToResume.map((x) => `- ${x}`).join("\n")}`,
    dx.recovery.length ? `**Recovery:**\n${dx.recovery.map((x) => `- ${x}`).join("\n")}` : "",
    `**Recent instructions:** ${s.dispatchOrder.slice(-5).map((id) => `${id}=${s.dispatches[id].state}`).join(", ") || "none"}`,
    `**Recent observations:**\n${s.observations.slice(-8).map((o) => `- ${o.kind}: ${o.summary.slice(0, 240)}`).join("\n")}`,
    `**Options:**\n${options.map((o) => `- ${o}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

export function completionReport(s: TaskState, evidence: Record<string, string[]>, stateId: string, ledger: EvidenceRecord[] = []): string {
  const v = s.verifications.at(-1)!;
  const r = currentReview(s, stateId);
  const subject = s.title.replace(/\.$/, "");
  return [
    `# Ready for review: ${s.title} (${s.id})`,
    `**Checkout state:** ${stateId} (all evidence below is bound to this state)`,
    `## Acceptance criteria`,
    ...s.plan!.criteria.map((c) => `- **${c.id}** r${c.revision ?? 1} [${c.evidenceType}] ${c.text} — met; evidence: ${(evidence[c.id] ?? []).join(", ")}${c.evidenceType === "diff" ? " (in-scope changes + passed review of this checkout)" : ""}`),
    (s.requirements ?? []).length ? `## Requirement traceability\n${(s.requirements ?? []).filter((r) => r.status === "active").map((r) => `- **${r.id}** ${r.text.slice(0, 160)} → ${s.plan!.criteria.filter((c) => (c.requirementIds ?? []).includes(r.id)).map((c) => `${c.id} (${ledger.filter((e) => e.criterionId === c.id).map((e) => e.kind).join(", ") || "evidence"})`).join(", ")}`).join("\n")}` : "",
    ledger.length ? `## Evidence ledger (${ledger.length} records; limits stated per record)\n${ledger.map((e) => `- ${e.criterionId} r${e.criterionRevision} · ${e.kind} · ${e.result} · ${e.provenance}${e.limitations.length ? ` · limits: ${e.limitations.join("; ")}` : ""}`).join("\n")}` : "",
    (s.plan!.assumptions ?? []).length ? `## Assumptions you approved with the plan\n${(s.plan!.assumptions ?? []).map((a) => `- ${a.id}: ${a.text} (basis: ${a.basis})`).join("\n")}` : "",
    (s.findings ?? []).length ? `## Review findings\n${(s.findings ?? []).map((f) => `- ${f.id} ${f.status}: ${f.text.slice(0, 160)}${f.resolution ? ` (${f.resolution.by} ${f.resolution.ref}: ${f.resolution.reason.slice(0, 120)})` : ""}`).join("\n")}` : "",
    `## Verification ${v.id}`,
    ...v.commands.map((c) => `- \`${c.argv.join(" ")}\` → exit ${c.exit} in ${(c.durationMs / 1000).toFixed(1)}s (log: ${c.outputFile})`),
    `- Tests executed: ${v.tests.length}; all passed: ${v.tests.every((t) => t.status === "passed" || t.status === "skipped")}`,
    `- Git refs unchanged since baseline: ${v.refsEqualBaseline}; scope/test-integrity issues: none; host-execution surface violations: none`,
    (v.integrity.sensitiveChanges ?? []).length
      ? `## Sensitive changes: review before accepting (\`--acknowledge-sensitive\` required)\n${(v.integrity.sensitiveChanges ?? []).map((x) => `- ${x}`).join("\n")}`
      : "",
    `> Accepting delivers code that will execute when you build, test or run it with your own tools and credentials. Review the diff first; verification ran it only inside the sandbox.`,
    `## Changes\n\`\`\`\n${v.diffStat}\n\`\`\``,
    r ? `## Independent review ${r.id}\n- blocking: none\n- non-blocking: ${r.nonBlocking.join("; ") || "none"}` : "",
    s.memoryRetrieved.length ? `## Memory applied\n${(s.plan!.memoryCited ?? []).map((id) => `- ${id}`).join("\n") || "- (none cited)"}` : "",
    `## Suggested commit message (you commit manually)\n\`\`\`\n${subject}\n\n${s.plan!.criteria.map((c) => `- ${c.text}`).join("\n")}\n\`\`\``,
    `Inspect with \`git -C <repo> diff\`; accept with \`agent-v accept ${s.id}\` or request changes with \`agent-v changes ${s.id} "<what to change>"\`.`,
  ].filter(Boolean).join("\n\n");
}

