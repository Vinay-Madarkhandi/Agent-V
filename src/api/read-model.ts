// Read model for the Supervisor dashboard API (Slice 1: read-only). Pure reads of the Supervisor's own durable
// state; it never writes, repairs, snapshots or caches anything.
//
// - The task JOURNAL is the only source of truth: every response is rebuilt from it on request, so a browser
//   refresh, a second tab, an API restart or a Supervisor crash always yields the same authoritative state.
// - Journals are read with `repair: false`: a torn final write (a writer mid-append) is excluded and reported
//   (`integrity.status = "torn-tail"`) without touching the file; real corruption (checksum, sequence) is reported
//   (`integrity.status = "corrupt"`), never silently ignored.
// - Every string that leaves this module passes the Supervisor's secret redaction. Secret files (worker token,
//   API keys) are never read; configuration is returned without them.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Journal, JournalCorruptError, type JournalEntry } from "../journal.ts";
import { reduce, emptyTask, TERMINAL_MODES, type TaskState } from "../state.ts";
import { loadConfig, paths, supervisorHome, type SupervisorConfig } from "../config.ts";
import { loadFacts } from "../grounding/facts-store.ts";
import { taskMetrics } from "../metrics.ts";
import { redact } from "../util/misc.ts";

export type Integrity =
  | { status: "ok" }
  | { status: "torn-tail"; detail: string }
  | { status: "corrupt"; detail: string; line?: number };

/** Deep-redact any JSON-like value (strings pass the Supervisor's secret patterns). */
export function sanitize<T>(v: T): T {
  if (typeof v === "string") return redact(v) as T;
  if (Array.isArray(v)) return v.map(sanitize) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = sanitize(x);
    return out as T;
  }
  return v;
}

const TASK_ID = /^t-[a-z0-9]{6,30}$/;
export const isTaskId = (id: string) => TASK_ID.test(id);

interface Read { entries: JournalEntry[]; integrity: Integrity }

/** All committed entries of one task, read-only. */
export function readJournal(taskId: string): Read {
  const file = join(paths.task(taskId), "journal.jsonl");
  try {
    const r = Journal.readEntries(file, { repair: false });
    return { entries: r.entries, integrity: r.repairedTail ? { status: "torn-tail", detail: "the last record is an incomplete write (in progress or interrupted); it is not shown and the journal was not modified" } : { status: "ok" } };
  } catch (e) {
    if (e instanceof JournalCorruptError) {
      const m = /line (\d+)/.exec(e.message);
      return { entries: [], integrity: { status: "corrupt", detail: redact(e.message), ...(m ? { line: Number(m[1]) } : {}) } };
    }
    throw e;
  }
}

export type Awaiting =
  | { kind: "plan-approval" | "plan-revision-approval" | "memory-approval" | "waiver" | "uncertain-instruction"; ref?: string }
  | { kind: "questions"; count: number }
  | { kind: "escalation" | "quota" | "agent-unreachable" | "release"; reason?: string }
  | { kind: "review" }
  | { kind: "suspended"; reason?: string };

export function awaitingOf(s: TaskState): Awaiting | undefined {
  if (s.mode === "AwaitingApproval") {
    const k = s.pendingApproval?.kind;
    return { kind: k === "plan-revision" ? "plan-revision-approval" : k === "memory" ? "memory-approval" : k === "waiver" ? "waiver" : k === "uncertain-dispatch" ? "uncertain-instruction" : "plan-approval", ref: s.pendingApproval?.ref };
  }
  if (s.mode === "ReadyForReview") return { kind: "review" };
  if (s.mode === "Suspended") return { kind: "suspended", reason: s.modeReason };
  if (s.mode === "Waiting") {
    if (s.wait === "questions") return { kind: "questions", count: s.questions.filter((q) => q.answer === undefined).length };
    if (s.wait === "uncertain-dispatch") return { kind: "uncertain-instruction" };
    return { kind: (s.wait ?? "escalation") as "escalation" | "quota" | "agent-unreachable" | "release", reason: s.modeReason };
  }
  return undefined;
}

export type TaskGroup = "active" | "awaiting" | "done" | "failed";
export function groupOf(s: TaskState): TaskGroup {
  if (s.mode === "Done") return "done";
  if (TERMINAL_MODES.includes(s.mode)) return "failed"; // Failed, Cancelled, HandedOver
  return awaitingOf(s) ? "awaiting" : "active";
}

