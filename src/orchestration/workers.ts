// Worker session coordination: worker creation, dispatch with nonce reconciliation, bounded driving, recovery, fencing, read-only turns.
// Extracted from the Supervisor in Phase 4 (behaviour unchanged): the Supervisor is the composition root;
// dependency direction: supervisor → delivery/evidence → workers → runtime.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ProjectConfig, paths } from "../config.ts";
import { Journal } from "../journal.ts";
import { newId, nowIso, redact, sleep } from "../util/misc.ts";
import { activeDispatches, implementer, type TaskState, type DispatchIntent, type WorkerRef, type WorkerRole } from "../state.ts";
import { loadFacts } from "../grounding/facts-store.ts";
import { EgressProxy, freePort } from "../sandbox/egress-proxy.ts";
import { pinWorkerSession, prepareWorker, retireWorker, sweepWorker, workerDirs, type SweepResult } from "../worker/jail.ts";
import { WORKER_MODEL_NOT_CONFIGURED } from "../core/provenance.ts";
import { tagsFor } from "../worker/agent-server.ts";
import { classify, type Classification } from "../worker/reconcile.ts";
import { fingerprint } from "../verify.ts";
import { classifyFailure } from "../diagnostics.ts";
import { verifyAdapter } from "../worker/adapter.ts";
import { interventionReasons } from "../ownership.ts";
import { report } from "./reports.ts";
import { describeNetwork, networkEvidence, type NetworkEvidence } from "../worker/network-evidence.ts";
import { TaskRuntime, SimulatedCrash, CancelRequested, submissionOutcome, type ReadOnlyTurn } from "./runtime.ts";

export class WorkerCoordinator {
  private readonly rt: TaskRuntime;
  readonly proxies = new Map<number, EgressProxy>();
  readonly adapterVerified = new Set<string>();
  constructor(rt: TaskRuntime) { this.rt = rt; }

  /**
   * REL-08 fence: a retired session must not be able to execute anything later, including a message that
   * arrives late. The Agent Server only prompts on /run (never called for a retired session); additionally
   * the session's processes are stopped. Idempotent; bounded.
   */
  async fenceSession(j: Journal<TaskState>, conversationId: string): Promise<{ running: boolean }> {
    const w = j.state.workers.find((x) => x.conversationId === conversationId);
    await this.rt.ext(j.state.id, "interrupt", this.rt.d.adapter.interrupt(conversationId), 15_000, true).catch(() => undefined);
    if (w) {
      const sweep = await sweepWorker(this.workerIdOf(w), this.rt.workRepo(j.state, this.rt.project(j.state.projectId)));
      j.append("observation", { kind: "dispatch", summary: `session ${conversationId} fenced: killed ${sweep.killed.length} process(es); survivors ${sweep.survivors.length}` });
      this.retire(j, w, "session fenced");
    }
    const snap = await this.rt.ext(j.state.id, "snapshot", this.rt.d.adapter.snapshot(conversationId), 15_000, true).catch(() => undefined);
    return { running: snap?.executionStatus === "running" };
  }

  /**
   * P5B-N8: before an instruction is sent to an EXISTING session, make sure its relay knows which ACP session it
   * must continue (hydrated from the Agent Server's persisted id for relays that predate pinning). A pinned id that
   * differs from the server's is a session replacement: the instruction is not sent.
   */
  async pinSession(j: Journal<TaskState>, w: WorkerRef): Promise<boolean> {
    const snap = await this.rt.ext(j.state.id, "snapshot", this.rt.d.adapter.snapshot(w.conversationId), 15_000, true).catch(() => undefined);
    if (!snap?.acpSessionId) return true; // a brand-new conversation: the relay pins the session it creates
    const r = pinWorkerSession(this.workerIdOf(w), snap.acpSessionId);
    if (r === "pinned") j.append("observation", { kind: "worker", summary: `worker ${w.conversationId}: ACP session ${snap.acpSessionId} pinned (from the Agent Server's persisted session); a replacement session will be refused` });
    if (r !== "conflict") return true;
    this.rt.escalate(j, `WORKER_SESSION_REPLACEMENT_REFUSED: the Agent Server reports ACP session ${snap.acpSessionId} for ${w.conversationId}, which is not this worker's pinned session; the instruction was not sent`, ["retire this session and start a new implementer (a new worker launch)", "cancel"]);
    return false;
  }

