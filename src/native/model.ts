import { findSecret } from "../util/misc.ts";
export const KINDS = ["semantic", "episodic", "procedural"] as const;
export const STATUSES = ["candidate", "accepted", "rejected", "superseded", "invalidated"] as const;
export const ORIGINS = ["human", "outcome", "consolidated", "observed"] as const;
export type Kind = typeof KINDS[number];
export type Status = typeof STATUSES[number];
export type Origin = typeof ORIGINS[number];
export type Scope = "folder" | "user";
export interface Entry {
  id: string; text: string; evidence: string; status: Status; created: string; decided?: string;
  kind: Kind; scope: Scope; origin?: Origin; key?: string; tags: string[]; priority: "normal" | "important";
  expiresAt?: string; supersedes?: string; supersededBy?: string; reason?: string;
  support: { evidence: string; at: string; sessionId?: string }[];
  feedback: { outcome: "useful" | "unhelpful" | "contradicted"; evidence: string; at: string }[];
}
export interface Session {
  id: string; revision: number; title: string; summary: string; nextSteps: string[];
  updated: string; status: "active" | "completed"; outcome?: "success" | "failure" | "partial";
  completionHash?: string; candidateIds?: string[];
}
export interface Document { version: 2; folder: string; entries: Entry[]; sessions: Session[] }
export interface ProposalOptions {
  kind?: Kind; scope?: Scope; key?: string; tags?: string[]; priority?: "normal" | "important";
  expiresAt?: string; supersedes?: string; sessionId?: string;
}
export function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${label} must contain 1–${max} characters`);
  if (findSecret(value)) throw new Error(`${label} must not contain credentials`);
  return value.trim();
}
export const normalized = (s: string) => s.normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
export function proposalOptions(value: ProposalOptions = {}): ProposalOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid proposal options");
  if (value.kind !== undefined && !KINDS.includes(value.kind)) throw new Error("invalid memory kind");
  if (value.scope !== undefined && !["folder", "user"].includes(value.scope)) throw new Error("invalid memory scope");
  if (value.priority !== undefined && !["normal", "important"].includes(value.priority)) throw new Error("invalid priority");
  const result = { ...value };
  if (value.key !== undefined) result.key = normalized(text(value.key, "subject key", 120));
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > 12) throw new Error("supply at most 12 tags");
    result.tags = [...new Set(value.tags.map(tag => normalized(text(tag, "tag", 48))))].sort();
  }
  if (value.expiresAt !== undefined) {
    if (typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) throw new Error("invalid expiration date");
    result.expiresAt = new Date(value.expiresAt).toISOString();
  }
  if (value.supersedes !== undefined) result.supersedes = text(value.supersedes, "superseded id", 100);
  if (value.sessionId !== undefined) result.sessionId = text(value.sessionId, "session id", 100);
  return result;
}
