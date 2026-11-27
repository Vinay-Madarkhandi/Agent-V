// Evidence coordination: verification of the exact candidate, reviews (write-ahead, recovery), investigations, the completion decision.
// Extracted from the Supervisor in Phase 4 (behaviour unchanged): the Supervisor is the composition root;
// dependency direction: supervisor → delivery/evidence → workers → runtime.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ProjectConfig, DEFAULT_BUDGETS, paths } from "../config.ts";
import { Journal } from "../journal.ts";
import { atomicWrite } from "../util/fs.ts";
import { exec, newId, nowIso, redact } from "../util/misc.ts";
import { openFindings, ACTIVE_DISPATCH, type TaskState, type PendingReview, type VerificationEvidence } from "../state.ts";
import { recoverReview, reviewBrief, reviewRecord } from "../evidence/review.ts";
import type { EvidenceRecord } from "../evidence/gate.ts";
import { type Action } from "../actions.ts";
import { freePort } from "../sandbox/egress-proxy.ts";
import { prepareWorker, sweepWorker, workerDirs, type SweepResult } from "../worker/jail.ts";
import { completionGate, fingerprint, gateSignature, verify as runVerification, type VerifyRunner } from "../verify.ts";
import { breakerTrip, readOnlyBudget } from "../diagnostics.ts";
import { buildCandidate, materializeCandidate, saveArtifact } from "../workspace/workspace.ts";
import { TaskRuntime, SimulatedCrash, MAX_IDENTICAL_GATE_REJECTIONS } from "./runtime.ts";
import type { WorkerCoordinator } from "./workers.ts";
import { completionReport } from "./reports.ts";
import { validReviewFor } from "../evidence/gate.ts";

export class EvidenceCoordinator {
  private readonly rt: TaskRuntime;
  private readonly workers: WorkerCoordinator;
  constructor(rt: TaskRuntime, workers: WorkerCoordinator) { this.rt = rt; this.workers = workers; }

  /**
   * REL-13: reviews interrupted by a crash. A verdict is recovered only from a completed reviewer turn whose
   * reply is durable and whose snapshot is provably unmodified; otherwise "incomplete" is recorded. A review
   * still in flight (e.g. the Agent Server is unreachable) stays pending.
   */
  async recoverReviews(j: Journal<TaskState>, project: ProjectConfig): Promise<void> {
    for (const p of Object.values(j.state.pendingReviews ?? {})) {
      const d = p.conversationId ? [...j.state.dispatchOrder].reverse().map((id) => j.state.dispatches[id]).find((x) => x.conversationId === p.conversationId && x.kind === "message") : undefined;
      if (d && ACTIVE_DISPATCH.includes(d.state)) continue;
      let snapNow: string | undefined;
      try { if (existsSync(p.snapshotPath)) snapNow = (await fingerprint(p.snapshotPath)).stateId; } catch { snapNow = undefined; }
      const w = j.state.workers.find((x) => x.conversationId === p.conversationId);
      if (w && (w.status === "active" || w.status === "unusable")) {
        await sweepWorker(this.workers.workerIdOf(w), this.rt.workRepo(j.state, project));
        j.append("worker.status", { conversationId: w.conversationId, status: "closed" });
        this.workers.retire(j, w, "interrupted review recovered");
      }
      const rec = recoverReview(p, d, snapNow);
      j.append("review.recorded", rec);
      j.append("observation", { kind: "review", summary: `review ${p.id} interrupted by a restart; recovered as ${rec.outcome}${rec.failure ? ` (${rec.failure.code}: ${rec.failure.detail.slice(0, 120)})` : ""}` });
    }
  }

