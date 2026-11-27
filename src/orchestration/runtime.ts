// Task runtime: shared services for one Supervisor process (projects, workspaces, bounded external calls, facts, escalation).
// Extracted from the Supervisor in Phase 4 (behaviour unchanged): the Supervisor is the composition root;
// dependency direction: supervisor → delivery/evidence → workers → runtime.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ProjectConfig, type SupervisorConfig, paths, resolveOrg, normalizeRemote } from "../config.ts";
import { Journal } from "../journal.ts";
import { atomicWrite } from "../util/fs.ts";
import { exec, nowIso, redact } from "../util/misc.ts";
import { type TaskState, type DispatchIntent, type WorkerRole } from "../state.ts";
import { discoverAndStore, loadFacts } from "../grounding/facts-store.ts";
import { type RepoFacts } from "../grounding/repo-facts.ts";
import { type Reasoner } from "../reasoner.ts";
import { MemoryStore, retrieve } from "../memory.ts";
import type { SandboxProvider } from "../sandbox/sandbox.ts";
import { type WorkerAdapter } from "../worker/agent-server.ts";
import { type FailureClass, type FailureInfo } from "../diagnostics.ts";
import type { WorkerSpec } from "../worker/launcher.ts";
import { buildCandidate, provisionWorkspace, type WorkspaceRecord } from "../workspace/workspace.ts";
import { report } from "./reports.ts";
import { DEFAULT_PROFILE, taskTechnologies, type ProfessionalProfile } from "../profile/profile.ts";
import type { Retrieved } from "../memory/retrieval.ts";
import { technologyVersions } from "../learning/conditions.ts";

export interface EngineSpec {
  name: "claude" | "fake";
  acpServer: "claude-code" | "custom";
  inner: string[];
  egress: string[];
  tokenFile?: string;
  extraReadable?: string[];
  envFor?: (role: WorkerRole, taskId: string) => Record<string, string>;
  /** Pre-provisioned ACP adapter the engine runs from (verified before any worker is created). */
  adapter?: WorkerSpec["adapter"];
}

export interface SupervisorDeps {
  /**
   * X0: a versioned CANDIDATE skill bundle shown to the Reasoner and reviewer. Refused outside a disposable experiment
   * home (experiment/home.ts); never memory, never binding, never policy.
   */
  skills?: { sha: string; text: string };
  cfg: SupervisorConfig;
  reasoner: Reasoner;
  sandbox: SandboxProvider;
  adapter: WorkerAdapter;
  memory: MemoryStore;
  engines: Record<string, EngineSpec>;
  defaultEngine: string;
  requireReview?: boolean;
  pollMs?: number;
  /** How long the Agent Server may be unreachable before the task waits for a human (default 60s). */
  unreachableTimeoutMs?: number;
  /** Fault injection for recovery tests (never set in production). */
  faults?: {
    /** REL-13 test hook: the process dies after the reviewer replied, before the review is recorded. */
    crashDuringReview?: boolean;
    crashAfterQueue?: (intent: DispatchIntent) => boolean;
    crashDelivery?: "after-started" | "after-apply";
    crashFinalize?: "after-applied" | "after-memory" | "after-lock-release" | "after-done";
    failEpisodeMemory?: boolean;
  };
  /** After the Supervisor interrupts a turn, how long the worker may take to stop before the session is declared unusable. */
  interruptGraceMs?: number;
  /** REL-08: how long a submission with an uncertain outcome may take to appear on the server (late arrival). */
  submitSettleMs?: number;
  /** Upper bound for every single Agent Server call. */
  agentCallTimeoutMs?: number;
  log?: (msg: string) => void;
  /** Clock for journal timestamps and budget accounting (default: wall clock). */
  clock?: () => number;
  /** Professional profile (default: Java Backend + Applied AI). */
  profile?: ProfessionalProfile;
  /** Version of the Reasoner CLI, recorded with each run's provenance (Stage 0); undefined when unknown. */
  reasonerCliVersion?: () => string | undefined;
  /** The Agent Server's self-reported version (`GET /server_info`, no model call), recorded with each run's provenance (Stage 2b). */
  agentServerInfo?: () => Promise<{ version?: string; sdkVersion?: string } | undefined>;
}

export interface ReadOnlyTurn {
  text?: string;
  purityOk: boolean;
  conversationId?: string;
  status: "completed" | "failed" | "incomplete" | "not-started";
  failure?: { info: FailureInfo; code: string; detail: string };
}

export class SimulatedCrash extends Error {}
export class CancelRequested extends Error {}