  /** Stage 2b: journal the worker's model as its relay recorded it from the adapter, once per conversation and value (provenance only). */
  private readonly workerModelSeen = new Map<string, string>();
  observeWorkerModel(j: Journal<TaskState>, conversationId: string): void {
    const w = j.state.workers.find((x) => x.conversationId === conversationId);
    if (!w) return;
    let rec: { currentModelId?: unknown; source?: unknown };
    try { rec = JSON.parse(readFileSync(join(workerDirs(this.workerIdOf(w)).runDir, "model.json"), "utf8")); } catch { return; } // not reported: run.started says unknown
    if (typeof rec.currentModelId !== "string" || !rec.currentModelId || this.workerModelSeen.get(conversationId) === rec.currentModelId) return;
    this.workerModelSeen.set(conversationId, rec.currentModelId);
    j.append("model.observed", { role: "worker", requested: WORKER_MODEL_NOT_CONFIGURED, resolved: redact(rec.currentModelId).slice(0, 200), source: rec.source === "acp config update" ? "acp config update" : "acp session response", conversationId });
  }

  workerIdOf(w: WorkerRef): string {
    return w.workerDir.split("/").pop()!;
  }

  /**
   * P5B-N3: a closed worker never executes again. Its launcher refuses to (re)start it and its live ACP relay is
   * terminated after its identity is verified (see retireWorker). The conversation transcript is kept.
   */
  retire(j: Journal<TaskState>, w: WorkerRef, reason: string): void {
    try {
      const r = retireWorker(this.workerIdOf(w), { taskId: j.state.id, reason });
      j.append("observation", { kind: "worker", summary: `worker ${w.conversationId} retired (${reason}): relay ${r.relay}${r.pid ? ` (pid ${r.pid})` : ""}; its launcher refuses to start it again; the conversation transcript is kept` });
    } catch (e) {
      j.append("observation", { kind: "worker", summary: `worker ${w.conversationId}: retirement failed (${String((e as Error).message).slice(0, 200)})` });
    }
  }

  async ensureProxy(port: number, allow: string[]): Promise<void> {
    if (this.proxies.has(port)) return;
    const proxy = new EgressProxy([...new Set(allow)], join(paths.run(), "egress", `${port}.jsonl`));
    await proxy.listen(port); // fails if the port is taken: no worker network (fail closed)
    this.proxies.set(port, proxy);
  }

  async stopProxies(): Promise<void> {
    for (const p of this.proxies.values()) await p.close();
    this.proxies.clear();
  }

