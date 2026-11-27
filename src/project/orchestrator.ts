// Project orchestration O2 + O3 (Stage 4a): a SEQUENTIAL, dependency-aware scheduler over ordinary Supervisor tasks.
// It is not another orchestrator or agent hierarchy: the existing Supervisor remains the only task execution
// engine (planning, workers, verification, review, the gate, delivery), and every engineer decision stays where it is
// (per-task plan approval, final artifact acceptance). The project layer only decides:
//   which node runs next   the first node, in dependency order, whose dependencies are all integrated;
//   which task runs it     a deterministic task id per (project, node, attempt), requested write-ahead, so a restart
//                          never creates a second task for the same attempt;
//   integration            the exact accepted artifact, into the dedicated integration branch of a disposable
//                          repository, after the project-wide acceptance suite passes on exactly that tree;
//   failure                a failed node blocks its dependents until the engineer retries it (a NEW task).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, supervisorHome } from "../config.ts";
import { Journal } from "../journal.ts";
import { emptyTask, reduce, type Mode, type TaskState } from "../state.ts";
import { parseSurefire, type VerifyRunner } from "../verify.ts";
import { workerDirs } from "../worker/jail.ts";
import { nowIso, redact } from "../util/misc.ts";
import { atomicWrite } from "../util/fs.ts";
import type { MemoryStore } from "../memory.ts";
import { recordIntegrationRejection } from "../learning/learn.ts";
import { nodeTaskText, specDigest, validateSpec, withinBoundary, type ProjectSpec } from "./spec.ts";
import { emptyProject, nodeStatus, PROJECT_STATE_SCHEMA, reduceProject, type NodeStatus, type ProjectState } from "./state.ts";
import { advanceBranch, branchHead, candidateTrees, checkIntegrationRepo, commitInfo, commitTree, exportTree, git, IntegrationRefused, patchPaths, revertArtifact, workingChanges } from "./integration.ts";

export interface TaskEngine {
  createTask(o: { projectId: string; title: string; description: string; constraints: string[]; id: string; retryOf?: string }): Promise<string>;
  run(taskId: string): Promise<{ mode: Mode; modeReason?: string }>;
}
export interface OrchestratorDeps {
  engine: TaskEngine;
  /** Runs the project acceptance suite (production: the worker jail, like task verification). */
  acceptance: VerifyRunner;
  faults?: { crashAfter?: "task-requested" | "integration-started" | "branch-advanced" };
  /**
   * The home's memory store. When project acceptance refuses a node's artifact and the checkout is restored, the
   * task's verified episode ("delivered and accepted") no longer describes the project: it is invalidated with that
   * evidence, so it can never be retrieved as a precedent for code the project does not contain.
   */
  memory?: MemoryStore;
}
export class SimulatedProjectCrash extends Error {}

export type StepResult =
  | { status: "completed"; head: string; acceptance: boolean }
  | { status: "waiting"; nodeId: string; taskId: string; mode: Mode; reason: string }
  | { status: "blocked"; nodeId: string; reason: string };

export const projectDir = (id: string) => join(supervisorHome(), "projects", id);
export const nodeTaskId = (projectId: string, nodeId: string, attempt: number) => `t-${createHash("sha256").update(`${projectId}:${nodeId}:${attempt}`).digest("hex").slice(0, 14)}`;

