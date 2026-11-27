// Project orchestration O2 (Stage 4a): the durable PROJECT JOURNAL and its pure reducer. One append-only, CRC-checked
// journal per project ($SUPERVISOR_HOME/projects/<id>/), the same Journal class as tasks. The project journal never
// duplicates task state: a node's progress is DERIVED from its task's own journal (nodeStatus), so the two can never
// disagree. Only what the project itself decides is recorded here: which task runs which node, integrations,
// acceptance results, retries.
import type { JournalEntry } from "../journal.ts";
import type { ProjectSpec } from "./spec.ts";
import type { Mode } from "../state.ts";

export const PROJECT_STATE_SCHEMA = "1";

export interface Attempt { attempt: number; taskId: string; created: boolean }
export interface Integration {
  state: "started" | "committed" | "refused" | "reverted" | "uncertain";
  taskId: string; artifactSha: string; parent: string; tree?: string; commit?: string; files: string[]; detail?: string;
}
export interface NodeRecord { attempts: Attempt[]; integration?: Integration; acceptance?: { passed: boolean; detail: string; evidence?: string }; failed?: string; nextAttempt?: number }
export interface ProjectState {
  id: string; spec?: ProjectSpec; specDigest?: string; repo?: string; branch?: string;
  /** The integration branch head the project last recorded (every node starts from it). */
  head?: string;
  nodes: Record<string, NodeRecord>;
  completed?: { head: string; acceptance: boolean };
}

export type ProjectEvent =
  | { type: "project.created"; data: { id: string; spec: ProjectSpec; specDigest: string; repo: string; branch: string; head: string } }
  | { type: "node.task-requested"; data: { nodeId: string; attempt: number; taskId: string } }
  | { type: "node.task-created"; data: { nodeId: string; attempt: number; taskId: string } }
  | { type: "node.integration"; data: { nodeId: string } & Integration }
  | { type: "node.acceptance"; data: { nodeId: string; passed: boolean; detail: string; evidence?: string } }
  | { type: "node.failed"; data: { nodeId: string; reason: string } }
  | { type: "node.retry"; data: { nodeId: string; attempt: number; reason: string } }
  | { type: "project.completed"; data: { head: string; acceptance: boolean } };

export const emptyProject = (): ProjectState => ({ id: "", nodes: {} });

export function reduceProject(s: ProjectState, e: JournalEntry): ProjectState {
  const ev = e as unknown as ProjectEvent;
  const node = (id: string): NodeRecord => s.nodes[id] ?? { attempts: [] };
  const set = (id: string, r: NodeRecord): ProjectState => ({ ...s, nodes: { ...s.nodes, [id]: r } });
  switch (ev.type) {
    case "project.created": return { ...s, id: ev.data.id, spec: ev.data.spec, specDigest: ev.data.specDigest, repo: ev.data.repo, branch: ev.data.branch, head: ev.data.head };
    case "node.task-requested": { const n = node(ev.data.nodeId); return set(ev.data.nodeId, { ...n, attempts: [...n.attempts.filter((a) => a.attempt !== ev.data.attempt), { attempt: ev.data.attempt, taskId: ev.data.taskId, created: false }] }); }
    case "node.task-created": { const n = node(ev.data.nodeId); return set(ev.data.nodeId, { ...n, attempts: n.attempts.map((a) => (a.attempt === ev.data.attempt ? { ...a, created: true } : a)) }); }
    case "node.integration": {
      const { nodeId, ...integ } = ev.data;
      const next = set(nodeId, { ...node(nodeId), integration: integ });
      return integ.state === "committed" && integ.commit ? { ...next, head: integ.commit } : next;
    }
    case "node.acceptance": return set(ev.data.nodeId, { ...node(ev.data.nodeId), acceptance: { passed: ev.data.passed, detail: ev.data.detail, ...(ev.data.evidence ? { evidence: ev.data.evidence } : {}) } });
    case "node.failed": return set(ev.data.nodeId, { ...node(ev.data.nodeId), failed: ev.data.reason });
    // A retry starts a clean attempt: the failed attempt's task, integration record and acceptance stay in the journal.
    case "node.retry": { const n = node(ev.data.nodeId); return set(ev.data.nodeId, { attempts: n.attempts, nextAttempt: ev.data.attempt }); }
    case "project.completed": return { ...s, completed: ev.data };
  }
  return s;
}

export type NodeStatus = "pending" | "ready" | "in-progress" | "awaiting-integration" | "integrating" | "integrated" | "failed" | "blocked";

/** Derived status. `taskMode` reads the node task's OWN journal (never a copy). */
export function nodeStatus(p: ProjectState, nodeId: string, taskMode: (taskId: string) => Mode | undefined): NodeStatus {
  const spec = p.spec!;
  const n = p.nodes[nodeId] ?? { attempts: [] };
  if (n.integration?.state === "committed") return "integrated";
  if (n.failed) return "failed";
  if (n.integration?.state === "started") return "integrating";
  const deps = spec.nodes.find((x) => x.id === nodeId)!.dependsOn;
  if (deps.some((d) => ["failed", "blocked"].includes(nodeStatus(p, d, taskMode)))) return "blocked";
  if (!deps.every((d) => p.nodes[d]?.integration?.state === "committed")) return "pending";
  const cur = n.attempts.at(-1);
  if (!cur || (n.nextAttempt !== undefined && n.nextAttempt > cur.attempt)) return "ready";
  const mode = cur.created ? taskMode(cur.taskId) : undefined;
  if (mode === "Done") return "awaiting-integration";
  if (mode && ["Cancelled", "HandedOver", "Failed"].includes(mode)) return "failed";
  return "in-progress";
}