  async createWorker(j: Journal<TaskState>, project: ProjectConfig, engineName: string, role: WorkerRole, readOnly: boolean, repoPath?: string): Promise<WorkerRef | undefined> {
    const engine = this.rt.d.engines[engineName];
    if (!engine) { j.append("observation", { kind: "worker", summary: `engine ${engineName} not available` }); return undefined; }
    if (engine.adapter && !this.adapterVerified.has(engine.adapter.dir)) {
      // Fail closed before any worker exists: a missing or modified adapter is a provisioning fault.
      const v = verifyAdapter(engine.adapter.dir, engine.adapter.spec);
      if (!v.ok) {
        j.append("observation", { kind: "infra", summary: `${engineName} adapter failed verification: ${v.code}: ${v.detail}` });
        this.rt.escalate(j, `worker adapter unavailable (${v.code}): ${v.detail}`, ["`agent-v adapter install` (or `agent-v adapter verify`), then `agent-v resume <task>`", "cancel the task"], { cause: `the ${engineName} ACP adapter failed verification before any worker was created: ${v.code}`, cls: "provisioning" });
        return undefined;
      }
      this.adapterVerified.add(engine.adapter.dir);
    }
    const ws = await this.rt.workspace(j);
    const repo = repoPath ?? ws.path;
    const conversationId = crypto.randomUUID();
    const workerId = `w-${conversationId.slice(0, 8)}`;
    const port = await freePort();
    await this.ensureProxy(port, [...engine.egress, ...project.egress]);
    const w = prepareWorker(this.rt.d.sandbox, {
      workerId, engine: engine.name, repo, readOnly, inner: engine.inner, proxyPort: port, tokenFile: engine.tokenFile,
      mavenReadOnlyTail: project.mavenReadOnlyTail, jvmAttach: project.jvmAttach, extraReadable: engine.extraReadable, extraEnv: engine.envFor?.(role, j.state.id),
      // W-1: your checkout is unreadable (and, as always, unwritable) to every worker; W-3: other tasks' workspaces too.
      extraReadDenied: [dirname(this.rt.d.cfg.agentServer.apiKeyFile), project.path], adapter: engine.adapter, workspaceRoot: ws.root,
    });
    const intent: DispatchIntent = { id: newId("d"), nonce: "create", conversationId, role, kind: "create", text: "", state: "PLANNED", createdAt: nowIso(), updatedAt: nowIso() };
    j.append("dispatch.planned", intent);
    j.append("dispatch.state", { id: intent.id, state: "SUBMITTING", at: nowIso() });
    await this.rt.ext(j.state.id, "create", this.rt.d.adapter.create({ conversationId, acpServer: engine.acpServer, acpCommand: w.acpCommand, cwd: repo, tags: tagsFor(j.state.id, role), title: `[SUPERVISED ${j.state.id}] ${role}: ${j.state.title}`.slice(0, 120) }));
    j.append("dispatch.state", { id: intent.id, state: "COMPLETED", at: nowIso() });
    const ref: WorkerRef = { conversationId, role, engine: engine.name, workerDir: w.workerDir, proxyPort: port, readOnly, createdAt: nowIso(), status: "active" };
    j.append("worker.created", ref);
    return ref;
  }

  async dispatchAndDrive(j: Journal<TaskState>, project: ProjectConfig, w: WorkerRef, text: string): Promise<Classification | undefined> {
    const engine = this.rt.d.engines[w.engine];
    await this.ensureProxy(w.proxyPort, [...(engine?.egress ?? []), ...project.egress]);
    if (!(await this.pinSession(j, w))) return undefined;
    const id = newId("d");
    const view = await this.rt.workspaceView(j);
    const intent: DispatchIntent = { id, nonce: id, conversationId: w.conversationId, role: w.role, kind: "message", text: `[sv:${id}]\n${text}`, state: "PLANNED", baselineStateId: view.stateId, baselineFiles: view.files, createdAt: nowIso(), updatedAt: nowIso() };
    j.append("dispatch.planned", intent);
    return this.submitAndDrive(j, project, intent);
  }

  async submitAndDrive(j: Journal<TaskState>, project: ProjectConfig, intent: DispatchIntent): Promise<Classification | undefined> {
    j.append("dispatch.state", { id: intent.id, state: "SUBMITTING", at: nowIso() }); // write-ahead, fsync'd: opens an attempt
    // REL-08: record what is KNOWN about the submission. Only a definite refusal proves non-delivery.
    try {
      await this.rt.ext(j.state.id, "queue", this.rt.d.adapter.queue(intent.conversationId, intent.text));
      j.append("dispatch.submission", { id: intent.id, outcome: "accepted", at: nowIso() });
    } catch (e) {
      const outcome = submissionOutcome(e);
      j.append("dispatch.submission", { id: intent.id, outcome, detail: redact(String((e as Error).message)).slice(0, 300), at: nowIso() });
      if (e instanceof CancelRequested) throw e;
    }
    if (this.rt.d.faults?.crashAfterQueue?.(intent)) throw new SimulatedCrash(`simulated crash after submitting ${intent.id}`);
    return this.drive(j, project, intent.id);
  }

