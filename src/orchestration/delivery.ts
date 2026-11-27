// Delivery and finalization: hash-bound delivery to the engineer checkout (write-ahead, inspected) and idempotent finalization steps.
// Extracted from the Supervisor in Phase 4 (behaviour unchanged): the Supervisor is the composition root;
// dependency direction: supervisor → delivery/evidence → workers → runtime.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { type ProjectConfig } from "../config.ts";
import { Journal } from "../journal.ts";
import { assertAllowed, TransitionRefused } from "../lifecycle.ts";
import { newId, nowIso, redact } from "../util/misc.ts";
import { implementer, type TaskState } from "../state.ts";
import { sweepWorker } from "../worker/jail.ts";
import { applyToOrigin, buildCandidate, expectedDelivered, inspectOrigin, materializeCandidate, removeWorkspace, type WorkspaceRecord } from "../workspace/workspace.ts";
import { ownsRepo, releaseRepoLock } from "../ownership.ts";
import { episodeRecord } from "../memory/consolidation.ts";
import { consolidate, learningEnvironment } from "../learning/learn.ts";
import { learnFromTask } from "../learning/run.ts";
import { TaskRuntime, SimulatedCrash, type SupervisorDeps } from "./runtime.ts";
import type { WorkerCoordinator } from "./workers.ts";

export class DeliveryCoordinator {
  private readonly rt: TaskRuntime;
  private readonly workers: WorkerCoordinator;
  constructor(rt: TaskRuntime, workers: WorkerCoordinator) { this.rt = rt; this.workers = workers; }

