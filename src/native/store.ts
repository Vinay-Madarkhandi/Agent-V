import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, readJson, writeJson } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { syncDatabase } from "./db.ts";
import { checkProposalAdmission } from "./guardrails.ts";
import {
  AUTHORITIES, CATEGORIES, KINDS, ORIGINS, STATUSES, defaultAuthority, defaultCategory, normalized,
  type Document, type Entry, type ProposalOptions, type Scope, type Session,
} from "./model.ts";

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const optional = (v: unknown) => v === undefined || typeof v === "string";

const validEntry = (e: unknown, scope: Scope): e is Entry => object(e) && typeof e.id === "string" &&
  typeof e.text === "string" && typeof e.evidence === "string" && STATUSES.includes(e.status as never) && date(e.created) &&
  e.scope === scope && KINDS.includes(e.kind as never) &&
  (e.category === undefined || CATEGORIES.includes(e.category as never)) &&
  (e.authority === undefined || AUTHORITIES.includes(e.authority as never)) &&
  (e.origin === undefined || ORIGINS.includes(e.origin as never)) &&
  strings(e.tags) && ["normal", "important"].includes(e.priority as string) &&
  optional(e.key) && optional(e.appliesWhen) && optional(e.notWhen) &&
  (e.files === undefined || strings(e.files)) &&
  optional(e.supersedes) && optional(e.supersededBy) &&
  (e.contradicts === undefined || strings(e.contradicts)) &&
  (e.dependsOn === undefined || strings(e.dependsOn)) &&
  optional(e.reason) &&
  (e.expiresAt === undefined || date(e.expiresAt)) && (e.decided === undefined || date(e.decided)) &&
  Array.isArray(e.support) && e.support.every(s => object(s) && typeof s.evidence === "string" && date(s.at) && optional(s.sessionId)) &&
  Array.isArray(e.feedback) && e.feedback.every(f => object(f) && ["useful", "unhelpful", "contradicted"].includes(f.outcome as string) && typeof f.evidence === "string" && date(f.at));

const validSession = (s: unknown): s is Session => object(s) && typeof s.id === "string" && Number.isSafeInteger(s.revision) &&
  Number(s.revision) > 0 && typeof s.title === "string" && typeof s.summary === "string" && strings(s.nextSteps) &&
  date(s.updated) && ["active", "completed"].includes(s.status as string) && optional(s.completionHash) &&
  (s.outcome === undefined || ["success", "failure", "partial"].includes(s.outcome as string)) && (s.candidateIds === undefined || strings(s.candidateIds)) &&
  (s.handoff === undefined || (object(s.handoff) && optional(s.handoff.fromAgent) && optional(s.handoff.toAgent) && optional(s.handoff.goal) &&
    (s.handoff.warnings === undefined || strings(s.handoff.warnings)) && (s.handoff.touchedFiles === undefined || strings(s.handoff.touchedFiles))));

function renderEntryLine(e: Entry): string {
  const category = e.category ?? defaultCategory(e.kind);
  const authority = defaultAuthority(e);
  const meta = [
    `${e.kind}/${category}`,
    authority,
    e.priority === "important" ? "important" : undefined,
    e.origin ?? "observed",
    e.key ? `key=${e.key}` : undefined,
    e.tags.length ? `tags=${e.tags.join(",")}` : undefined,
    e.contradicts?.length ? `contradicts=${e.contradicts.length}` : undefined,
  ].filter(Boolean).join(" · ");
  const line = e.text.replace(/\r?\n/g, " ");
  const evidence = e.evidence.replace(/\r?\n/g, " ");
  return `- **${line}** (\`${e.id}\`, ${meta})\n  - Evidence: ${evidence} (support: ${e.support.length})`;
}

export function renderMarkdown(data: Document, scope: Scope): string {
  const accepted = data.entries.filter(e => e.status === "accepted");
  const candidates = data.entries.filter(e => e.status === "candidate");
  const sessions = data.sessions.slice().sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 10);
  const lines = [
    `# Agent V Memory (${scope})`,
    "",
    `- Target: \`${data.folder}\``,
    `- Updated: ${new Date().toISOString()}`,
    `- Accepted: ${accepted.length} · Candidates: ${candidates.length} · Sessions: ${data.sessions.length}`,
    "",
    "## Active Knowledge",
    "",
    ...(accepted.length ? accepted.map(renderEntryLine) : ["_No accepted knowledge yet._"]),
    "",
    "## Pending Observations",
    "",
    ...(candidates.length ? candidates.map(renderEntryLine) : ["_No pending candidates._"]),
    "",
    "## Recent Sessions",
    "",
    ...(sessions.length ? sessions.map(s => `- **${s.title}** (\`${s.id}\`, ${s.status}${s.outcome ? `, ${s.outcome}` : ""}) — ${s.summary.replace(/\r?\n/g, " ")}${s.nextSteps.length ? ` | Next: ${s.nextSteps.join("; ")}` : ""}`) : ["_No recorded sessions._"]),
    "",
  ];
  return lines.join("\n");
}