  verifyRunner(project: ProjectConfig, taskId: string, snapshotRepo: () => string): { runner: VerifyRunner; port: Promise<number> } {
    const port = freePort();
    const runner: VerifyRunner = {
      run: async (argv, cwd, timeoutMs, extraEnv) => {
        const p = await port;
        await this.workers.ensureProxy(p, project.egress);
        const w = prepareWorker(this.rt.d.sandbox, { workerId: `v-${taskId}`, engine: "fake", repo: snapshotRepo(), readOnly: false, inner: [], proxyPort: p, mavenReadOnlyTail: project.mavenReadOnlyTail, jvmAttach: project.jvmAttach, extraReadDenied: [dirname(this.rt.d.cfg.agentServer.apiKeyFile), project.path], workspaceRoot: join(paths.task(taskId), "..", "..", "workspaces", taskId) });
        const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}), ...w.spec.env, ...(extraEnv ?? {}) };
        const r = await exec([...this.rt.d.sandbox.wrap(w.spec.sandboxArtifact, []), ...argv], { cwd, env, timeoutMs, maxBytes: 8 * 1024 * 1024, cancel: () => this.rt.cancelRequested(taskId) });
        return { code: r.code, timedOut: r.timedOut, durationMs: r.durationMs, output: `${r.stdout}\n${r.stderr}` };
      },
    };
    return { runner, port };
  }

  async quiesceAndVerify(j: Journal<TaskState>, project: ProjectConfig): Promise<{ sweep?: SweepResult }> {
    const sweep = await this.workers.quiesce(j, project);
    j.append("budget.used", { field: "verificationRuns", delta: 1 });
    const snapshotRoot = join(workerDirs(`v-${j.state.id}`).root, "snapshots");
    let current = "";
    const { runner } = this.verifyRunner(project, j.state.id, () => current);
    // W-7: verify exactly what would be delivered: the baseline plus the artifact, materialized and hash-checked.
    const ws = await this.rt.workspace(j);
    const cand = await buildCandidate(ws);
    const art = saveArtifact(join(paths.task(j.state.id), "evidence", "delivery"), cand);
    const bound = { candidateId: cand.candidateId, artifactSha: cand.artifactSha, baseHead: cand.baseHead, ...art };
    const ev: VerificationEvidence = cand.violations.length
      ? { // Never build or materialize content that cannot be delivered (fail closed).
        id: newId("ev"), stateId: cand.candidateId, at: nowIso(), commands: [], tests: [], passed: false, changedFiles: cand.files.map((f) => f.path),
        diffStat: cand.files.map((f) => `${f.status} ${f.path}`).join("\n"), refsEqualBaseline: true, candidate: bound,
        integrity: { scopeViolations: [], forbiddenChanges: [], testWeakening: [], securityViolations: cand.violations, sensitiveChanges: cand.sensitive },
      }
      : await runVerification({
        repo: await materializeCandidate(ws, cand), refsRepo: ws.path, project, task: j.state, evidenceDir: join(paths.task(j.state.id), "evidence"), snapshotRoot,
        runner: { run: (argv, cwd, t, e) => { current = cwd; return runner.run(argv, cwd, t, e); } },
        bind: { candidate: bound, surfaces: { violations: cand.violations, sensitive: cand.sensitive } },
      });
    j.append("verification.recorded", ev);
    this.pruneSnapshots(snapshotRoot, 2);
    j.append("ownership.checkpoint", { stateId: ev.stateId.replace(/^unstable:/, "") });
    if (ev.passed) j.append("budget.used", { field: "consecutiveCorrections", delta: 0, reset: true });
    const failing = ev.tests.filter((t) => t.status === "failed" || t.status === "error").map((t) => `${t.className}.${t.name}`);
    j.append("observation", { kind: "verification", summary: `verification ${ev.id} ${ev.passed ? "PASSED" : "FAILED"} at ${ev.stateId.slice(0, 12)}: ${ev.commands.map((c) => `${c.id} exit=${c.exit}`).join(", ") || "no commands run (unstable checkout)"}; ${ev.tests.length} tests, failing: ${failing.join(", ") || "none"}; integrity: ${[...ev.integrity.scopeViolations, ...ev.integrity.forbiddenChanges, ...ev.integrity.testWeakening].join("; ") || "ok"}` });
    return { sweep };
  }

  /** Retention: snapshot copies (with build output) are large; keep only the newest `keep`. Evidence logs stay. */
  pruneSnapshots(root: string, keep: number): void {
    if (!existsSync(root)) return;
    const dirs = readdirSync(root).map((n) => ({ n, t: statSync(join(root, n)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const d of dirs.slice(keep)) rmSync(join(root, d.n), { recursive: true, force: true });
  }

  async review(j: Journal<TaskState>, project: ProjectConfig, engine: string, scope: "full" | "focused", focus: string[]): Promise<void> {
    await this.workers.quiesce(j, project);
    const s = j.state;
    // W-7: the reviewer sees exactly the delivery candidate (baseline HEAD + the artifact, staged), nothing else.
    const ws = await this.rt.workspace(j);
    const cand = await buildCandidate(ws);
    if (cand.violations.length) {
      j.append("observation", { kind: "review", summary: `review not started: the candidate contains content that cannot be delivered (${cand.violations.join("; ").slice(0, 300)})` });
      return;
    }
    const snapshot = await materializeCandidate(ws, cand);
    // Phase 3 binding, write-ahead (REL-13): candidate, artifact, criteria revisions, requirements, scope.
    const p: PendingReview = {
      id: newId("rv"), candidateId: cand.candidateId, artifactSha: cand.artifactSha,
      criteria: s.plan!.criteria.map((c) => ({ id: c.id, revision: c.revision ?? 1 })), requirements: (s.requirements ?? []).filter((r) => r.status === "active").map((r) => r.id),
      scope, focus: focus.filter((f) => f.trim()), snapshotPath: snapshot, snapshotStateId: (await fingerprint(snapshot)).stateId, at: nowIso(),
    };
    j.append("review.started", p);
    const r = await this.workers.readOnlyWorkerTurn(j, project, engine, "reviewer", reviewBrief(j.state, p, this.rt.d.skills), snapshot, (w) => j.append("review.worker", { id: p.id, conversationId: w.conversationId }));
    if (this.rt.d.faults?.crashDuringReview) throw new SimulatedCrash(`simulated crash before recording review ${p.id}`);
    const conv = r.conversationId ?? "";
    const rec = r.status === "completed" ? reviewRecord(p, { text: r.text, purityOk: r.purityOk, conversationId: conv })
      : r.status === "failed" ? reviewRecord(p, { purityOk: r.purityOk, conversationId: conv, failed: { code: r.failure!.code, detail: r.failure!.detail } })
      : reviewRecord(p, { purityOk: r.purityOk, conversationId: conv, incomplete: { code: r.failure!.code, detail: r.failure!.detail.slice(0, 300) } });
    j.append("review.recorded", rec);
    const outcome = rec.outcome!;
    const resolved = (j.state.findings ?? []).filter((f) => f.resolution?.ref === rec.id).map((f) => f.id);
    j.append("observation", {
      kind: "review",
      summary: outcome === "passed" || outcome === "blocking"
        ? `review ${rec.id} (${p.scope}): ${outcome}; ${rec.blocking.length} blocking (${rec.blocking.join("; ").slice(0, 300)}), ${rec.nonBlocking.length} non-blocking, purity ${rec.purityOk ? "ok" : "VIOLATED"}${resolved.length ? `; findings confirmed fixed: ${resolved.join(", ")}` : ""}; open findings: ${openFindings(j.state).map((f) => f.id).join(", ") || "none"}`
        : `review ${rec.id} produced no verdict: ${outcome} (${rec.failure!.code}: ${rec.failure!.detail.slice(0, 160)}); not evidence and not a code finding; earlier valid reviews remain valid`,
    });
  }

  async investigate(j: Journal<TaskState>, project: ProjectConfig, question: string): Promise<void> {
    const r = await this.workers.readOnlyWorkerTurn(j, project, this.rt.d.defaultEngine, "investigator", `Read-only investigation for task ${j.state.id} (do not modify anything): ${question}\nAnswer concisely with file paths and evidence.`);
    const answer = r.status === "completed" ? (r.text ?? "(empty answer)") : `investigation did not run: ${r.failure!.info.cls} (${r.failure!.code}: ${r.failure!.detail.slice(0, 160)})`;
    if (r.status === "completed") j.append("investigation.recorded", { id: newId("inv"), question: question.slice(0, 500), answer: redact(answer).slice(0, 4000), candidateId: await this.rt.stateId(j) });
    j.append("observation", { kind: "investigation", summary: `Q: ${question.slice(0, 150)} → ${answer.slice(0, 1200)}` });
  }

  async complete(j: Journal<TaskState>, project: ProjectConfig, a: Action): Promise<void> {
    // Final quiesce: kill every worker-owned process before the evidence is judged.
    await this.workers.quiesce(j, project);
    // State identity = the delivery candidate (W-7): evidence for anything else is stale.
    let fp = { stateId: await this.rt.stateId(j) };
    const latest = j.state.verifications.at(-1);
    if (!latest || latest.stateId !== fp.stateId) {
      await this.quiesceAndVerify(j, project);
      fp = { stateId: await this.rt.stateId(j) };
    }
    const requireReview = this.rt.d.requireReview ?? true;
    // Phase 4: the gate (pure, cheap) is evaluated first. A review is launched deterministically only when review
    // evidence is ALL that is missing; when other problems need worker changes anyway, no review is wasted, and
    // the Reasoner is never asked for a decision that needs no judgement ("request a review").
    const judge = async () => {
      const finalSweep = await this.workers.quiesce(j, project); // nothing worker-owned may be alive when judging
      return completionGate({
        task: j.state, currentStateId: fp.stateId, quiescent: finalSweep ? finalSweep.quiescent : true, quiescenceDetail: finalSweep ? this.workers.describeSweep(finalSweep) : "no worker",
        claims: mechanicalClaims(j.state, a.criteria ?? [], fp.stateId), requireReview,
      });
    };
    let gate = await judge();
    const reviewOnly = !gate.ok && gate.details.every((d) => d.requiresReview && !d.requiresWorkerExecution && !d.requiresVerification && !d.escalate);
    if (reviewOnly && requireReview) {
      const ro = readOnlyBudget(j.state, DEFAULT_BUDGETS.maxReadOnlyWorkerRuns!);
      if (ro.exhausted) j.append("observation", { kind: "budget", summary: `a review of ${fp.stateId.slice(0, 12)} is required but the read-only worker budget is exhausted (${ro.used}/${ro.max}); not launching one` });
      else if (!breakerTrip(j.state)) {
        j.append("observation", { kind: "decision", summary: `only review evidence is missing (${gate.details.map((d) => `${d.criterionId ?? "-"}:${d.code}`).join(", ")}); launching the review deterministically` });
        await this.review(j, project, this.rt.d.defaultEngine, "full", []);
        fp = { stateId: await this.rt.stateId(j) };
        gate = await judge();
      }
    }
    if (!gate.ok) {
      j.append("gate.rejected", { stateId: fp.stateId, at: nowIso(), signature: gateSignature(gate.details), problems: gate.details.map(({ escalate: _e, ...p }) => p) });
      j.append("observation", { kind: "gate", summary: `COMPLETE rejected by the evidence gate: ${gate.problems.join(" | ")}` });
      const rej = j.state.lastGateRejection!;
      const ro = readOnlyBudget(j.state, DEFAULT_BUDGETS.maxReadOnlyWorkerRuns!);
      if (gate.escalate) this.rt.escalate(j, `completion gate: ${gate.problems.join(" | ")}`, ["inspect the evidence", "request changes", "cancel"]);
      else if (rej.repeat >= MAX_IDENTICAL_GATE_REJECTIONS) this.rt.escalate(j, `the completion gate rejected COMPLETE ${rej.repeat} times in a row for the same reasons at the same checkout`, ["inspect the evidence and decide, then `agent-v resume <task>`", "request changes", "cancel"]);
      else if (ro.exhausted && gate.details.some((d) => d.requiresReview)) this.rt.escalate(j, `a review of the current checkout is required but the read-only worker budget is exhausted (${ro.used}/${ro.max})`, ["raise it with `agent-v budget <task> maxReadOnlyWorkerRuns <n> \"reason\"`, then `agent-v resume <task>`", "cancel"]);
      return;
    }
    const ledgerFile = join(paths.task(j.state.id), "evidence", `ledger-${fp.stateId.slice(0, 16)}.json`);
    atomicWrite(ledgerFile, JSON.stringify(gate.ledger, null, 1));
    const approvedAt = j.state.plan?.approvedAt ? Date.parse(j.state.plan.approvedAt) : 0;
    const sourceAt = (rec: EvidenceRecord) => { const id = rec.provenance.split(/[ ;]/)[1]; return Date.parse(j.state.verifications.find((x) => x.id === id)?.at ?? j.state.reviews.find((x) => x.id === id)?.at ?? "") || Infinity; };
    j.append("evidence.accepted", { candidateId: fp.stateId, ledgerFile, records: gate.ledger.length, reused: gate.ledger.filter((rec) => sourceAt(rec) < approvedAt).length });
    j.append("report.set", { report: completionReport(j.state, gate.evidence, fp.stateId, gate.ledger) });
    j.append("mode.changed", { mode: "ReadyForReview", reason: "every requirement is represented and every criterion is supported by fresh, relevant, verified evidence" });
  }

  // ================================================================ reports
}

/**
 * Mechanical evidence matching (Phase 4): for a [test] criterion the Reasoner claimed met WITHOUT naming tests,
 * use the tests the valid review of this candidate confirmed for that criterion revision. Named references are
 * never replaced (an invented reference still fails the gate); nothing is claimed that the Reasoner did not claim.
 */
export function mechanicalClaims(s: TaskState, claims: NonNullable<Action["criteria"]>, stateId: string): NonNullable<Action["criteria"]> {
  const v = s.verifications.at(-1);
  return claims.map((c) => {
    const crit = s.plan?.criteria.find((x) => x.id === c.id);
    if (c.status !== "met" || c.evidenceRefs.length || crit?.evidenceType !== "test" || !v || v.stateId !== stateId) return c;
    const review = validReviewFor(s, stateId, v.candidate?.artifactSha, crit);
    const cov = review?.coverage?.[c.id];
    return cov?.covers && cov.tests.length ? { ...c, evidenceRefs: cov.tests } : c;
  });
}
