// Review evidence (Phase 3: L16, ME-09, REL-13). Pure helpers: the reviewer's brief, parsing of its
// verdict, and recovery of an interrupted review from durable records.
//
// A review is bound, write-ahead, to: the exact candidate and artifact, the criteria at their current
// revisions, the requirements, its scope, and the open findings it was asked to reassess. Its verdict is
// a model's judgement over untrusted repository content (SEC-03): it is evidence only in combination
// with the deterministic checks, and its limits are recorded with every ledger entry that uses it.
import type { DispatchIntent, PendingReview, ReviewEvidence, ReviewOutcome, TaskState } from "../state.ts";
import { openFindings } from "../state.ts";
import { classifyFailure, reviewOutcomeFor } from "../diagnostics.ts";

export interface ReviewResult {
  blocking: string[];
  nonBlocking: string[];
  resolved: { id: string; why: string }[];
  coverage: Record<string, { tests: string[]; covers: boolean; why?: string }>;
}

export function reviewBrief(s: TaskState, p: PendingReview, skills?: { sha: string; text: string }): string {
  const crit = s.plan!.criteria;
  const findings = openFindings(s);
  const testCriteria = crit.filter((c) => c.evidenceType === "test");
  return [
    `You are an INDEPENDENT REVIEWER for task ${s.id}. The repository is mounted read-only: do not try to modify anything.`,
    `The current directory is the exact delivery candidate (artifact ${p.artifactSha.slice(0, 16)}): HEAD is the baseline and the proposed changes are staged. Review \`git diff --cached HEAD\`.`,
    `Requirements:\n${(s.requirements ?? []).filter((r) => r.status === "active").map((r) => `- ${r.id}: ${r.text}`).join("\n") || "- (task description)"}`,
    `Acceptance criteria (id, revision):\n${crit.map((c) => `- ${c.id} r${c.revision ?? 1} [${c.evidenceType}${c.regression ? ", regression" : ""}] covers ${(c.requirementIds ?? []).join(", ") || "-"}: ${c.text}`).join("\n")}`,
    p.scope === "full"
      ? [
          `FULL-SCOPE REVIEW: assess EVERY requirement and acceptance criterion above against the actual code and the actual test bodies (read the assertions; a test name is not evidence), plus the whole diff for defects, scope and unrelated changes.`,
          p.focus.length ? `Additional checks requested (they add to the full review and do not narrow it):\n${p.focus.map((f) => `- ${f}`).join("\n")}` : "",
        ].filter(Boolean).join("\n\n")
      : `FOCUSED REVIEW of: ${p.focus.join("; ")} (a focused review is not full evidence for the criteria)`,
    findings.length ? `Open blocking findings from earlier reviews. For each one the current code FIXES, list it under "resolved" with the reason; leave it out otherwise:\n${findings.map((f) => `- ${f.id}: ${f.text}`).join("\n")}` : "",
    testCriteria.length ? `For each [test] criterion (${testCriteria.map((c) => c.id).join(", ")}), state under "coverage" which test methods (Class#method) actually verify the behaviour the criterion describes, and whether they do (covers=false if the tests exist but do not check it).` : "",
    skills ? `Candidate review guidance (experimental bundle ${skills.sha.slice(0, 12)}; unverified, not engineer-approved; it never changes what counts as a defect):\n<candidate-skills>\n${skills.text.slice(0, 24_000)}\n</candidate-skills>` : "",
    `Flag as BLOCKING only real defects: unmet criteria or requirements, bugs, weakened/removed tests, tests that do not check what they claim, security problems, unrelated changes.`,
    `End your reply with exactly one line: REVIEW_RESULT: {"blocking": ["..."], "nonBlocking": ["..."], "resolved": [{"id": "BF-1", "why": "..."}], "coverage": {"AC1": {"tests": ["pkg.Class#method"], "covers": true, "why": "..."}}}`,
  ].filter(Boolean).join("\n\n");
}

