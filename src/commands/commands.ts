// Shared command layer (Phase 1). The ONLY way a user interface (CLI, ACP front-end, later Canvas) changes
// Supervisor state. Typed operations only: no shell, no arbitrary CLI arguments, no filesystem access.
//
// Every operation delegates to the existing Supervisor operation, which takes the task's kernel lock and applies
// the unchanged lifecycle rules, policy, budgets and evidence requirements. What this layer adds:
//   - exact decision binding (plan version + content digest, question id + digest, full artifact identity),
//     verified INSIDE that lock by the Supervisor operation itself (see commands/bindings.ts);
//   - replay protection: a request id yields a deterministic decision id / task id, so a repeated or replayed
//     request is reported as already applied and never applied twice;
//   - a uniform result: { status: "applied" | "already-applied" } or a thrown refusal (StaleDecision,
//     TransitionRefused, lock contention) with no state change.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type ProjectConfig, type SupervisorConfig } from "../config.ts";
import { Journal } from "../journal.ts";
import { TransitionRefused } from "../lifecycle.ts";
import { emptyTask, reduce, TERMINAL_MODES, type TaskState } from "../state.ts";
import { acquireFileLock, LockHeldError } from "../util/lock.ts";
import type { Generality } from "../memory.ts";
import type { Supervisor } from "../supervisor.ts";
import { decisionIdFor, pendingDecisions, taskIdFor, StaleDecision, type ArtifactBinding, type PendingDecision } from "./bindings.ts";

export type Applied = "applied" | "already-applied";
export interface Remember { generality: Generality; appliesWhen?: string; title?: string }

/** Starts the engine for a task in the background (a detached `run`), or reports that it is already being driven. */
export type Driver = (taskId: string) => Promise<"started" | "already-running"> | "started" | "already-running";

const TASK_ID = /^t-[a-z0-9]{6,30}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,200}$/;
function checkTaskId(id: string): void { if (!TASK_ID.test(id)) throw new TransitionRefused(`invalid task id ${JSON.stringify(id)}`); }
function checkRequestId(id: string | undefined): void { if (id !== undefined && !REQUEST_ID.test(id)) throw new TransitionRefused("invalid request id"); }

export class SupervisorCommands {
  private readonly sv: Supervisor;
  private readonly cfg: SupervisorConfig;
  private readonly driver?: Driver;
  constructor(sv: Supervisor, cfg: SupervisorConfig, driver?: Driver) {
    this.sv = sv;
    this.cfg = cfg;
    this.driver = driver;
  }

  /** Current state, read-only (never repairs the journal). */
  state(taskId: string): TaskState {
    checkTaskId(taskId);
    if (!existsSync(join(paths.task(taskId), "journal.jsonl"))) throw new TransitionRefused(`unknown task ${taskId}`);
    return Journal.peek(paths.task(taskId), reduce, emptyTask);
  }

  /** Decisions the human can make now, each with the binding that must come back with the answer. */
  pending(taskId: string): PendingDecision[] {
    return pendingDecisions(this.state(taskId));
  }

  /** Registered projects (read-only view of the configuration). */
  projects(): ProjectConfig[] {
    return [...this.cfg.projects];
  }

  project(projectId: string): ProjectConfig {
    const p = this.cfg.projects.find((x) => x.id === projectId);
    if (!p) throw new TransitionRefused(`project ${projectId} is not registered`);
    return p;
  }

  /**
   * Create a task. With a request id the task id is derived from it, so repeating the request returns the same
   * task instead of creating a second one (checked under a per-request creation lock).
   */
  async createTask(c: { requestId?: string; projectId: string; title: string; description: string; constraints?: string[] }): Promise<{ status: Applied; taskId: string }> {
    checkRequestId(c.requestId);
    const project = this.project(c.projectId);
    const title = c.title.trim();
    if (!title) throw new TransitionRefused("a task needs a title");
    if (c.requestId === undefined) {
      return { status: "applied", taskId: await this.sv.createTask({ projectId: project.id, title, description: c.description, constraints: c.constraints ?? [] }) };
    }
    const id = taskIdFor(c.requestId);
    let lock: ReturnType<typeof acquireFileLock>;
    try {
      lock = acquireFileLock(join(paths.tasks(), `.create-${id}.lock`), { purpose: `create ${id}` });
    } catch (e) {
      if (e instanceof LockHeldError) throw new TransitionRefused(`task ${id} is being created by another request; retry shortly`);
      throw e;
    }
    try {
      if (existsSync(join(paths.task(id), "journal.jsonl"))) {
        const s = Journal.peek(paths.task(id), reduce, emptyTask);
        if (s.projectId !== project.id || s.title !== title) throw new TransitionRefused(`request ${c.requestId} already created task ${id} with different content`);
        return { status: "already-applied", taskId: id };
      }
      await this.sv.createTask({ projectId: project.id, title, description: c.description, constraints: c.constraints ?? [], id });
      return { status: "applied", taskId: id };
    } finally { lock.release(); }
  }