/** A cancel request was observed during a bounded wait; the caller cancels the task. */
/**
 * REL-08: classify a failed submission. Only a definite refusal proves the message was not stored: an HTTP
 * 4xx answer (the server processed the request and refused it) or a connection that was never established.
 * Timeouts, resets, 5xx and anything else are uncertain: the server may have stored it.
 */
export function submissionOutcome(e: unknown): "rejected" | "uncertain" {
  const status = (e as { status?: number }).status;
  if (typeof status === "number" && status >= 400 && status < 500) return "rejected";
  const code = (e as { code?: string }).code ?? ((e as { cause?: { code?: string } }).cause?.code);
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN") return "rejected";
  return "uncertain";
}

/** Bounded futility: identical gate rejections before escalation. */
export const MAX_IDENTICAL_GATE_REJECTIONS = 3;

export class TaskRuntime {
  readonly d: SupervisorDeps;
  constructor(deps: SupervisorDeps) { this.d = deps; this.now = deps.clock ?? Date.now; }
  /** The Supervisor's clock (L14 accounting; injectable for controlled-clock tests). */
  readonly now: () => number;

  project(id: string): ProjectConfig {
    const p = this.d.cfg.projects.find((x) => x.id === id);
    if (!p) throw new Error(`project ${id} is not registered`);
    return p;
  }

  async scope(project: ProjectConfig) {
    const remote = (await exec(["git", "remote", "get-url", "origin"], { cwd: project.path, timeoutMs: 10_000 })).stdout.trim() || undefined;
    return { projectId: project.id, orgId: project.orgId ?? resolveOrg(this.d.cfg, normalizeRemote(remote)) };
  }

  cancelRequested(taskId: string): boolean {
    return existsSync(join(paths.task(taskId), "cancel-requested"));
  }