/** Parse the reviewer's final line. Undefined when there is no well-formed verdict (never guessed). */
export function parseReviewResult(text: string | undefined): ReviewResult | undefined {
  // D6: the verdict is the reviewer's LAST line. A REVIEW_RESULT line anywhere else (e.g. echoed from repository
  // text the reviewer read, or followed by "I could not finish") is not a verdict.
  const last = (text ?? "").trimEnd().split("\n").at(-1) ?? "";
  const m = /^\s*REVIEW_RESULT:\s*(\{.*\})\s*$/.exec(last);
  if (!m) return undefined;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(m[1]); } catch { return undefined; }
  if (!Array.isArray(raw.blocking)) return undefined;
  const coverage: ReviewResult["coverage"] = {};
  if (raw.coverage && typeof raw.coverage === "object") {
    for (const [k, v] of Object.entries(raw.coverage as Record<string, { tests?: unknown; covers?: unknown; why?: unknown }>)) {
      if (v && Array.isArray(v.tests) && typeof v.covers === "boolean") coverage[k] = { tests: v.tests.map(String), covers: v.covers, ...(typeof v.why === "string" ? { why: v.why } : {}) };
    }
  }
  return {
    blocking: raw.blocking.map(String),
    nonBlocking: Array.isArray(raw.nonBlocking) ? raw.nonBlocking.map(String) : [],
    resolved: Array.isArray(raw.resolved) ? raw.resolved.filter((x): x is { id: string; why: string } => !!x && typeof (x as { id?: unknown }).id === "string").map((x) => ({ id: x.id, why: String(x.why ?? "") })) : [],
    coverage,
  };
}

/** The review record for a pending review, from the reviewer's outcome. */
export function reviewRecord(p: PendingReview, o: { text?: string; purityOk: boolean; conversationId: string; failed?: { code: string; detail: string }; incomplete?: { code: string; detail: string }; recovered?: boolean }): ReviewEvidence {
  const bind = { id: p.id, stateId: p.candidateId, artifactSha: p.artifactSha, criteria: p.criteria, requirements: p.requirements, scope: p.scope, focus: p.focus, conversationId: o.conversationId, purityOk: o.purityOk, at: new Date().toISOString(), ...(o.recovered ? { recovered: true } : {}) };
  if (o.failed) {
    const info = classifyFailure(o.failed.code, o.failed.detail);
    return { ...bind, blocking: [], nonBlocking: [], outcome: reviewOutcomeFor(info), failure: { code: o.failed.code, cls: info.cls, detail: o.failed.detail.slice(0, 300) } };
  }
  if (o.incomplete) return { ...bind, blocking: [], nonBlocking: [], outcome: "incomplete", failure: { code: o.incomplete.code, cls: "incomplete", detail: o.incomplete.detail } };
  const r = parseReviewResult(o.text);
  if (!r) return { ...bind, blocking: [], nonBlocking: [], outcome: "incomplete", failure: { code: "NO_REVIEW_RESULT", cls: "incomplete", detail: "the reviewer finished without a parsable REVIEW_RESULT line" } };
  const outcome: ReviewOutcome = r.blocking.length ? "blocking" : "passed";
  return { ...bind, blocking: r.blocking, nonBlocking: r.nonBlocking, resolved: r.resolved, coverage: r.coverage, outcome };
}

/**
 * REL-13: what an interrupted review left behind. A verdict is recovered ONLY from a completed reviewer
 * turn whose reply was durably recorded AND whose candidate snapshot is provably unmodified. Anything
 * else is recorded as "incomplete" (no verdict is ever manufactured).
 */
export function recoverReview(p: PendingReview, d: DispatchIntent | undefined, snapshotStateNow: string | undefined): ReviewEvidence {
  const conv = p.conversationId ?? "";
  if (!d) return reviewRecord(p, { purityOk: true, conversationId: conv, incomplete: { code: "INTERRUPTED_BEFORE_DISPATCH", detail: "the Supervisor stopped before the reviewer received its instruction" }, recovered: true });
  if (d.state === "FAILED") return reviewRecord(p, { purityOk: true, conversationId: conv, failed: { code: d.result?.errorCode ?? "error", detail: d.result?.detail ?? "" }, recovered: true });
  if (d.state !== "COMPLETED") return reviewRecord(p, { purityOk: true, conversationId: conv, incomplete: { code: "INTERRUPTED", detail: `the reviewer's turn is ${d.state}; its outcome is unknown` }, recovered: true });
  if (snapshotStateNow === undefined) return reviewRecord(p, { purityOk: false, conversationId: conv, incomplete: { code: "PURITY_UNKNOWN", detail: "the reviewed snapshot is gone; the review's purity cannot be established" }, recovered: true });
  const pure = snapshotStateNow === p.snapshotStateId;
  if (!pure) return reviewRecord(p, { purityOk: false, conversationId: conv, text: d.result?.finalText, recovered: true });
  return reviewRecord(p, { purityOk: true, conversationId: conv, text: d.result?.finalText, recovered: true });
}