  /** Drive one dispatch to a terminal classification without ever blindly resending. */
  async drive(j: Journal<TaskState>, project: ProjectConfig, dispatchId: string): Promise<Classification | undefined> {
    const poll = this.rt.d.pollMs ?? 2000;
    const started = Date.now();
    let interruptedAt: number | undefined;
    let runs = 0;
    let unreachableSince: number | undefined;
    let absentSince: number | undefined;
    const tid = j.state.id;
    for (;;) {
      const d = j.state.dispatches[dispatchId];
      // REL-02: a cancel request is honoured at every iteration, whatever the server or worker is doing.
      if (this.rt.cancelRequested(tid)) {
        await this.rt.ext(tid, "interrupt", this.rt.d.adapter.interrupt(d.conversationId), 15_000, true).catch(() => undefined);
        throw new CancelRequested(`dispatch ${d.id}`);
      }
      // REL-02: after our own interrupt, the worker gets a bounded grace period to stop. A session that does
      // not stop cannot be safely continued: the instruction is UNCERTAIN and the session unusable.
      if (interruptedAt !== undefined && Date.now() - interruptedAt > (this.rt.d.interruptGraceMs ?? 60_000)) {
        waitForEngineer(j, d.id, {
          note: "the worker did not stop within the grace period after the Supervisor's interrupt; execution may be partial", unusableSession: d.conversationId,
          detail: "interrupt not honoured", resumeMode: "Executing",
          reason: `instruction ${d.id} is UNCERTAIN: the worker did not stop after the interrupt. Its session is unusable; never resent automatically. Decide with \`agent-v resolve ${tid} ${d.id} --rerun|--abandon\``,
        });
        return { state: "UNCERTAIN", reason: "interrupt not honoured", next: "human" };
      }
      const snap = await this.rt.ext(tid, "snapshot", this.rt.d.adapter.snapshot(d.conversationId, d, j.state.dispatchOrder)).catch((e) => { if (e instanceof CancelRequested) throw e; return { reachable: false, exists: false } as const; });
      const c = classify(d, snap);
      const redactedText = c.result?.finalText === undefined ? undefined : redact(c.result.finalText);
      if (c.state !== d.state || (c.messageId && c.messageId !== d.messageId) || (c.result && (redactedText !== d.result?.finalText || c.result.toolCalls !== d.result?.toolCalls || c.result.errorCode !== d.result?.errorCode))) {
        const result = c.result ? { ...c.result, finalText: c.result.finalText === undefined ? undefined : redact(c.result.finalText), detail: c.result.detail === undefined ? undefined : redact(c.result.detail) } : undefined;
        j.append("dispatch.state", { id: d.id, state: c.state, messageId: c.messageId, result, note: c.reason, at: nowIso() });
      }
      if (c.intervention?.length) {
        j.append("ownership.suspended", { reasons: interventionReasons({ foreignMessages: c.intervention, unexpectedRun: false, repoDrift: false }), resumeMode: "Executing" });
        return c;
      }
      if (!snap.reachable) {
        unreachableSince ??= Date.now();
        if (Date.now() - unreachableSince > (this.rt.d.unreachableTimeoutMs ?? 60_000)) {
          j.append("mode.changed", { mode: "Waiting", wait: "agent-unreachable", reason: `Agent Server unreachable; instruction ${d.id} is ${d.state} (delivery unknown, will reconcile — never resend blindly)`, resumeMode: "Executing" });
          return c;
        }
        await sleep(poll);
        continue;
      }
      unreachableSince = undefined;
      switch (c.next) {
        case "none":
          await this.afterTurn(j, project, j.state.dispatches[dispatchId]);
          return c;
        case "human":
          // Evidence for the engineer's decision: what the worker's network did while the instruction ran.
          j.append("observation", { kind: "network", summary: `${d.id}: ${describeNetwork(this.networkFor(j, d))}` });
          waitForEngineer(j, d.id, { detail: c.reason, reason: `instruction ${d.id} is ${c.state}: ${c.reason}. Never resent automatically; decide with \`agent-v resolve ${j.state.id} ${d.id} --rerun|--abandon\`` });
          j.append("report.set", { report: report(j.state, `Instruction ${d.id} is ${c.state}: ${c.reason}`, ["inspect the worker conversation and the checkout", `agent-v resolve ${j.state.id} ${d.id} --rerun`, `agent-v resolve ${j.state.id} ${d.id} --abandon`]) });
          return c;
        case "resend": {
          // REL-08: the message is absent from a reachable server. That proves non-delivery ONLY if every
          // earlier attempt was definitively refused (or none was ever made). An attempt the server accepted,
          // or whose outcome is unknown, may still arrive late: wait a bounded settle period for it, then
          // stop and ask. Never submit a second copy of a message that may exist.
          const cur = j.state.dispatches[dispatchId];
          const attempts = cur.submissions ?? [];
          const unsafe = attempts.filter((a) => a.outcome !== "rejected");
          if (unsafe.length) {
            absentSince ??= Date.now();
            if (Date.now() - absentSince <= (this.rt.d.submitSettleMs ?? 30_000)) break; // late arrival is still possible
            const a = unsafe[unsafe.length - 1];
            const why = `submission attempt ${a.attempt} was ${a.outcome ?? "interrupted (outcome unknown)"}${a.detail ? ` (${a.detail})` : ""}, yet the message is not on the server; it may still arrive late`;
            waitForEngineer(j, d.id, { note: `${why}; never resubmitted automatically`, detail: why, resumeMode: "Executing", reason: `instruction ${d.id} is UNCERTAIN: ${why}. Decide with \`agent-v resolve ${j.state.id} ${d.id} --rerun|--abandon\`` });
            return { ...c, state: "UNCERTAIN", next: "human" };
          }
          if (attempts.length >= 3) {
            // Definitively refused every time: not uncertain, but not worth repeating either.
            j.append("dispatch.state", { id: d.id, state: "FAILED", note: `the Agent Server refused the message ${attempts.length} times (${attempts[attempts.length - 1].detail ?? "?"}); not submitted again`, at: nowIso() });
            j.append("mode.changed", { mode: "Waiting", wait: "escalation", reason: `the Agent Server refused instruction ${d.id} ${attempts.length} times; check the server, then \`agent-v resume ${j.state.id}\``, resumeMode: "Executing" });
            return { ...c, state: "FAILED", next: "human" };
          }
          j.append("observation", { kind: "dispatch", summary: `${d.id}: not on the server and every earlier submission was definitively refused (${attempts.length}); submitting again` });
          j.append("dispatch.retried", { id: d.id, kind: "resubmission", attempt: attempts.length + 1, reason: "not on the server and every earlier submission was definitively refused" });
          await this.submitAndDrive(j, project, j.state.dispatches[dispatchId]);
          return j.state.dispatches[dispatchId].state === "COMPLETED" ? { ...c, state: "COMPLETED" } : c;
        }
        case "run": {
          if (c.state === "FAILED") {
            const f = classifyFailure(c.result?.errorCode, c.result?.detail);
            if (!f.transient) { j.append("observation", { kind: "dispatch", summary: `${d.id} failed before any tool activity: ${f.cls} (${f.signature}); not retried (needs a change by the engineer)` }); return c; }
            if (runs >= 2) { j.append("observation", { kind: "dispatch", summary: `${d.id} failed repeatedly before any tool activity: ${f.cls} (${f.signature})` }); return c; }
          }
          if (c.repeats) {
            // REL-07: "no tool calls observed" alone does not prove the attempt was harmless (events can be lost
            // with a crashed relay). Re-prompting is allowed only if the workspace (the worker's only writable
            // surface) is also byte-identical to when the instruction was issued.
            const now = await this.rt.stateId(j);
            // Phase 5A (D8): the workspace is the only WRITABLE surface, but the network is the other side-effect
            // channel. Re-run only if the proxy log proves it covered the instruction and shows no connection
            // other than the model provider; connections to registries or other hosts, or missing evidence,
            // mean a side effect cannot be excluded (a connection never proves whether a remote change happened).
            const net = this.networkFor(j, d);
            const netUnsafe = !net.available || net.dependency > 0 || net.other > 0;
            if (!d.baselineStateId || now !== d.baselineStateId || netUnsafe) {
              const why = !d.baselineStateId ? "the workspace state when the instruction was issued is unknown"
                : now !== d.baselineStateId ? `the workspace changed since the instruction was issued (${d.baselineStateId.slice(0, 12)} -> ${now.slice(0, 12)})`
                : `outbound side effects cannot be excluded: ${describeNetwork(net)}`;
              waitForEngineer(j, d.id, { note: `${c.reason}, but ${why}; it may have partially run; not re-prompted`, detail: why, resumeMode: "Executing", reason: `instruction ${d.id} is UNCERTAIN: ${c.reason}, but ${why}. Decide with \`agent-v resolve ${tid} ${d.id} --rerun|--abandon\`` });
              return { ...c, state: "UNCERTAIN", next: "human" };
            }
            j.append("observation", { kind: "dispatch", summary: `${d.id}: ${c.reason}; re-running (no tool activity observed, the workspace is unchanged since the instruction was issued, and ${describeNetwork(net)})` });
            j.append("dispatch.retried", { id: d.id, kind: "rerun", attempt: runs + 1, reason: redact(c.reason).slice(0, 300) });
          }
          if (interruptedAt !== undefined) return c;
          runs++;
          const r = await this.rt.ext(tid, "run", this.rt.d.adapter.run(d.conversationId));
          if (r === "already-running") j.append("observation", { kind: "dispatch", summary: `${d.id}: a run was already active (not started by this dispatch)` });
          break;
        }
        case "wait":
          if (interruptedAt === undefined && Date.now() - started > j.state.budgets.turnDeadlineMs) {
            interruptedAt = Date.now();
            j.append("observation", { kind: "dispatch", summary: `${d.id}: hard turn deadline exceeded; interrupting the worker` });
            await this.rt.ext(tid, "interrupt", this.rt.d.adapter.interrupt(d.conversationId), 15_000).catch((e) => { if (e instanceof CancelRequested) throw e; });
          }
          break;
      }
      await sleep(poll);
    }
  }