export interface TaskSummary {
  id: string;
  title?: string;
  projectId?: string;
  mode?: string;
  modeReason?: string;
  group?: TaskGroup;
  awaiting?: Awaiting;
  createdAt?: string;
  lastSeq: number;
  lastActivityAt?: string;
  retryOf?: string;
  budgets?: TaskState["budgets"];
  used?: TaskState["used"];
  workers: { total: number; active: number };
  integrity: Integrity;
}

export function listTaskIds(): string[] {
  if (!existsSync(paths.tasks())) return [];
  return readdirSync(paths.tasks()).filter((d) => isTaskId(d) && existsSync(join(paths.task(d), "journal.jsonl"))).sort();
}

function summaryOf(id: string, r: Read): TaskSummary {
  if (r.integrity.status === "corrupt") return { id, lastSeq: 0, workers: { total: 0, active: 0 }, integrity: r.integrity };
  const s = r.entries.reduce(reduce, emptyTask());
  return sanitize({
    id, title: s.title, projectId: s.projectId, mode: s.mode, modeReason: s.modeReason, group: groupOf(s), awaiting: awaitingOf(s),
    createdAt: s.createdAt, lastSeq: r.entries.at(-1)?.seq ?? 0, lastActivityAt: r.entries.at(-1)?.ts, retryOf: s.retryOf,
    budgets: s.budgets, used: s.used,
    workers: { total: s.workers.length, active: s.workers.filter((w) => w.status === "active").length },
    integrity: r.integrity,
  });
}

export function listTasks(): TaskSummary[] {
  return listTaskIds().map((id) => summaryOf(id, readJournal(id)));
}

/** Cheap change feed: journal sizes and modification times (an append changes both). */
export function changes(): { tasks: { id: string; size: number; mtimeMs: number }[]; serverTime: string } {
  return {
    tasks: listTaskIds().map((id) => {
      const st = statSync(join(paths.task(id), "journal.jsonl"));
      return { id, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
    }),
    serverTime: new Date().toISOString(),
  };
}

export interface WorkerView {
  conversationId: string;
  role: string;
  engine: string;
  status: string;
  readOnly: boolean;
  createdAt: string;
  /** ACP session pinned for this worker (P5B-N8), if any. */
  acpSessionId?: string;
  /** Retired workers never execute again (P5B-N3). */
  retired: boolean;
}

function workerViews(s: TaskState): WorkerView[] {
  return s.workers.map((w) => {
    const run = join(paths.run(), "workers", w.workerDir.split("/").pop() ?? "");
    let acpSessionId: string | undefined;
    try { acpSessionId = String((JSON.parse(readFileSync(join(run, "session.json"), "utf8")) as { sessionId: string }).sessionId); } catch { /* not pinned */ }
    return { conversationId: w.conversationId, role: w.role, engine: w.engine, status: w.status, readOnly: w.readOnly, createdAt: w.createdAt, ...(acpSessionId ? { acpSessionId } : {}), retired: existsSync(join(run, "retired.json")) };
  });
}

export interface ReasoningSummary {
  n: number;
  at?: string;
  purpose?: string;
  action?: string;
  rationale?: string;
  error?: string;
  contextChars?: number;
  mandatoryChars?: number;
  criticalChars?: number;
  durationMs?: number;
  usage?: unknown;
  rateLimit?: { status?: string; resetsAt?: number; fiveHourUtilization?: number; sevenDayUtilization?: number };
  sections?: unknown;
}

/** Reasoner decisions from the reasoning logs: the action and its stated rationale (never the prompt pack). */
export function reasoningSummaries(taskId: string): ReasoningSummary[] {
  const dir = join(paths.task(taskId), "evidence", "reasoning");
  if (!existsSync(dir)) return [];
  const out: ReasoningSummary[] = [];
  for (const f of readdirSync(dir).filter((x) => /^\d+\.json$/.test(x)).sort()) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
      const o = (typeof d.output === "string" ? safeParse(d.output) : d.output) as { type?: string; rationale?: string } | undefined;
      out.push(sanitize({
        n: Number(f.replace(".json", "")), at: d.at as string, purpose: d.purpose as string, action: o?.type, rationale: o?.rationale,
        error: d.error ? String(d.error).slice(0, 500) : undefined, contextChars: d.contextChars as number, mandatoryChars: d.mandatoryChars as number,
        criticalChars: d.criticalChars as number, durationMs: d.durationMs as number, usage: d.usage, rateLimit: d.rateLimit as ReasoningSummary["rateLimit"], sections: d.sections,
      }));
    } catch { out.push({ n: Number(f.replace(".json", "")), error: "unreadable reasoning log" }); }
  }
  return out;
}
const safeParse = (t: string) => { try { return JSON.parse(t); } catch { return undefined; } };

