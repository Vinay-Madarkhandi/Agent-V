// Project orchestration O1 (Stage 4a): the project specification, pure.
//
// A project is a set of NODES, each an ordinary Supervisor task, ordered by a dependency graph. The spec binds:
//   requirements   project-level requirements (PR1, PR2, ...): every one is covered by at least one node;
//   constraints    architectural constraints (AC-...) that every node task receives as task constraints;
//   nodes          title, description, the requirements it implements, its dependencies and its BOUNDARY (the
//                  paths it may change; integration refuses anything outside it);
//   acceptance     the project-wide acceptance SUITES (files overlaid on the integrated candidate, never shown to
//                  workers), each naming the project requirements it checks, and the command that runs them. Before a
//                  node is integrated, every suite whose requirements are all implemented by the integrated nodes plus
//                  this one must pass (earlier suites keep running, so a later node's regression is caught); at
//                  completion every suite runs;
//   repository     the ProjectConfig the node tasks run in, and the dedicated integration branch;
//   skeleton       greenfield files for a NEW disposable repository.
// The spec is bound by digest: the project journal records it once, and a changed spec is a different project.
import { createHash } from "node:crypto";
import type { VerifyCommand } from "../config.ts";

export interface ProjectSpec {
  version: 1;
  id: string;
  title: string;
  description: string;
  language: "java";
  requirements: { id: string; text: string }[];
  constraints: { id: string; text: string }[];
  nodes: NodeSpec[];
  acceptance?: { suites: { id: string; requirements: string[]; files: Record<string, string> }[]; verify: VerifyCommand[] };
  repository: { projectId: string; integrationBranch: string };
  skeleton?: Record<string, string>;
}

export interface NodeSpec {
  id: string;
  title: string;
  description: string;
  requirements: string[];
  dependsOn: string[];
  /** Paths (globs: `**` any depth, `*` within one segment) the node may create, modify or delete. */
  paths: string[];
}

export class SpecInvalid extends Error {}

const ID = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
export const INTEGRATION_PREFIX = "supervisor/integration/";

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const specDigest = (s: ProjectSpec): string => createHash("sha256").update(canonicalJson(s)).digest("hex");

const safeRel = (p: string) => !!p && !p.startsWith("/") && !p.split("/").includes("..") && !p.startsWith(".git/") && p !== ".git";