  /** Execute an engineer-approved rerun: a NEW instruction on a NEW implementer session (the old one is unusable). */
  async dispatchRerun(j: Journal<TaskState>, project: ProjectConfig): Promise<void> {
    const r = j.state.pendingRerun!;
    const old = j.state.dispatches[r.fromDispatch];
    // REL-08: re-check the fence right before recovering. A session that is still executing is never raced.
    if (old && (await this.fenceSession(j, old.conversationId)).running) {
      j.append("mode.changed", { mode: "Waiting", wait: "escalation", reason: `the retired session ${old.conversationId} of ${old.id} is still executing; the recovery was not sent. Stop it, then \`agent-v resume ${j.state.id}\``, resumeMode: "Executing" });
      return;
    }
    // REL-07: inspect the workspace BEFORE writing the recovery instruction, so it accounts for work already done.
    const view = await this.rt.workspaceView(j);
    const before = old?.baselineFiles;
    const changed = before ? [...new Set([...Object.keys(before), ...Object.keys(view.files)])].filter((p) => before[p] !== view.files[p]).sort() : "unknown" as const;
    const inspection = changed === "unknown"
      ? "The Supervisor cannot tell which files the previous attempt changed (no record from when it was issued). Treat every change in the workspace as possibly made by it."
      : changed.length
        ? `Since ${r.fromDispatch} was issued, these workspace files changed (possibly by the previous attempt): ${changed.slice(0, 50).join(", ")}${changed.length > 50 ? ` and ${changed.length - 50} more` : ""}.`
        : `Since ${r.fromDispatch} was issued, no workspace file changed: the previous attempt left no visible change.`;
    const recovery = [
      `[RECOVERY approved by the engineer. The previous instruction ${r.fromDispatch} (session ${old?.conversationId ?? "?"}, now retired) has an UNCERTAIN outcome: it may have run partially or completely.`,
      inspection,
      `Before changing anything: inspect the current workspace, determine which parts of the instruction below are already done, do NOT redo or duplicate completed work, complete only what is missing, and report what you found already done.]`,
      `Original instruction ${r.fromDispatch}:`,
      r.text,
    ].join("\n");
    const w = await this.createWorker(j, project, this.rt.d.defaultEngine, "implementer", false);
    if (!w) return;
    const binding = (await this.rt.memoryFor(j, project, loadFacts(j.state.facts))).binding.map((m) => `[${m.id}] ${m.title}: ${m.statement}`);
    const text = this.rt.instructionText(j.state, recovery, binding);
    const id = newId("d");
    j.append("rerun.dispatched", { fromDispatch: r.fromDispatch, dispatchId: id, fromSession: old?.conversationId, workspace: { stateIdWhenIssued: old?.baselineStateId, stateIdNow: view.stateId, changedSinceIssued: changed } });
    const intent: DispatchIntent = { id, nonce: id, conversationId: w.conversationId, role: "implementer", kind: "message", text: `[sv:${id}]\n${text}`, state: "PLANNED", baselineStateId: view.stateId, baselineFiles: view.files, createdAt: nowIso(), updatedAt: nowIso() };
    j.append("dispatch.planned", intent);
    await this.submitAndDrive(j, project, intent);
  }