export interface TaskDetail {
  summary: TaskSummary;
  state?: TaskState;
  workers: WorkerView[];
  facts?: { identity: string; facts: { id: string; kind: string; statement: string }[]; files: number; configKeys: Record<string, string[]> };
  metrics?: unknown;
  reasoning: ReasoningSummary[];
}

export function taskDetail(id: string): TaskDetail | undefined {
  if (!isTaskId(id) || !existsSync(join(paths.task(id), "journal.jsonl"))) return undefined;
  const r = readJournal(id);
  const summary = summaryOf(id, r);
  if (r.integrity.status === "corrupt") return { summary, workers: [], reasoning: [] };
  const s = r.entries.reduce(reduce, emptyTask());
  const f = loadFacts(s.facts);
  let metrics: unknown;
  try { metrics = taskMetrics(id); } catch { metrics = undefined; }
  return sanitize({
    summary, state: s, workers: workerViews(s),
    facts: f ? { identity: f.identity.baseHead, facts: f.facts.map((x) => ({ id: x.id, kind: x.kind, statement: x.statement })), files: f.files.length, configKeys: f.configKeys } : undefined,
    metrics, reasoning: reasoningSummaries(id),
  });
}

/** Journal records after `afterSeq` (strictly increasing, contiguous). */
export function journalSlice(id: string, afterSeq: number, limit: number): { entries: JournalEntry[]; lastSeq: number; hasMore: boolean; integrity: Integrity } | undefined {
  if (!isTaskId(id) || !existsSync(join(paths.task(id), "journal.jsonl"))) return undefined;
  const r = readJournal(id);
  const after = r.entries.filter((e) => e.seq > afterSeq);
  return sanitize({ entries: after.slice(0, limit), lastSeq: r.entries.at(-1)?.seq ?? 0, hasMore: after.length > limit, integrity: r.integrity });
}

/** Registered projects (configuration only; the Supervisor never stores secrets in project configs). */
export function projects(cfg: SupervisorConfig = loadConfig()) {
  const tasks = listTasks();
  return sanitize(cfg.projects.map((p) => ({
    id: p.id, path: p.path, kind: p.kind, orgId: p.orgId, verify: p.verify.map((v) => ({ id: v.id, argv: v.argv, reportsDir: v.reportsDir })),
    egress: p.egress, forbiddenPaths: p.forbiddenPaths, testGlobs: p.testGlobs, mavenReadOnlyTail: p.mavenReadOnlyTail, jvmAttach: !!p.jvmAttach,
    tasks: tasks.filter((t) => t.projectId === p.id).map((t) => t.id),
  })));
}

/** Configuration without secrets: secret files are reported as present or absent (never read). */
export function configView(cfg: SupervisorConfig = loadConfig()) {
  const fileState = (p: string) => { try { const st = statSync(p); return { present: true, mode: (st.mode & 0o777).toString(8) }; } catch { return { present: false }; } };
  return sanitize({
    home: supervisorHome(),
    agentServer: { url: cfg.agentServer.url, apiKeyFile: fileState(cfg.agentServer.apiKeyFile) },
    claude: { reasonerModel: cfg.claude.reasonerModel, reasonerEffort: cfg.claude.reasonerEffort, workerToken: fileState(cfg.claude.oauthTokenFile) },
    budgets: cfg.budgets, orgs: cfg.orgs.map((o) => ({ id: o.id })), projects: cfg.projects.length,
  });
}

/** The latest subscription reading recorded by any Reasoner call (never a new probe). */
export function latestSubscription(): { at?: string; fiveHourUtilization?: number; sevenDayUtilization?: number; resetsAt?: number; taskId?: string } | undefined {
  let best: { at?: string; fiveHourUtilization?: number; sevenDayUtilization?: number; resetsAt?: number; taskId?: string } | undefined;
  for (const id of listTaskIds()) {
    const dir = join(paths.task(id), "evidence", "reasoning");
    if (!existsSync(dir)) continue;
    const last = readdirSync(dir).filter((x) => /^\d+\.json$/.test(x)).sort().at(-1);
    if (!last) continue;
    try {
      const d = JSON.parse(readFileSync(join(dir, last), "utf8")) as { at?: string; rateLimit?: { fiveHourUtilization?: number; sevenDayUtilization?: number; resetsAt?: number } };
      if (d.rateLimit && (!best || (d.at ?? "") > (best.at ?? ""))) best = { at: d.at, ...d.rateLimit, taskId: id };
    } catch { /* skip */ }
  }
  return best;
}