  /**
   * Every Agent Server call is bounded (REL-02): it rejects on timeout, or with CancelRequested as soon as a
   * cancel request appears (unless `ignoreCancel`, used by the cancellation path itself).
   */
  ext<T>(taskId: string, label: string, p: Promise<T>, timeoutMs = this.d.agentCallTimeoutMs ?? 60_000, ignoreCancel = false): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    const guards = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Agent Server call ${label} did not answer within ${timeoutMs} ms`)), timeoutMs);
      if (!ignoreCancel) poll = setInterval(() => { if (this.cancelRequested(taskId)) reject(new CancelRequested(label)); }, 200);
    });
    return Promise.race([p, guards]).finally(() => { clearTimeout(timer); clearInterval(poll); });
  }

  /** The task's isolated workspace; provisioned on first need for tasks created before workspace isolation. */
  /**
   * ME-02: verified repository facts at the task baseline (deterministic, read-only, bounded). Discovered once
   * per baseline and reloaded digest-checked afterwards. Undefined only if there is no workspace or discovery failed.
   */
  async ensureFacts(j: Journal<TaskState>, project: ProjectConfig): Promise<RepoFacts | undefined> {
    const s = j.state;
    const loaded = loadFacts(s.facts);
    if (loaded) return loaded;
    if (!s.workspace || s.workspaceRemoved) return undefined;
    try {
      const { record, facts } = await discoverAndStore(paths.task(s.id), s.workspace.path, s.workspace.baseHead, { query: [s.title, s.description, ...s.questions.map((q) => q.answer ?? "")].join(" "), testGlobs: project.testGlobs });
      j.append("facts.discovered", record);
      j.append("observation", { kind: "facts", summary: `discovered ${record.factCount} repository facts at baseline ${record.identity.slice(0, 12)} in ${record.metrics.durationMs} ms (${record.metrics.filesListed} files listed, ${record.metrics.filesRead} read, ${record.metrics.bytesRead} bytes); nothing in the repository was executed` });
      return facts;
    } catch (e) {
      j.append("observation", { kind: "facts", summary: `repository fact discovery failed: ${redact(String((e as Error).message)).slice(0, 200)}` });
      return undefined;
    }
  }

  async workspace(j: Journal<TaskState>): Promise<WorkspaceRecord> {
    const s = j.state;
    if (s.workspace && !s.workspaceRemoved) return s.workspace;
    if (s.workspaceRemoved) throw new Error(`task ${s.id}: its workspace was removed`);
    const project = this.project(s.projectId);
    const rec = await provisionWorkspace(s.id, project.path, { inventoryFile: join(paths.task(s.id), "evidence", "workspace-baseline-tree.json") });
    j.append("workspace.created", rec);
    j.append("observation", { kind: "workspace", summary: `isolated workspace provisioned at ${rec.path} (baseline ${rec.baseHead.slice(0, 12)}); workers never write ${project.path}` });
    return rec;
  }

  /** Where workers of this task work (never the origin once a workspace exists). */
  workRepo(s: TaskState, project: ProjectConfig): string {
    return s.workspace && !s.workspaceRemoved ? s.workspace.path : project.path;
  }

  /** Current state identity = the delivery candidate id of the workspace; every piece of evidence is bound to it. */
  async stateId(j: Journal<TaskState>): Promise<string> {
    return (await this.workspaceView(j)).stateId;
  }

  /** The workspace's content identity plus its changed files vs the task baseline (path -> "mode:blob"). */
  async workspaceView(j: Journal<TaskState>): Promise<{ stateId: string; files: Record<string, string> }> {
    const c = await buildCandidate(await this.workspace(j));
    return { stateId: c.candidateId, files: Object.fromEntries(c.files.map((f) => [f.path, `${f.newMode}:${f.newBlob}`])) };
  }

  // ================================================================ the loop

  instructionText(s: TaskState, instruction: string, binding: string[]): string {
    const p = s.plan!;
    return [
      `SUPERVISED TASK ${s.id} (an engineering Supervisor coordinates this session for the engineer)`,
      `Goal: ${s.title}`,
      `Acceptance criteria:\n${p.criteria.map((c) => `- ${c.id}: ${c.text}`).join("\n")}`,
      s.decisions.length ? `Approved decisions:\n${s.decisions.filter((d) => d.by === "user").slice(-8).map((d) => `- ${d.text}`).join("\n")}` : "",
      binding.length ? `Engineering rules for this project (apply them):\n${binding.map((b) => `- ${b}`).join("\n")}` : "",
      `Rules: change only files matching ${p.touchSet.join(", ")}. Do NOT run git commit/push/merge/rebase/reset/tag/stash or create branches. Do not leave background processes running. Network access is restricted to approved hosts. Do not edit .claude/ or build-skip settings. Report honestly what you did; your claims will be independently verified.`,
      `--- Instruction ---`,
      instruction,
    ].filter(Boolean).join("\n\n");
  }

  escalate(j: Journal<TaskState>, reason: string, options: string[], known?: { cause: string; cls: FailureClass }): void {
    j.append("report.set", { report: report(j.state, reason, options, known) });
    j.append("mode.changed", { mode: "Waiting", wait: "escalation", reason: `escalated: ${reason}`, resumeMode: j.state.mode === "Waiting" ? j.state.resumeMode : j.state.mode });
  }

  /** The professional profile in effect (the orchestration engine itself is profile-independent). */
  profile(): ProfessionalProfile { return this.d.profile ?? DEFAULT_PROFILE; }

  /**
   * Explainable memory retrieval for one decision (Phase 4): scopes (personal, the profile's professions, the
   * project's organization only, the project, the task), technologies from verified facts, and a query made of the
   * task, its requirements and its criteria. The explanation of every choice is written to the task's evidence.
   */
  async memoryFor(j: Journal<TaskState>, project: ProjectConfig, facts?: RepoFacts): Promise<Retrieved> {
    const s = j.state;
    const technologies = facts ? taskTechnologies(this.profile(), facts) : [];
    // The query is the task (title, requirements, criteria) plus the repository context it touches: verified
    // source, build, test and convention facts (camelCase identifiers split), so "Add a version endpoint" in a
    // repository of @RestControllers retrieves the engineer's controller rules. Deterministic; no model.
    const repoContext = (facts?.facts ?? []).filter((f) => ["source", "build", "convention", "test"].includes(f.kind)).map((f) => f.statement).join(" ").slice(0, 3000);
    const query = [s.title, s.description, ...(s.requirements ?? []).map((r) => r.text), ...(s.plan?.criteria ?? []).map((c) => c.text), repoContext].join(" ");
    const versions = facts ? technologyVersions(facts.facts) : {};
    const r = retrieve(this.d.memory, { ...(await this.scope(project)), professions: this.profile().professions, taskId: s.id }, query, { repoPath: project.path, technologies, versions });
    try { atomicWrite(join(paths.task(s.id), "evidence", "memory-retrieval.json"), JSON.stringify({ at: nowIso(), technologies, shown: r.shownIds, explanations: r.explanations.filter((e) => e.included || e.score > 0).slice(0, 60) }, null, 1)); } catch { /* evidence only */ }
    return r;
  }

}
