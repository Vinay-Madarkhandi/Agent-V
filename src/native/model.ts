import { findSecret } from "../util/misc.ts";

export const KINDS = ["semantic", "episodic", "procedural"] as const;
export const CATEGORIES = ["fact", "preference", "decision", "correction", "procedure", "episode", "constraint"] as const;
export const STATUSES = ["candidate", "accepted", "rejected", "superseded", "invalidated"] as const;
export const ORIGINS = ["human", "outcome", "consolidated", "observed"] as const;
export const AUTHORITIES = ["human-stated", "human-confirmed", "outcome-verified", "consolidated", "agent-claimed"] as const;
export const EDGE_RELATIONS = [
  "about",
  "applies_to_file",
  "derived_from_session",
  "supersedes",
  "contradicts",
  "depends_on",
  "related_to",
] as const;

export type Kind = typeof KINDS[number];
export type Category = typeof CATEGORIES[number];
export type Status = typeof STATUSES[number];
export type Origin = typeof ORIGINS[number];
export type Authority = typeof AUTHORITIES[number];
export type EdgeRelation = typeof EDGE_RELATIONS[number];
export type Scope = "folder" | "user";

export interface ProposalEvaluation {
  decision: "stored" | "consolidated" | "contradiction_flagged";
  score: number;
  flags: string[];
  needsHumanReview: boolean;
  contradicts?: string[];
  reason: string;
}

export interface Entry {
  id: string;
  text: string;
  evidence: string;
  status: Status;
  created: string;
  decided?: string;
  kind: Kind;
  category?: Category;
  authority?: Authority;
  scope: Scope;
  origin?: Origin;
  key?: string;
  tags: string[];
  priority: "normal" | "important";
  appliesWhen?: string;
  notWhen?: string;
  files?: string[];
  fileDigests?: Record<string, string>;
  expiresAt?: string;
  supersedes?: string;
  supersededBy?: string;
  contradicts?: string[];
  dependsOn?: string[];
  reason?: string;
  evaluation?: ProposalEvaluation;
  support: { evidence: string; at: string; sessionId?: string }[];
  feedback: { outcome: "useful" | "unhelpful" | "contradicted"; evidence: string; at: string }[];
  recall?: { count: number; last: string };
}

export const HANDOFF_ROLES = ["builder", "verifier", "reviewer", "synthesizer", "planner"] as const;
export type HandoffRole = typeof HANDOFF_ROLES[number];

export interface SessionHandoff {
  fromAgent?: string;
  toAgent?: string;
  role?: HandoffRole;
  lane?: string;
  goal?: string;
  warnings?: string[];
  touchedFiles?: string[];
}

export interface Session {
  id: string;
  revision: number;
  title: string;
  summary: string;
  nextSteps: string[];
  updated: string;
  status: "active" | "completed";
  outcome?: "success" | "failure" | "partial";
  completionHash?: string;
  candidateIds?: string[];
  handoff?: SessionHandoff;
}

export interface Career {
  since: string;
  sessions: number;
  success: number;
  partial: number;
  failure: number;
  folders: string[];
}

export interface DocumentMeta {
  lastDream?: string;
  career?: Career;
}

export interface Document {
  version: 2;
  folder: string;
  entries: Entry[];
  sessions: Session[];
  meta?: DocumentMeta;
}

export interface ProposalOptions {
  kind?: Kind;
  category?: Category;
  scope?: Scope;
  key?: string;
  tags?: string[];
  priority?: "normal" | "important";
  appliesWhen?: string;
  notWhen?: string;
  files?: string[];
  expiresAt?: string;
  supersedes?: string;
  dependsOn?: string[];
  sessionId?: string;
  allowProjectTerms?: boolean;
}

export function defaultCategory(kind: Kind): Category {
  if (kind === "episodic") return "episode";
  if (kind === "procedural") return "procedure";
  return "fact";
}

export function defaultAuthority(entry: Pick<Entry, "status" | "origin" | "authority">): Authority {
  if (entry.authority) return entry.authority;
  if (entry.status === "accepted") {
    if (entry.origin === "human") return "human-confirmed";
    if (entry.origin === "outcome") return "outcome-verified";
    if (entry.origin === "consolidated") return "consolidated";
    return "human-confirmed";
  }
  return "agent-claimed";
}

export function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${label} must contain 1–${max} characters`);
  if (findSecret(value)) throw new Error(`${label} must not contain credentials`);
  return value.trim();
}

export const normalized = (s: string) => s.normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
const STOP_WORDS = new Set("a an and are as at be by for from in is it of on or that the this to use with".split(" "));
export const tokens = (s: string): string[] =>
  (s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(t => !STOP_WORDS.has(t));

export function normalizeFiles(files: unknown): string[] | undefined {
  if (files === undefined) return undefined;
  if (!Array.isArray(files) || files.length > 20) throw new Error("supply at most 20 file paths");
  const out = [...new Set(files.map(f => text(f, "file path", 300).replace(/\\/g, "/").replace(/^\.\//, "")))];
  return out.length ? out : undefined;
}

export function proposalOptions(value: ProposalOptions = {}): ProposalOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid proposal options");
  if (value.kind !== undefined && !KINDS.includes(value.kind)) throw new Error("invalid memory kind");
  if (value.category !== undefined && !CATEGORIES.includes(value.category)) throw new Error("invalid memory category");
  if (value.scope !== undefined && !["folder", "user"].includes(value.scope)) throw new Error("invalid memory scope");
  if (value.priority !== undefined && !["normal", "important"].includes(value.priority)) throw new Error("invalid priority");
  const result = { ...value };
  if (value.key !== undefined) result.key = normalized(text(value.key, "subject key", 120));
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > 12) throw new Error("supply at most 12 tags");
    result.tags = [...new Set(value.tags.map(tag => normalized(text(tag, "tag", 48))))].sort();
  }
  if (value.appliesWhen !== undefined) result.appliesWhen = text(value.appliesWhen, "appliesWhen", 300);
  if (value.notWhen !== undefined) result.notWhen = text(value.notWhen, "notWhen", 300);
  if (value.files !== undefined) result.files = normalizeFiles(value.files);
  if (value.expiresAt !== undefined) {
    if (typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) throw new Error("invalid expiration date");
    result.expiresAt = new Date(value.expiresAt).toISOString();
  }
  if (value.supersedes !== undefined) result.supersedes = text(value.supersedes, "superseded id", 100);
  if (value.dependsOn !== undefined) {
    if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 12) throw new Error("supply at most 12 dependency ids");
    const deps = [...new Set(value.dependsOn.map(id => text(id, "dependency id", 100)))];
    result.dependsOn = deps.length ? deps : undefined;
  }
  if (value.sessionId !== undefined) result.sessionId = text(value.sessionId, "session id", 100);
  if (value.allowProjectTerms !== undefined && typeof value.allowProjectTerms !== "boolean") throw new Error("invalid allowProjectTerms");
  return result;
}