  /**
   * The engineer approves delivery of the EXACT artifact (`artifact` = its sha256, at least 12 characters).
   * Delivery happens only if the candidate is unchanged since verification, has no violations, sensitive
   * changes are acknowledged, and your checkout is identical to its recorded baseline. It is write-ahead
   * (`delivery.state applying`), applied to the working tree only (never index, refs or history), and
   * recorded as applied only after independently inspecting the checkout. After an interruption the
   * checkout is inspected first and the artifact is NEVER re-applied automatically (W-8, W-9).
   */
  async accept(j: Journal<TaskState>, opts: { acknowledgeSensitive?: boolean; artifact?: string }): Promise<void> {
    const s = j.state;
    if (s.mode === "Done" && s.delivery?.state === "applied" && !this.finalizationComplete(s)) { await this.finalize(j, this.rt.project(s.projectId)); return; }
    if (s.mode === "Done") throw new TransitionRefused(`task ${s.id} is Done and finalized; its artifact was delivered once and is never applied again`);
    assertAllowed("accept", s);
    const ws = s.workspace;
    if (!ws || s.workspaceRemoved) throw new Error(`task ${s.id} has no isolated workspace (created before workspace isolation); it cannot be delivered`);
    const project = this.rt.project(s.projectId);
    // 1. A delivery already in progress: inspect your checkout before anything else.
    if (s.delivery && ["applying", "uncertain", "applied"].includes(s.delivery.state)) {
      if (s.delivery.state !== "applied") await this.reconcileDelivery(j, ws);
      if (j.state.delivery?.state === "applied") { this.crashFinalize("after-applied"); await this.finalize(j, project); return; }
      throw new Error(j.state.delivery?.state === "not-applied"
        ? `the interrupted delivery of ${s.delivery.artifactSha.slice(0, 12)} changed nothing: your checkout was inspected and is unchanged. Run \`agent-v accept ${s.id} --artifact ${s.delivery.artifactSha.slice(0, 12)}\` again to apply it.`
        : `delivery of ${s.delivery.artifactSha.slice(0, 12)} is UNCERTAIN: your checkout is neither unchanged nor in the delivered state (${j.state.delivery?.detail ?? ""}). It is left exactly as found and the artifact is never re-applied automatically. Restore the checkout to its baseline or to the delivered state, then run accept again.`);
    }
    if (!ownsRepo(project.path, s.id)) throw new TransitionRefused(`task ${s.id} does not hold the repository lock for ${project.path}; \`agent-v resume ${s.id}\` first`);
    // 2. The candidate must be exactly what was verified and reviewed.
    const impl = implementer(s);
    const sweep = impl ? await sweepWorker(this.workers.workerIdOf(impl), ws.path) : undefined;
    if (sweep && !sweep.quiescent) throw new Error(`worker processes may still be running: ${this.workers.describeSweep(sweep)}; not accepting`);
    const cand = await buildCandidate(ws);
    const v = s.verifications.at(-1);
    if (!v || v.stateId !== cand.candidateId || v.candidate?.artifactSha !== cand.artifactSha) {
      j.append("mode.changed", { mode: "Executing", reason: "delivery candidate changed after verification; re-verification required" });
      j.snapshot();
      throw new Error("the delivery candidate changed after verification; the task went back to Executing for re-verification");
    }
    if (cand.violations.length) {
      j.append("observation", { kind: "security", summary: `delivery refused: ${cand.violations.join("; ").slice(0, 800)}` });
      throw new Error(`delivery refused: the candidate contains content that cannot be delivered: ${cand.violations.join("; ")}`);
    }
    // 3. Your approval is bound to the exact artifact.
    const patchFile = v.candidate.patchFile;
    if (!existsSync(patchFile) || createHash("sha256").update(readFileSync(patchFile)).digest("hex") !== cand.artifactSha) throw new Error(`delivery artifact ${patchFile} is missing or does not match ${cand.artifactSha}; refusing`);
    if (!opts.artifact || opts.artifact.length < 12) throw new Error(`approve the exact delivery artifact: inspect ${patchFile}, then \`agent-v accept ${s.id} --artifact ${cand.artifactSha.slice(0, 12)}\``);
    if (!cand.artifactSha.startsWith(opts.artifact.toLowerCase())) throw new Error(`artifact ${opts.artifact} does not match the current delivery candidate ${cand.artifactSha.slice(0, 12)} (${patchFile})`);
    if (cand.sensitive.length && !opts.acknowledgeSensitive) {
      throw new Error(`delivery needs your explicit acknowledgement of sensitive changes (they can run code in your own tools): ${cand.sensitive.join("; ")}. Review them in ${patchFile}, then add --acknowledge-sensitive`);
    }
    // 4. Your checkout must be exactly as it was when the workspace was created; never merge or overwrite.
    const before = await inspectOrigin(ws);
    const conflicts = [
      ...(before.realpath !== ws.originPath ? [`checkout path resolves to ${before.realpath}, expected ${ws.originPath}`] : []),
      ...(before.head !== ws.baseHead ? [`HEAD moved from ${ws.baseHead.slice(0, 12)} to ${before.head.slice(0, 12)}`] : []),
      ...(before.stateId !== ws.originStateId ? [`working tree changed since the workspace was created: ${before.changes.join(", ") || "(tracked content differs)"}`] : []),
    ];
    if (conflicts.length) {
      j.append("observation", { kind: "delivery", summary: `delivery refused: your checkout changed: ${conflicts.join("; ").slice(0, 600)}` });
      throw new Error(`delivery refused: your checkout changed since the task started (${conflicts.join("; ")}). Nothing was applied; the Supervisor never merges, rebases, stashes or overwrites. Restore it or apply ${patchFile} yourself.`);
    }
    const snapshot = await materializeCandidate(ws, cand);
    const expected = await expectedDelivered(snapshot);
    await applyToOrigin(ws.originPath, patchFile, { checkOnly: true });
    // 5. Write-ahead, apply, inspect.
    j.append("decision.recorded", { id: newId("dec"), text: `Delivery artifact ${cand.artifactSha} approved for ${ws.originPath}${cand.sensitive.length ? `; sensitive changes acknowledged: ${cand.sensitive.join("; ").slice(0, 1200)}` : ""}`, by: "user", at: nowIso() });
    j.append("delivery.state", { state: "approved", artifactSha: cand.artifactSha, patchFile, expectedStateId: expected, originBefore: before.stateId });
    j.append("delivery.state", { state: "applying", artifactSha: cand.artifactSha, patchFile, expectedStateId: expected, originBefore: before.stateId });
    j.snapshot();
    if (this.rt.d.faults?.crashDelivery === "after-started") throw new SimulatedCrash("simulated crash after delivery.started");
    let applyError: string | undefined;
    try { await applyToOrigin(ws.originPath, patchFile); } catch (e) { applyError = (e as Error).message; }
    if (this.rt.d.faults?.crashDelivery === "after-apply") throw new SimulatedCrash("simulated crash after applying, before recording success");
    await this.reconcileDelivery(j, ws, applyError);
    if (j.state.delivery?.state !== "applied") throw new Error(`delivery ${j.state.delivery?.state}: ${j.state.delivery?.detail ?? applyError ?? ""}`);
    this.crashFinalize("after-applied");
    await this.finalize(j, project);
  }

  /** Classify a delivery by inspecting your checkout. Never applies anything. */
  async reconcileDelivery(j: Journal<TaskState>, ws: WorkspaceRecord, applyError?: string): Promise<void> {
    const d = j.state.delivery!;
    const now = await inspectOrigin(ws);
    const base = { artifactSha: d.artifactSha, patchFile: d.patchFile, expectedStateId: d.expectedStateId, originBefore: d.originBefore };
    if (now.stateId === d.expectedStateId) j.append("delivery.state", { ...base, state: "applied", detail: "checkout inspected: identical to the approved candidate" });
    else if (now.stateId === d.originBefore) j.append("delivery.state", { ...base, state: "not-applied", detail: `checkout inspected: unchanged${applyError ? ` (${applyError.slice(0, 200)})` : ""}` });
    else j.append("delivery.state", { ...base, state: "uncertain", detail: `checkout inspected: partial or foreign changes: ${now.changes.join(", ").slice(0, 400)}` });
    j.snapshot();
  }