  async afterTurn(j: Journal<TaskState>, project: ProjectConfig, d: DispatchIntent): Promise<void> {
    if ((j.state.accountedTurns ?? []).includes(d.id)) return; // idempotent: a turn is accounted exactly once
    if (d.role === "implementer") j.append("budget.used", { field: "workerTurns", delta: 1 });
    j.append("turn.accounted", { dispatchId: d.id });
    this.observeWorkerModel(j, d.conversationId);
    const current = await this.rt.stateId(j);
    j.append("ownership.checkpoint", { stateId: current });
    j.append("observation", { kind: "worker", summary: `${d.role} turn ${d.id} completed (${d.result?.toolCalls ?? 0} tool calls); candidate now ${current.slice(0, 12)}. Worker says: ${(d.result?.finalText ?? "").slice(0, 300)}` });
  }

  /** On start: reconcile every in-flight intent from server state. Never resend when the nonce exists. */
  async reconcileActive(j: Journal<TaskState>, project: ProjectConfig): Promise<void> {
    for (const d of activeDispatches(j.state)) {
      if (d.kind === "create") {
        const snap = await this.rt.ext(j.state.id, "snapshot", this.rt.d.adapter.snapshot(d.conversationId));
        const c = classify(d, snap);
        j.append("dispatch.state", { id: d.id, state: c.state === "COMPLETED" ? "COMPLETED" : "FAILED", note: `reconciled after restart: ${c.reason}`, at: nowIso() });
        continue;
      }
      const w = j.state.workers.find((x) => x.conversationId === d.conversationId);
      if (w) await this.ensureProxy(w.proxyPort, [...(this.rt.d.engines[w.engine]?.egress ?? []), ...project.egress]);
      j.append("observation", { kind: "recovery", summary: `reconciling ${d.id} (${d.state}) after restart` });
      await this.drive(j, project, d.id);
    }
    // A crash between the turn and its accounting leaves it unaccounted: account it now (REL-05). This uses the
    // journaled `turn.accounted` record, never observation timestamps (observations are truncated).
    if (!activeDispatches(j.state).length && j.state.mode === "Executing") {
      for (const d of j.state.dispatchOrder.map((id) => j.state.dispatches[id])) {
        if (d.kind === "message" && d.state === "COMPLETED" && !(j.state.accountedTurns ?? []).includes(d.id)) await this.afterTurn(j, project, d);
      }
    }
  }

