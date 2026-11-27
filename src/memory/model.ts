// Memory model (Phase 4): scopes, categories and authority. Pure.
//
// Scopes, most general to most specific (retrieval prefers the more specific one on conflict):
//   user                  personal (the engineer, across everything)
//   profession:<id>       professional / technology knowledge (e.g. java-backend, applied-ai)
//   org:<id>              one organization; never visible to another organization's tasks
//   project:<id>          one repository
//   task:<id>             one task (working memory that must not leak to other tasks)
// Nothing is ever promoted to a wider scope automatically: widening is an explicit engineer action.
//
// Authority decides what may BIND the Reasoner:
//   user-stated / user-confirmed  the engineer said or approved it          → rules/defaults bind
//   verified                      established by Supervisor evidence        → knowledge or precedent, never a rule
//   inferred                      derived deterministically, not approved   → knowledge, never a rule
//   agent-claimed                 a model said it                           → candidate only, never active on its own
import type { MemoryKind, MemoryRecord } from "../memory.ts";

export type MemoryCategory = "preference" | "correction" | "decision" | "procedural" | "semantic" | "episodic" | "operational";

const CATEGORY: Record<MemoryKind, MemoryCategory> = {
  preference: "preference", correction: "correction", decision: "decision", architecture: "decision",
  procedure: "procedural", convention: "procedural", policy: "procedural",
  domain: "semantic", lesson: "semantic", semantic: "semantic",
  episode: "episodic", operational: "operational",
};
export const categoryOf = (k: MemoryKind): MemoryCategory => CATEGORY[k] ?? "semantic";

export const SCOPE_SPECIFICITY = (scope: string): number =>
  scope === "user" ? 1 : scope.startsWith("profession:") ? 2 : scope.startsWith("org:") ? 3 : scope.startsWith("project:") ? 4 : scope.startsWith("task:") ? 5 : 0;

const USER_AUTHORITY = ["user-stated", "user-confirmed"];
/** A record the Reasoner must apply or explicitly justify not applying. */
export const isBinding = (r: Pick<MemoryRecord, "status" | "generality" | "authority">): boolean =>
  r.status === "active" && r.generality !== "case" && USER_AUTHORITY.includes(r.authority);

/** Display label: what the record IS, so historical or inferred content is never presented as a rule. */
export function roleOf(r: MemoryRecord): "RULE" | "DEFAULT" | "PRECEDENT" | "KNOWLEDGE" {
  if (isBinding(r)) return r.generality === "rule" ? "RULE" : "DEFAULT";
  if (r.generality === "case" || r.kind === "episode") return "PRECEDENT";
  return "KNOWLEDGE";
}