  crashFinalize(at: NonNullable<NonNullable<SupervisorDeps["faults"]>["crashFinalize"]>): void {
    if (this.rt.d.faults?.crashFinalize === at) throw new SimulatedCrash(`simulated crash ${at}`);
  }

  finalizationComplete(s: TaskState): boolean {
    const done = s.finalized ?? [];
    const steps = ["workers-closed", "memory", ...(learningEnvironment(this.rt.d.cfg).auto ? ["learning"] : []), "lock-released"];
    return steps.every((x) => done.includes(x)) && s.mode === "Done" && (!s.workspace || !!s.workspaceRemoved);
  }

  /**
   * Finalization after an INSPECTED delivery (REL-04). Each step is journaled (`finalize.step`) and idempotent,
   * so a crash anywhere is finished by the next `accept` without touching the delivery again. Nothing here is
   * atomic across files; recovery re-runs only the steps not yet recorded. A memory failure never wedges the
   * task: it is reported and finalization continues.
   */
  async finalize(j: Journal<TaskState>, project: ProjectConfig): Promise<void> {
    const s = j.state;
    const did = (step: string) => (j.state.finalized ?? []).includes(step);
    if (!did("workers-closed")) {
      for (const w of j.state.workers.filter((x) => x.status === "active" || x.status === "unusable")) {
        await sweepWorker(this.workers.workerIdOf(w), this.rt.workRepo(j.state, project)).catch(() => undefined);
        j.append("worker.status", { conversationId: w.conversationId, status: "closed" });
      }
      // P5B-N3: every worker of a finalized task is retired, including ones closed earlier (idempotent).
      for (const w of j.state.workers) this.workers.retire(j, w, "task finalized");
      j.append("finalize.step", { step: "workers-closed" });
    }
    if (!did("memory")) {
      try {
        if (this.rt.d.faults?.failEpisodeMemory) throw new Error("simulated memory store failure");
        // L17: the episode describes the delivered, verified outcome (requirements, decisions, artifact, evidence),
        // never plan-revision prose. Keyed by task: re-running this step after a crash creates nothing new.
        const rec = this.rt.d.memory.create(episodeRecord(j.state, { projectId: project.id }, { seq: j.lastSeq }));
        j.append("memory.captured", { ids: [rec.id] });
        j.append("finalize.step", { step: "memory", detail: rec.id });
      } catch (e) {
        j.append("observation", { kind: "memory", summary: `episode memory not recorded (delivery is complete and unaffected): ${redact((e as Error).message).slice(0, 300)}. Record it yourself with \`agent-v remember\` if useful.` });
        j.append("finalize.step", { step: "memory", detail: "not recorded" });
      }
      this.crashFinalize("after-memory");
    }
    // Stage 3a: automatic candidate extraction, only in an opted-in disposable evaluation home. Candidates only;
    // idempotent by key, so a crash here is finished by the next accept without duplicating anything.
    if (learningEnvironment(this.rt.d.cfg).auto && !did("learning")) {
      try {
        const r = learnFromTask(this.rt.d.memory, this.rt.d.cfg, s.id);
        const lc = this.rt.d.cfg.learning;
        const c = consolidate(this.rt.d.memory, { professionId: lc?.professionId, orgOf: (p) => this.rt.d.cfg.projects.find((x) => x.id === p)?.orgId, confidentialTerms: lc?.confidentialTerms, shareableProjects: lc?.shareableProjects, shareableOrgs: lc?.shareableOrgs });
        const made = r.candidates.filter((x) => x.outcome === "created").length + c.filter((x) => x.outcome === "created").length;
        j.append("finalize.step", { step: "learning", detail: `${made} new candidate(s); ${r.withheld.length} signal(s) withheld; candidates never bind until the engineer accepts them` });
      } catch (e) {
        j.append("observation", { kind: "memory", summary: `learning extraction failed (delivery is complete and unaffected): ${redact((e as Error).message).slice(0, 300)}` });
        j.append("finalize.step", { step: "learning", detail: "failed" });
      }
    }
    if (!did("lock-released")) {
      releaseRepoLock(project.path, s.id);
      j.append("finalize.step", { step: "lock-released" });
      this.crashFinalize("after-lock-release");
    }
    if (j.state.mode !== "Done") {
      j.append("task.accepted", {});
      j.append("mode.changed", { mode: "Done", reason: "delivered (inspected) and accepted by the engineer" });
      j.snapshot();
      this.crashFinalize("after-done");
    }
    if (j.state.workspace && !j.state.workspaceRemoved) {
      // Last: recovery never needs the workspace once Done (the artifact and expected fingerprint are in the task dir).
      try { removeWorkspace(j.state.workspace); j.append("workspace.removed", {}); } catch (e) { j.append("observation", { kind: "workspace", summary: `workspace not removed (retry with \`agent-v workspace remove ${s.id}\`): ${(e as Error).message}` }); }
    }
    j.snapshot();
  }
}