  // ================================================================ verification, review, completion

  async quiesce(j: Journal<TaskState>, project: ProjectConfig): Promise<SweepResult | undefined> {
    const impl = implementer(j.state);
    if (!impl) return undefined;
    const sweep = await sweepWorker(this.workerIdOf(impl), this.rt.workRepo(j.state, project));
    j.append("observation", { kind: "quiesce", summary: `implementer quiesced: killed ${sweep.killed.length} process(es) [${sweep.killed.map((k) => k.command.split(" ")[0].split("/").pop()).slice(0, 6).join(", ")}]; survivors ${sweep.survivors.length}; untracked related ${sweep.untrackedRelated.length}` });
    return sweep;
  }

  describeSweep(s: SweepResult): string {
    return [...s.survivors.map((p) => `survivor pid ${p.pid} ${p.command.slice(0, 60)}`), ...s.untrackedRelated.map((p) => `untracked sandboxed pid ${p.pid} ${p.command}`)].join("; ") || "none";
  }

  /** Outbound network evidence for one instruction (its worker's proxy log, from submission until now). */
  networkFor(j: Journal<TaskState>, d: DispatchIntent): NetworkEvidence {
    const w = j.state.workers.find((x) => x.conversationId === d.conversationId);
    if (!w) return { available: false, provider: 0, dependency: 0, other: 0, denied: 0, hosts: [], reason: "unknown worker" };
    const project = this.rt.project(j.state.projectId);
    return networkEvidence(join(paths.run(), "egress", `${w.proxyPort}.jsonl`), { from: d.submissions?.[0]?.at ?? d.createdAt, to: new Date().toISOString() },
      { provider: this.rt.d.engines[w.engine]?.egress ?? [], dependency: project.egress });
  }