/** Validates the spec and returns the nodes in a deterministic dependency order (spec order breaks ties). */
export function validateSpec(s: ProjectSpec): { order: string[] } {
  const errs: string[] = [];
  if (s.version !== 1) errs.push("version must be 1");
  if (!ID.test(s.id ?? "")) errs.push(`invalid project id ${s.id}`);
  if (s.language !== "java") errs.push("only java projects are supported in v1");
  if (!s.repository?.projectId) errs.push("repository.projectId is required");
  const branch = s.repository?.integrationBranch ?? "";
  if (!branch.startsWith(INTEGRATION_PREFIX) || !/^[A-Za-z0-9/_.-]+$/.test(branch) || branch.includes("..")) errs.push(`integration branch must be a dedicated ${INTEGRATION_PREFIX}<name> branch (got ${branch || "none"})`);
  const dup = (xs: string[], what: string) => { const seen = new Set<string>(); for (const x of xs) { if (seen.has(x)) errs.push(`duplicate ${what} ${x}`); seen.add(x); } };
  dup((s.requirements ?? []).map((r) => r.id), "requirement");
  dup((s.constraints ?? []).map((c) => c.id), "constraint");
  dup((s.nodes ?? []).map((n) => n.id), "node");
  const reqs = new Set((s.requirements ?? []).map((r) => r.id));
  const nodes = new Map((s.nodes ?? []).map((n) => [n.id, n]));
  if (!nodes.size) errs.push("a project needs at least one node");
  for (const n of s.nodes ?? []) {
    if (!ID.test(n.id)) errs.push(`invalid node id ${n.id}`);
    if (!n.title?.trim() || !n.description?.trim()) errs.push(`node ${n.id} needs a title and a description`);
    if (!n.requirements?.length) errs.push(`node ${n.id} implements no requirement`);
    for (const r of n.requirements ?? []) if (!reqs.has(r)) errs.push(`node ${n.id} names unknown requirement ${r}`);
    for (const d of n.dependsOn ?? []) if (!nodes.has(d)) errs.push(`node ${n.id} depends on unknown node ${d}`);
    if (!n.paths?.length) errs.push(`node ${n.id} declares no boundary (paths)`);
    for (const p of n.paths ?? []) if (!safeRel(p)) errs.push(`node ${n.id} boundary ${p} is not a safe relative path`);
  }
  for (const r of s.requirements ?? []) if (!(s.nodes ?? []).some((n) => n.requirements?.includes(r.id))) errs.push(`requirement ${r.id} is not covered by any node`);
  for (const su of s.acceptance?.suites ?? []) {
    if (!su.requirements?.length) errs.push(`acceptance suite ${su.id} names no requirement`);
    for (const r of su.requirements ?? []) if (!reqs.has(r)) errs.push(`acceptance suite ${su.id} names unknown requirement ${r}`);
    for (const f of Object.keys(su.files ?? {})) if (!safeRel(f)) errs.push(`acceptance file ${f} is not a safe relative path`);
  }
  dup((s.acceptance?.suites ?? []).map((x) => x.id), "acceptance suite");
  for (const f of Object.keys(s.skeleton ?? {})) if (!safeRel(f)) errs.push(`skeleton file ${f} is not a safe relative path`);
  // Kahn's algorithm; ties broken by spec order, so the schedule is deterministic.
  const indeg = new Map([...nodes.keys()].map((k) => [k, 0]));
  for (const n of nodes.values()) for (const d of n.dependsOn ?? []) if (nodes.has(d)) indeg.set(n.id, (indeg.get(n.id) ?? 0) + 1);
  const order: string[] = [];
  const specOrder = [...nodes.keys()];
  const ready = specOrder.filter((k) => indeg.get(k) === 0);
  while (ready.length) {
    const k = ready.shift()!;
    order.push(k);
    for (const m of specOrder) if (nodes.get(m)!.dependsOn?.includes(k)) { indeg.set(m, indeg.get(m)! - 1); if (indeg.get(m) === 0) { ready.push(m); ready.sort((a, b) => specOrder.indexOf(a) - specOrder.indexOf(b)); } }
  }
  if (order.length !== nodes.size && !errs.length) errs.push(`dependency cycle among ${specOrder.filter((k) => !order.includes(k)).join(", ")}`);
  if (errs.length) throw new SpecInvalid(`invalid project spec: ${errs.join("; ")}`);
  return { order };
}

export function globToRegExp(g: string): RegExp {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*" && g[i + 1] === "*") { re += g[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += g[i + 2] === "/" ? 2 : 1; }
    else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
export const withinBoundary = (path: string, globs: string[]) => globs.some((g) => globToRegExp(g).test(path));

/** Everything a node task is told about the project (deterministic text; the Reasoner plans from it). */
export function nodeTaskText(s: ProjectSpec, nodeId: string, integrated: { nodeId: string; commit: string; files: string[] }[], attempt = 1, previous?: { taskId: string; reason: string }): { title: string; description: string; constraints: string[] } {
  const n = s.nodes.find((x) => x.id === nodeId)!;
  const reqs = s.requirements.filter((r) => n.requirements.includes(r.id));
  const history = integrated.map((i) => `${i.nodeId} (${s.nodes.find((x) => x.id === i.nodeId)?.title ?? ""}) at ${i.commit.slice(0, 12)}: ${i.files.slice(0, 20).join(", ")}${i.files.length > 20 ? ", …" : ""}`);
  return {
    title: `[${s.id}/${n.id}] ${n.title}`,
    description: [
      n.description.trim(),
      `Project requirements this node implements: ${reqs.map((r) => `${r.id}: ${r.text}`).join(" ")}`,
      history.length ? `Already integrated in this project (build on it; do not re-implement it): ${history.join("; ")}.` : "This is the first node of a new project.",
    ].join("\n\n"),
    constraints: [
      ...s.constraints.map((c) => `${c.id} (architecture): ${c.text}`),
      `Node boundary: change only files matching ${n.paths.join(", ")}. Integration into the project refuses any other change.`,
      `Project node ${n.id} of ${s.id}, attempt ${attempt}; the project-wide acceptance suite runs before this node is integrated.`,
      ...(previous ? [`Attempt ${attempt - 1} (task ${previous.taskId}) was not integrated: ${previous.reason}`] : []),
    ],
  };
}