const taskState = (id: string): TaskState | undefined => (existsSync(join(paths.task(id), "journal.jsonl")) ? Journal.peek(paths.task(id), reduce, emptyTask) : undefined);
const taskMode = (id: string) => taskState(id)?.mode;
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export class ProjectOrchestrator {
  private readonly d: OrchestratorDeps;
  constructor(d: OrchestratorDeps) { this.d = d; }

  journal(id: string): Journal<ProjectState> {
    const j = new Journal<ProjectState>(projectDir(id), reduceProject, emptyProject, 20, PROJECT_STATE_SCHEMA);
    j.load();
    return j;
  }

  /** Bind the spec (by digest) to its repository. The repository must already be on the dedicated integration branch. */
  async create(spec: ProjectSpec, repo: string): Promise<ProjectState> {
    validateSpec(spec);
    const j = this.journal(spec.id);
    if (j.state.id) {
      if (j.state.specDigest !== specDigest(spec)) throw new IntegrationRefused(`project ${spec.id} exists with a different spec (${j.state.specDigest?.slice(0, 12)}); a changed spec is a new project`);
      return j.state;
    }
    const { head, branch } = await checkIntegrationRepo(repo, { projectId: spec.id, branch: spec.repository.integrationBranch });
    j.append("project.created", { id: spec.id, spec, specDigest: specDigest(spec), repo, branch, head });
    j.snapshot();
    return j.state;
  }

  status(id: string): { id: string; head?: string; completed?: ProjectState["completed"]; nodes: { id: string; status: NodeStatus; attempt?: number; taskId?: string; mode?: Mode; commit?: string }[] } {
    const p = this.journal(id).state;
    if (!p.id) throw new Error(`unknown project ${id}`);
    const { order } = validateSpec(p.spec!);
    return {
      id, head: p.head, completed: p.completed,
      nodes: order.map((n) => { const a = p.nodes[n]?.attempts.at(-1); return { id: n, status: nodeStatus(p, n, taskMode), ...(a ? { attempt: a.attempt, taskId: a.taskId, mode: taskMode(a.taskId) } : {}), ...(p.nodes[n]?.integration?.commit ? { commit: p.nodes[n].integration!.commit } : {}) }; }),
    };
  }

  /** The engineer retries a failed node as a NEW task (the failed attempt and its task stay untouched). */
  retry(id: string, nodeId: string, reason: string): number {
    const j = this.journal(id);
    if (nodeStatus(j.state, nodeId, taskMode) !== "failed") throw new IntegrationRefused(`node ${nodeId} is not failed`);
    if (!reason.trim()) throw new IntegrationRefused("a reason is required");
    const attempt = (j.state.nodes[nodeId]?.attempts.at(-1)?.attempt ?? 0) + 1;
    j.append("node.retry", { nodeId, attempt, reason });
    j.snapshot();
    return attempt;
  }

  /**
   * Advance the project as far as it can go without the engineer: recover an interrupted integration, integrate
   * accepted nodes, drive the current node's task, start the next ready node. Returns what it waits for.
   */
  async step(id: string): Promise<StepResult> {
    const j = this.journal(id);
    if (!j.state.id) throw new Error(`unknown project ${id}`);
    const { order } = validateSpec(j.state.spec!);
    this.reconcileLearning(j); // finishes any reconciliation an interruption left undone
    for (let guard = 0; guard < 4 * order.length + 8; guard++) {
      const p = j.state;
      if (p.completed) return { status: "completed", head: p.completed.head, acceptance: p.completed.acceptance };
      const st = new Map(order.map((n) => [n, nodeStatus(p, n, taskMode)]));
      const first = (s: NodeStatus) => order.find((n) => st.get(n) === s);
      const integrating = first("integrating");
      if (integrating) { const r = await this.recover(j, integrating); if (r) return r; continue; }
      if (order.every((n) => st.get(n) === "integrated")) return this.complete(j);
      // A failed node blocks only its dependents: independent nodes continue; the project reports it once nothing else can move.
      const failed = first("failed");
      if (failed && !p.nodes[failed]?.failed) {
        const a = p.nodes[failed]?.attempts.at(-1);
        j.append("node.failed", { nodeId: failed, reason: `task ${a?.taskId} ended ${a ? taskMode(a.taskId) : "?"}` });
        j.snapshot();
        continue;
      }
      const awaiting = first("awaiting-integration");
      if (awaiting) { await this.integrate(j, awaiting); continue; }
      const running = first("in-progress");
      if (running) {
        const a = p.nodes[running].attempts.at(-1)!;
        if (!a.created) { await this.ensureTask(j, running, a.attempt, a.taskId); continue; }
        const before = taskMode(a.taskId);
        const s = before && ["AwaitingApproval", "ReadyForReview"].includes(before) ? { mode: before, modeReason: taskState(a.taskId)?.modeReason } : await this.d.engine.run(a.taskId);
        if (s.mode === "Done" || ["Cancelled", "HandedOver", "Failed"].includes(s.mode)) continue;
        const need = s.mode === "AwaitingApproval" ? "the engineer's plan approval" : s.mode === "ReadyForReview" ? "the engineer's acceptance of the exact artifact" : (s.modeReason ?? s.mode);
        return { status: "waiting", nodeId: running, taskId: a.taskId, mode: s.mode, reason: `node ${running} waits for ${need}` };
      }
      const ready = first("ready");
      if (ready) {
        const attempt = p.nodes[ready]?.nextAttempt ?? 1;
        const taskId = nodeTaskId(id, ready, attempt);
        j.append("node.task-requested", { nodeId: ready, attempt, taskId });
        j.snapshot();
        if (this.d.faults?.crashAfter === "task-requested") throw new SimulatedProjectCrash("simulated crash after node.task-requested");
        await this.ensureTask(j, ready, attempt, taskId);
        continue;
      }
      if (failed) return { status: "blocked", nodeId: failed, reason: `${p.nodes[failed]!.failed}. Its dependents are blocked; retry it with \`orchestrate retry ${id} ${failed} "<reason>"\`` };
      return { status: "blocked", nodeId: order.find((n) => st.get(n) !== "integrated") ?? "", reason: "no node can make progress" };
    }
    throw new Error("project step did not converge");
  }

  private async ensureTask(j: Journal<ProjectState>, nodeId: string, attempt: number, taskId: string): Promise<void> {
    const p = j.state;
    if (!taskState(taskId)) {
      const integrated = p.spec!.nodes.map((n) => n.id).filter((n) => p.nodes[n]?.integration?.state === "committed").map((n) => ({ nodeId: n, commit: p.nodes[n].integration!.commit!, files: p.nodes[n].integration!.files }));
      const prev = p.nodes[nodeId]?.attempts.find((a) => a.attempt === attempt - 1);
      const t = nodeTaskText(p.spec!, nodeId, integrated, attempt, prev ? { taskId: prev.taskId, reason: this.lastFailure(nodeId, j) ?? "it failed" } : undefined);
      await this.d.engine.createTask({ projectId: p.spec!.repository.projectId, id: taskId, ...t, ...(prev ? { retryOf: prev.taskId } : {}) });
    }
    j.append("node.task-created", { nodeId, attempt, taskId });
    j.snapshot();
  }

  /**
   * A task accepted on its own whose artifact the PROJECT refused (acceptance failure, boundary, inconsistency,
   * uncertain integration) is never evidence of successful engineering: its verified episode is invalidated, and the
   * task is recorded as rejected-at-integration, so usage counts never treat it as a success. Derived from the
   * project journal and idempotent, so an interruption anywhere is finished by the next step.
   */
  private reconcileLearning(j: Journal<ProjectState>): void {
    const mem = this.d.memory;
    if (!mem) return;
    const { entries } = Journal.readEntries(join(projectDir(j.state.id), "journal.jsonl"), { repair: false });
    const refused = new Map<string, string>();
    for (const e of entries) {
      const d = e.data as { state?: string; taskId?: string; detail?: string };
      if (e.type === "node.integration" && d.taskId && ["reverted", "refused", "uncertain"].includes(d.state ?? "")) refused.set(d.taskId, d.detail ?? d.state!);
      if (e.type === "node.integration" && d.taskId && d.state === "committed") refused.delete(d.taskId); // recovered: it is in the project
    }
    for (const [taskId, why] of refused) {
      const ep = mem.list({ status: ["active"] }).find((r) => r.key === `episode:${taskId}`);
      if (ep) mem.setStatus(ep.id, "invalidated", `project ${j.state.id}: the artifact of task ${taskId} was not integrated (${why.slice(0, 200)}); it is not part of the project and is never a precedent`);
      recordIntegrationRejection(mem, { taskId, projectId: j.state.id, reason: why });
    }
  }

  /** The most recent failure reason recorded for a node (a retry clears it from the state, never from the journal). */
  private lastFailure(nodeId: string, j: Journal<ProjectState>): string | undefined {
    const { entries } = Journal.readEntries(join(projectDir(j.state.id), "journal.jsonl"), { repair: false });
    const e = [...entries].reverse().find((x) => x.type === "node.failed" && (x.data as { nodeId: string }).nodeId === nodeId);
    return e ? (e.data as { reason: string }).reason : undefined;
  }

  private async integrate(j: Journal<ProjectState>, nodeId: string): Promise<void> {
    const p = j.state;
    const spec = p.spec!;
    const node = spec.nodes.find((n) => n.id === nodeId)!;
    const a = p.nodes[nodeId].attempts.at(-1)!;
    const s = taskState(a.taskId)!;
    const refuse = (detail: string, files: string[] = [], state: "refused" | "uncertain" = "refused") => {
      j.append("node.integration", { nodeId, state, taskId: a.taskId, artifactSha: s.delivery?.artifactSha ?? "", parent: p.head!, files, detail });
      j.append("node.failed", { nodeId, reason: `integration ${state}: ${detail}` });
      j.snapshot();
      this.reconcileLearning(j);
    };
    if (s.delivery?.state !== "applied" || !s.delivery.patchFile) return refuse(`task ${a.taskId} has no inspected delivery`);
    const { head } = await checkIntegrationRepo(p.repo!, { projectId: p.id, branch: p.branch! });
    if (head !== p.head) return refuse(`the integration branch moved outside the Supervisor (${p.head?.slice(0, 12)} → ${head.slice(0, 12)}); nothing was integrated`, [], "uncertain");
    if (s.workspace?.baseHead !== p.head) return refuse(`baseline inconsistency: node task started from ${s.workspace?.baseHead?.slice(0, 12)}, the project head is ${p.head?.slice(0, 12)}`);
    const patch = readFileSync(s.delivery.patchFile);
    if (createHash("sha256").update(patch).digest("hex") !== s.delivery.artifactSha) return refuse(`artifact ${s.delivery.patchFile} does not match the accepted sha ${s.delivery.artifactSha.slice(0, 12)}`);
    const files = patchPaths(patch.toString("utf8"));
    const changes = await workingChanges(p.repo!);
    if (!sameSet(files, changes)) return refuse(`the checkout holds changes other than the accepted artifact (artifact: ${files.join(", ")}; checkout: ${changes.join(", ")})`, files, "uncertain");
    const outside = files.filter((f) => !withinBoundary(f, node.paths));
    if (outside.length) return refuse(`changes outside node ${nodeId}'s boundary (${node.paths.join(", ")}): ${outside.join(", ")}`, files);
    const tmp = join(projectDir(p.id), "tmp");
    const trees = await candidateTrees(p.repo!, tmp, s.delivery.patchFile, files);
    if (trees.expected !== trees.actual) return refuse(`the checkout is not exactly the project head plus the accepted artifact (tree ${trees.actual.slice(0, 12)} ≠ ${trees.expected.slice(0, 12)})`, files, "uncertain");
    // Project-wide acceptance on exactly the candidate tree, before anything is committed.
    const implemented = new Set(spec.nodes.filter((n) => n.id === nodeId || p.nodes[n.id]?.integration?.state === "committed").flatMap((n) => n.requirements));
    const acc = await this.acceptance(p, trees.expected, `${nodeId}-a${a.attempt}`, implemented);
    j.append("node.acceptance", { nodeId, ...acc });
    if (!acc.passed) {
      const clean = await revertArtifact(p.repo!, s.delivery.patchFile);
      j.append("node.integration", { nodeId, state: clean ? "reverted" : "uncertain", taskId: a.taskId, artifactSha: s.delivery.artifactSha, parent: p.head!, tree: trees.expected, files, detail: clean ? "project acceptance failed; the checkout was restored to the project head (the artifact stays in the task's evidence)" : "project acceptance failed and the checkout could not be restored exactly" });
      j.append("node.failed", { nodeId, reason: `project acceptance failed: ${acc.detail}` });
      j.snapshot();
      this.reconcileLearning(j);
      return;
    }
    j.append("node.integration", { nodeId, state: "started", taskId: a.taskId, artifactSha: s.delivery.artifactSha, parent: p.head!, tree: trees.expected, files });
    j.snapshot();
    if (this.d.faults?.crashAfter === "integration-started") throw new SimulatedProjectCrash("simulated crash after integration started");
    await this.commit(j, nodeId);
  }

  private async commit(j: Journal<ProjectState>, nodeId: string): Promise<void> {
    const p = j.state;
    const integ = p.nodes[nodeId].integration!;
    const msg = `[${p.id}/${nodeId}] ${p.spec!.nodes.find((n) => n.id === nodeId)!.title}\n\nAccepted artifact ${integ.artifactSha} of task ${integ.taskId}.\nProject spec ${p.specDigest}.\nIntegrated by the Supervisor after project acceptance passed.\n`;
    const commit = await commitTree(p.repo!, integ.tree!, integ.parent, msg);
    await advanceBranch(p.repo!, p.branch!, commit, integ.parent);
    if (this.d.faults?.crashAfter === "branch-advanced") throw new SimulatedProjectCrash("simulated crash after the branch advanced");
    j.append("node.integration", { nodeId, ...integ, state: "committed", commit });
    j.snapshot();
  }

  /** An integration interrupted after `started`: inspect the branch, never guess. */
  private async recover(j: Journal<ProjectState>, nodeId: string): Promise<StepResult | undefined> {
    const p = j.state;
    const integ = p.nodes[nodeId].integration!;
    const head = await branchHead(p.repo!, p.branch!);
    if (head === integ.parent) {
      const trees = await candidateTrees(p.repo!, join(projectDir(p.id), "tmp"), taskState(integ.taskId)!.delivery!.patchFile, integ.files);
      if (trees.actual === integ.tree) { await this.commit(j, nodeId); return undefined; }
    } else {
      const info = await commitInfo(p.repo!, head);
      if (info.tree === integ.tree && sameSet(info.parents, [integ.parent])) {
        await git(p.repo!, ["reset", "-q"]);
        j.append("node.integration", { nodeId, ...integ, state: "committed", commit: head, detail: "recovered: the branch already held the integration commit" });
        j.snapshot();
        return undefined;
      }
    }
    j.append("node.integration", { nodeId, ...integ, state: "uncertain", detail: `interrupted integration: branch at ${head.slice(0, 12)}, expected ${integ.parent.slice(0, 12)} or a child with tree ${integ.tree?.slice(0, 12)}; nothing was changed` });
    j.append("node.failed", { nodeId, reason: "integration uncertain after an interruption; inspect the repository" });
    j.snapshot();
    return { status: "blocked", nodeId, reason: "integration uncertain after an interruption; inspect the repository" };
  }

  private async complete(j: Journal<ProjectState>): Promise<StepResult> {
    const p = j.state;
    const tree = (await commitInfo(p.repo!, p.head!)).tree;
    const acc = await this.acceptance(p, tree, "final", new Set(p.spec!.requirements.map((r) => r.id)));
    j.append("project.completed", { head: p.head!, acceptance: acc.passed });
    j.snapshot();
    return { status: "completed", head: p.head!, acceptance: acc.passed };
  }

  private async acceptance(p: ProjectState, tree: string, label: string, implemented: Set<string>): Promise<{ passed: boolean; detail: string; evidence?: string }> {
    const a = p.spec!.acceptance;
    if (!a?.verify.length) return { passed: true, detail: "no project acceptance suite declared" };
    const suites = a.suites.filter((su) => su.requirements.every((r) => implemented.has(r)));
    if (!suites.length) return { passed: true, detail: `no acceptance suite applies yet (implemented: ${[...implemented].sort().join(", ")})` };
    // The snapshot lives in the acceptance runner's private dir (never in the project dir, which workers cannot read).
    const snap = join(workerDirs(`acc-${createHash("sha256").update(p.id).digest("hex").slice(0, 10)}`).root, "snapshots", `${label}-${tree.slice(0, 12)}`);
    await exportTree(p.repo!, tree, snap);
    for (const su of suites) for (const [f, c] of Object.entries(su.files)) { mkdirSync(join(snap, f, ".."), { recursive: true }); writeFileSync(join(snap, f), c); }
    const log: string[] = [`suites: ${suites.map((su) => `${su.id} (${su.requirements.join(", ")})`).join("; ")}`];
    let passed = true;
    for (const c of a.verify) {
      const r = await this.d.acceptance.run(c.argv, snap, c.timeoutMs, c.env);
      const tests = c.reportsDir ? parseSurefire(join(snap, c.reportsDir)) : [];
      const failed = tests.filter((t) => t.status !== "passed" && t.status !== "skipped");
      log.push(`$ ${c.argv.join(" ")}\nexit=${r.code}${r.timedOut ? " (timed out)" : ""}; ${tests.length} test(s), ${failed.length} failed${failed.length ? `: ${failed.map((t) => `${t.className}.${t.name}`).join(", ")}` : ""}\n${redact(r.output).slice(-4000)}`);
      if (r.code !== 0 || r.timedOut || failed.length || (c.reportsDir && !tests.length)) { passed = false; break; }
    }
    const evidence = join(projectDir(p.id), "evidence", `acceptance-${label}-${tree.slice(0, 12)}.log`);
    atomicWrite(evidence, `${nowIso()}\n${log.join("\n\n")}\n`);
    const summary = [log[0], ...log.slice(1).map((l) => l.split("\n")[1])].join("; ");
    return { passed, detail: summary.slice(0, 600), evidence };
  }
}