  async readOnlyWorkerTurn(j: Journal<TaskState>, project: ProjectConfig, engineName: string, role: WorkerRole, text: string, repoPath?: string, onWorker?: (w: WorkerRef) => void): Promise<ReadOnlyTurn> {
    const repo = repoPath ?? (await this.rt.workspace(j)).path;
    const before = await fingerprint(repo);
    const w = await this.createWorker(j, project, engineName, role, true, repo);
    if (w) onWorker?.(w);
    if (!w) return { purityOk: true, status: "not-started", failure: { info: { cls: "infrastructure", signature: "WORKER_NOT_STARTED", transient: false }, code: "WORKER_NOT_STARTED", detail: "the worker could not be created (see the previous observation)" } };
    const c = await this.dispatchAndDrive(j, project, w, text);
    const sweep = await sweepWorker(this.workerIdOf(w), repo);
    j.append("worker.status", { conversationId: w.conversationId, status: "closed" });
    this.retire(j, w, `${role} turn finished`);
    const after = await fingerprint(repo);
    const purityOk = before.stateId === after.stateId && sweep.quiescent;
    if (!purityOk) j.append("observation", { kind: role, summary: `${role} changed the checkout or left processes running (purity violation)` });
    const d = j.state.dispatches[j.state.dispatchOrder.at(-1)!];
    if (c?.state === "COMPLETED") return { text: d.result?.finalText, purityOk, conversationId: w.conversationId, status: "completed" };
    if (c?.state === "FAILED") {
      const code = d.result?.errorCode ?? "error";
      const detail = d.result?.detail ?? "";
      return { purityOk, conversationId: w.conversationId, status: "failed", failure: { info: classifyFailure(code, detail), code, detail } };
    }
    return { purityOk, conversationId: w.conversationId, status: "incomplete", failure: { info: { cls: "infrastructure", signature: `DISPATCH_${c?.state ?? "UNKNOWN"}`, transient: false }, code: `DISPATCH_${c?.state ?? "UNKNOWN"}`, detail: c?.reason ?? "the turn did not finish" } };
  }
}

/**
 * An instruction whose outcome the Supervisor cannot establish waits for the engineer (never resent automatically).
 * One sequence for every cause: [UNCERTAIN state] → [session unusable] → approval request → Waiting(uncertain-dispatch).
 */
function waitForEngineer(j: Journal<TaskState>, dispatchId: string, o: { note?: string; unusableSession?: string; detail: string; reason: string; resumeMode?: "Executing" }): void {
  if (o.note !== undefined) j.append("dispatch.state", { id: dispatchId, state: "UNCERTAIN", note: o.note, at: nowIso() });
  if (o.unusableSession) j.append("worker.status", { conversationId: o.unusableSession, status: "unusable" });
  j.append("approval.requested", { kind: "uncertain-dispatch", ref: dispatchId, detail: o.detail });
  j.append("mode.changed", { mode: "Waiting", wait: "uncertain-dispatch", reason: o.reason, ...(o.resumeMode ? { resumeMode: o.resumeMode } : {}) });
}