  /** Approve exactly the presented plan version (and, when given, exactly its content). */
  async approvePlan(c: { requestId?: string; taskId: string; planVersion: number; planDigest?: string }): Promise<Applied> {
    checkTaskId(c.taskId); checkRequestId(c.requestId);
    if (!Number.isInteger(c.planVersion) || c.planVersion < 1) throw new TransitionRefused("a plan approval must name the plan version it approves");
    return this.sv.approve(c.taskId, { expect: { planVersion: c.planVersion, planDigest: c.planDigest }, decisionId: c.requestId ? decisionIdFor(c.requestId) : undefined });
  }

  /** Reject exactly the presented plan version with the engineer's correction. */
  async rejectPlan(c: { requestId?: string; taskId: string; planVersion: number; planDigest?: string; reason: string; remember?: Remember }): Promise<{ status: Applied; memoryId?: string }> {
    checkTaskId(c.taskId); checkRequestId(c.requestId);
    if (!Number.isInteger(c.planVersion) || c.planVersion < 1) throw new TransitionRefused("a plan rejection must name the plan version it rejects");
    if (!c.reason.trim()) throw new TransitionRefused("a rejection needs a reason (it becomes the correction the plan must address)");
    const decisionId = c.requestId ? decisionIdFor(c.requestId) : undefined;
    if (decisionId && this.state(c.taskId).decisions.some((d) => d.id === decisionId)) return { status: "already-applied" };
    const memoryId = await this.sv.reject(c.taskId, c.reason, c.remember, { expect: { planVersion: c.planVersion, planDigest: c.planDigest }, decisionId });
    return { status: "applied", ...(memoryId ? { memoryId } : {}) };
  }

  /** Answer exactly the presented question. An identical repeated answer is already applied; a different one is refused. */
  async answerQuestion(c: { requestId?: string; taskId: string; questionId: string; questionDigest?: string; text: string; remember?: Remember }): Promise<{ status: Applied; memoryId?: string }> {
    checkTaskId(c.taskId); checkRequestId(c.requestId);
    if (!c.text.trim()) throw new TransitionRefused("an answer cannot be empty");
    const decisionId = c.requestId ? decisionIdFor(c.requestId) : undefined;
    const before = this.state(c.taskId);
    if (decisionId && before.decisions.some((d) => d.id === decisionId)) return { status: "already-applied" };
    const q = before.questions.find((x) => x.id === c.questionId);
    if (q?.answer !== undefined) {
      if (q.answer === c.text) return { status: "already-applied" };
      throw new StaleDecision(`question ${c.questionId} was already answered differently`);
    }
    const memoryId = await this.sv.answer(c.taskId, c.questionId, c.text, c.remember, { expect: { questionDigest: c.questionDigest }, decisionId });
    return { status: "applied", ...(memoryId ? { memoryId } : {}) };
  }

  /** An engineering change request (never an approval): recorded as a requirement the plan must cover. */
  async requestChanges(c: { requestId?: string; taskId: string; text: string; requirementsChanged: boolean }): Promise<Applied> {
    checkTaskId(c.taskId); checkRequestId(c.requestId);
    if (!c.text.trim()) throw new TransitionRefused("a change request cannot be empty");
    return this.sv.requestChanges(c.taskId, c.text, c.requirementsChanged, { decisionId: c.requestId ? decisionIdFor(c.requestId) : undefined });
  }

  /** Accept exactly the presented verified candidate (full SHA-256, candidate id and verification id). */
  async acceptArtifact(c: ArtifactBinding & { acknowledgeSensitive?: boolean }): Promise<Applied> {
    checkTaskId(c.taskId);
    return this.sv.accept(c.taskId, { expect: { taskId: c.taskId, artifactSha: c.artifactSha, candidateId: c.candidateId, verificationId: c.verificationId }, acknowledgeSensitive: c.acknowledgeSensitive === true });
  }

  /** Cancel (final). Repeating it on a cancelled task is already applied. */
  async cancelTask(c: { taskId: string }): Promise<Applied | "requested"> {
    const s = this.state(c.taskId);
    if (s.mode === "Cancelled") return "already-applied";
    if (TERMINAL_MODES.includes(s.mode)) throw new TransitionRefused(`task ${s.id} is ${s.mode}, which is final`);
    const r = await this.sv.cancel(c.taskId);
    return r === "cancelled" ? "applied" : "requested";
  }

  /** Let the engine drive the task until it needs the engineer. Never duplicates a running driver (task lock). */
  async drive(taskId: string): Promise<"started" | "already-running" | "not-driveable"> {
    const s = this.state(taskId);
    if (TERMINAL_MODES.includes(s.mode) || ["AwaitingApproval", "ReadyForReview", "Suspended"].includes(s.mode) || (s.mode === "Waiting" && s.wait !== undefined)) return "not-driveable";
    if (!this.driver) throw new TransitionRefused("no engine driver is configured for this interface");
    return this.driver(taskId);
  }
}

/** The patch manifest's sensitive entries (the human must acknowledge them before acceptance). */
export function sensitiveChanges(manifestFile: string): string[] {
  try {
    const m = JSON.parse(readFileSync(manifestFile, "utf8")) as { sensitive?: unknown };
    return Array.isArray(m.sensitive) ? m.sensitive.map(String) : [];
  } catch { return []; }
}