export class NativeStore {
  readonly directory: string;
  readonly identity: string;
  readonly scope: Scope;
  constructor(directory: string, identity: string, scope: Scope) {
    this.directory = directory;
    this.identity = identity;
    this.scope = scope;
  }
  exists(): boolean {
    return existsSync(join(this.directory, "native-memory.json"));
  }
  read(): Document {
    const raw = readJson<unknown>(join(this.directory, "native-memory.json"));
    if (raw === undefined) return { version: 2, folder: this.identity, entries: [], sessions: [] };
    if (!object(raw) || raw.folder !== this.identity || !Array.isArray(raw.entries)) throw new Error("unrecognized memory format or folder mismatch");
    let data: unknown = raw;
    if (raw.version === 1) {
      // Migration is persisted only by a successful atomic mutation, never by reading.
      if (!raw.entries.every(e => object(e) && typeof e.id === "string" && typeof e.text === "string" && typeof e.evidence === "string" &&
          ["candidate", "accepted", "rejected"].includes(e.status as string) && date(e.created))) throw new Error("unrecognized memory format");
      data = {
        ...raw,
        version: 2,
        sessions: [],
        entries: raw.entries.map(e => ({
          ...e,
          kind: "semantic",
          category: "fact",
          authority: e.status === "accepted" ? "human-confirmed" : "agent-claimed",
          scope: this.scope,
          origin: e.status === "accepted" ? "human" : "observed",
          tags: [],
          priority: "normal",
          support: [{ evidence: e.evidence, at: e.created }],
          feedback: [],
        })),
      };
    }
    if (!object(data) || data.version !== 2 || !Array.isArray(data.entries) || !data.entries.every(e => validEntry(e, this.scope)) ||
        !Array.isArray(data.sessions) || !data.sessions.every(validSession) ||
        new Set(data.entries.map(e => e.id)).size !== data.entries.length || new Set(data.sessions.map(s => s.id)).size !== data.sessions.length) {
      throw new Error("unrecognized memory format");
    }
    return data as unknown as Document;
  }
  update<T>(fn: (data: Document) => T): T {
    return withFileLock(join(this.directory, "native-memory.lock"), "update native memory", () => {
      const data = this.read(), result = fn(data);
      writeJson(join(this.directory, "native-memory.json"), data);
      atomicWrite(join(this.directory, "MEMORY.md"), renderMarkdown(data, this.scope));
      syncDatabase(this.directory, data);
      return result;
    });
  }
  proposeInto(data: Document, content: string, evidence: string, options: ProposalOptions): Entry {
    const kind = options.kind ?? "semantic", now = new Date().toISOString();
    const category = options.category ?? defaultCategory(kind);
    const previous = data.entries.find(e => normalized(e.text) === normalized(content) && e.kind === kind &&
      e.key === options.key && e.supersedes === options.supersedes && e.expiresAt === options.expiresAt &&
      e.priority === (options.priority ?? "normal") && JSON.stringify(e.tags) === JSON.stringify(options.tags ?? []));
    if (previous) {
      if (!["rejected", "invalidated", "superseded"].includes(previous.status) &&
          !previous.support.some(s => normalized(s.evidence) === normalized(evidence) && s.sessionId === options.sessionId)) {
        previous.support.push({ evidence, at: now, ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
      }
      if (options.files?.length) previous.files = [...new Set([...(previous.files ?? []), ...options.files])];
      if (options.dependsOn?.length) previous.dependsOn = [...new Set([...(previous.dependsOn ?? []), ...options.dependsOn])];
      previous.evaluation = {
        decision: "consolidated",
        score: previous.evaluation?.score ?? 0.8,
        flags: previous.evaluation?.flags ?? [],
        needsHumanReview: previous.evaluation?.needsHumanReview ?? false,
        reason: "Consolidated evidence onto existing memory instead of creating a duplicate.",
      };
      return previous;
    }

    if (options.supersedes) {
      const target = data.entries.find(e => e.id === options.supersedes);
      if (!target || target.status !== "accepted") throw new Error("supersession must name an accepted memory in the same scope");
      if (target.key && target.key !== options.key) throw new Error("replacement must retain the subject key");
    }

    const admission = checkProposalAdmission(content, evidence, options, this.scope, data.folder, data.entries);
    const contradictIds = admission.contradictions.map(c => c.id);
    const entry: Entry = {
      id: randomUUID(),
      text: content,
      evidence,
      status: "candidate",
      created: now,
      kind,
      category,
      authority: "agent-claimed",
      scope: this.scope,
      origin: "observed",
      tags: options.tags ?? [],
      priority: options.priority ?? "normal",
      support: [{ evidence, at: now, ...(options.sessionId ? { sessionId: options.sessionId } : {}) }],
      feedback: [],
      evaluation: admission.evaluation,
      ...(options.key ? { key: options.key } : {}),
      ...(options.appliesWhen ? { appliesWhen: options.appliesWhen } : {}),
      ...(options.notWhen ? { notWhen: options.notWhen } : {}),
      ...(options.files?.length ? { files: options.files } : {}),
      ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
      ...(options.supersedes ? { supersedes: options.supersedes } : {}),
      ...(options.dependsOn?.length ? { dependsOn: options.dependsOn } : {}),
      ...(contradictIds.length ? { contradicts: contradictIds } : {}),
    };
    for (const c of admission.contradictions) {
      c.contradicts = [...new Set([...(c.contradicts ?? []), entry.id])];
    }
    data.entries.push(entry);
    return entry;
  }
}
