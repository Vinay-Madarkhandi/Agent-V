// Agent V conversational front-end (Phase 2). Protocol-neutral core; acp/agent.ts binds it to ACP.
//
// It contains NO orchestration: it translates conversation turns into typed Supervisor commands
// (commands/commands.ts) and shows progress from the persisted journal. The Supervisor journal is authoritative;
// the engine runs as its own process, so this front-end can stop, restart or lose its connection without
// restarting or duplicating any worker instruction.
//
// Input is explicit: in a conversation that has no task yet, a message is an engineering task, created only after
// you confirm it in a form. Once a task exists, free text is never treated as an answer, an approval or a change.
// Decisions are made in forms bound to the exact presented item; change requests and cancellation are explicit
// commands. Sessions outside the configured control workspace (e.g. a client's hidden title-generation sessions)
// never act.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { TERMINAL_MODES, type TaskState } from "../state.ts";
import { TransitionRefused } from "../lifecycle.ts";
import { journalSlice } from "../api/read-model.ts";
import { redact } from "../util/misc.ts";
import { pendingDecisions, type PendingDecision } from "../commands/bindings.ts";
import { sensitiveChanges, type SupervisorCommands } from "../commands/commands.ts";
import { progressLine } from "./progress.ts";
import { loadSession, newSessionId, saveSession, type AcpSession } from "./sessions.ts";

export type StopReason = "end_turn" | "cancelled";
export interface FormField { type: "string" | "boolean"; title?: string; description?: string; default?: string | boolean; maxLength?: number; oneOf?: { const: string; title: string }[] }
export interface FormSchema { type: "object"; properties: Record<string, FormField>; required?: string[] }
export type FormResult = { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" };

/** What the front-end needs from the conversational client (implemented over ACP in acp/agent.ts). */
export interface ClientPort {
  message(sessionId: string, text: string): Promise<void>;
  progress(sessionId: string, p: { id: string; title: string; kind: "read" | "think" | "execute" | "other" }): Promise<void>;
  plan(sessionId: string, entries: { content: string; status: "pending" | "in_progress" | "completed" }[]): Promise<void>;
  commands(sessionId: string, commands: { name: string; description: string; hint?: string }[]): Promise<void>;
  form(sessionId: string, message: string, schema: FormSchema, signal: AbortSignal): Promise<FormResult>;
}

export interface FrontendOptions {
  commands: SupervisorCommands;
  /** The non-Git workspace a conversation must be opened in to act. */
  controlDir: string;
  /** Base URL of the Canvas Supervisor dashboard, for deep links. */
  dashboardUrl?: string;
  pollMs?: number;
  /** After this long without new journal records, check that the engine is still running. */
  stallMs?: number;
  version?: string;
  /**
   * Present human decisions (answers, plan approval, artifact acceptance, cancellation) as in-conversation forms.
   * OFF by default: a client such as T3 Code lets other agents in the same environment answer pending forms
   * (T3: \`t3_pending_request respond\`), and the Supervisor cannot tell who answered. Enable only in a dedicated
   * client environment where Agent V is the only agent. When off, each decision is shown with the
   * exact CLI command that makes it (bound to the plan version or artifact SHA).
   */
  decisionForms?: boolean;
}

const SLASH_COMMANDS = [
  { name: "status", description: "Show the task's status and what it waits for" },
  { name: "decide", description: "Present the decisions waiting for you and keep following the task" },
  { name: "changes", description: "Request a change (it becomes a requirement the plan must cover)", hint: "what to change" },
  { name: "cancel", description: "Cancel the task (final; asks for confirmation)" },
  { name: "help", description: "How to use Agent V" },
];
const HELP = [
  "**Agent V** — describe an engineering task to start. You confirm the project before anything is created.",
  "Once a task exists in this conversation, messages are not instructions to it. Use:",
  "• `/decide` — show what waits for your decision (exact plan, questions, exact artifact) and keep following the task",
  "• `/changes <text>` — request a change (shown as the CLI command unless decision forms are enabled) · `/status` — status · `/cancel` — cancel the task",
  "The Supervisor drives its own workers; stopping a reply here never stops or restarts them.",
].join("\n");

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

/** The user's own text: clients may wrap it (T3: `<user_request>…</user_request>`); only that part is input. */
export function userText(prompt: { type: string; text?: string }[]): string {
  const raw = prompt.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");
  const m = [...raw.matchAll(/<user_request>\n?([\s\S]*?)\n?<\/user_request>/g)].at(-1);
  return (m ? m[1] : raw).trim();
}

function insideGit(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
}

export class SupervisorAcpFrontend {
  private readonly o: Required<Omit<FrontendOptions, "dashboardUrl" | "version">> & Pick<FrontendOptions, "dashboardUrl" | "version">;
  private readonly client: ClientPort;
  private readonly turns = new Map<string, AbortController>();
  /** Whether the connected client can show decision forms (ACP clientCapabilities.elicitation.form). */
  private forms = false;

  constructor(o: FrontendOptions, client: ClientPort) {
    this.o = { pollMs: 1000, stallMs: 30_000, decisionForms: false, ...o };
    this.client = client;
  }

  private get commands(): SupervisorCommands { return this.o.commands; }

  setClientCapabilities(c: { forms: boolean }): void { this.forms = c.forms; }

  private async formsMissing(sessionId: string, taskId?: string): Promise<boolean> {
    if (this.forms) return false;
    await this.client.message(sessionId, `This client cannot show decision forms (ACP form elicitation), so no decision can be made here.${taskId ? ` Decide in the CLI (\`agent-v status ${taskId}\`).` : ""}`);
    return true;
  }

  /** Why the control workspace cannot be used, or undefined when it is valid. */
  controlProblem(): string | undefined {
    if (!existsSync(this.o.controlDir)) return `the control workspace ${this.o.controlDir} does not exist`;
    if (insideGit(realpathSync(this.o.controlDir))) return `the control workspace ${this.o.controlDir} is inside a Git repository; it must not be (clients may write checkpoints into Git repositories)`;
    return undefined;
  }

  private controlled(cwd: string): boolean {
    if (this.controlProblem() || !isAbsolute(cwd) || !existsSync(cwd)) return false;
    const rel = relative(realpathSync(this.o.controlDir), realpathSync(cwd));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }

  private link(taskId: string): string {
    return this.o.dashboardUrl ? `${this.o.dashboardUrl.replace(/\/$/, "")}/tasks/${taskId}` : "";
  }

  // ------------------------------------------------------------------------------------------------ sessions

  async newSession(p: { cwd: string }): Promise<{ sessionId: string }> {
    const s: AcpSession = { sessionId: newSessionId(), cwd: p.cwd, createdAt: new Date().toISOString(), controlled: this.controlled(p.cwd), shownSeq: 0 };
    saveSession(s);
    return { sessionId: s.sessionId };
  }

  /** Restore a conversation: the same task, never a new one. Unknown sessions are refused (nothing is invented). */
  async loadSession(p: { sessionId: string }): Promise<void> {
    const s = loadSession(p.sessionId);
    if (!s) throw new TransitionRefused(`unknown session ${p.sessionId}`);
    if (!s.controlled) return;
    if (!s.taskId) { await this.client.message(s.sessionId, "Conversation restored. No task yet: describe one to start (`/help`)."); return; }
    const t = this.commands.state(s.taskId);
    await this.client.message(s.sessionId, `Conversation restored for task **${t.id}** (${redact(t.title)}): ${t.mode}${t.modeReason ? ` — ${redact(t.modeReason)}` : ""}. ${pendingDecisions(t).length ? "Decisions wait for you: `/decide`." : "Send `/decide` to keep following it."} ${this.link(t.id)}`.trim());
  }

  cancel(p: { sessionId: string }): void {
    this.turns.get(p.sessionId)?.abort();
  }

  // ------------------------------------------------------------------------------------------------ prompts

  async prompt(p: { sessionId: string; prompt: { type: string; text?: string }[] }): Promise<{ stopReason: StopReason }> {
    const s = loadSession(p.sessionId);
    if (!s) throw new TransitionRefused(`unknown session ${p.sessionId}`);
    if (this.turns.has(s.sessionId)) throw new TransitionRefused("this conversation is already handling a message");
    const ac = new AbortController();
    this.turns.set(s.sessionId, ac);
    try {
      if (!s.controlled) {
        await this.client.message(s.sessionId, `Agent V only acts in conversations opened in its control workspace (${this.o.controlDir})${this.controlProblem() ? `; ${this.controlProblem()}` : ""}. Nothing was done.`);
        return { stopReason: "end_turn" };
      }
      await this.client.commands(s.sessionId, SLASH_COMMANDS);
      const text = userText(p.prompt);
      if (text.startsWith("/")) return { stopReason: await this.command(s, text, ac.signal) };
      if (!s.taskId) return { stopReason: await this.createFlow(s, text, ac.signal) };
      await this.client.message(s.sessionId, `This conversation is about task **${s.taskId}**. Messages are not instructions to a running task, nor answers or approvals. Use \`/decide\`, \`/changes <text>\`, \`/status\` or \`/cancel\`.`);
      return { stopReason: "end_turn" };
    } catch (e) {
      if (e instanceof TransitionRefused) {
        await this.client.message(s.sessionId, `Not done: ${redact(e.message)}`);
        return { stopReason: "end_turn" };
      }
      throw e;
    } finally {
      this.turns.delete(s.sessionId);
    }
  }

  private async command(s: AcpSession, text: string, signal: AbortSignal): Promise<StopReason> {
    const [, name, rest = ""] = /^\/(\w+)\s*([\s\S]*)$/.exec(text) ?? [];
    if (name === "help" || !name) { await this.client.message(s.sessionId, HELP); return "end_turn"; }
    if (!s.taskId) { await this.client.message(s.sessionId, `There is no task in this conversation yet. Describe one to start.\n\n${HELP}`); return "end_turn"; }
    switch (name) {
      case "status": await this.client.message(s.sessionId, this.statusText(this.commands.state(s.taskId))); return "end_turn";
      case "decide": return this.follow(s, signal);
      case "changes": {
        const change = rest.trim();
        if (!change) { await this.client.message(s.sessionId, "Usage: `/changes <what to change>`"); return "end_turn"; }
        // A change request becomes a requirement recorded as the engineer's decision. A client message does not
        // prove who sent it (T3 0.1.10: \`t3_thread_send\` messages are indistinguishable from yours), so unless
        // decision forms are enabled for a dedicated environment, it is made in the CLI.
        if (!this.o.decisionForms) {
          await this.client.message(s.sessionId, `Change requests become requirements recorded as your decision, so they are made in the CLI: \`agent-v changes ${s.taskId} "${change.replace(/"/g, '\\"').slice(0, 500)}"\` (add \`--requirements\` if the requirements themselves change). Then send \`/decide\`.`);
          return "end_turn";
        }
        const r = await this.commands.requestChanges({ requestId: `acp:changes:${s.sessionId}:${sha(change).slice(0, 16)}`, taskId: s.taskId, text: change, requirementsChanged: false });
        await this.client.message(s.sessionId, r === "applied" ? "Change request recorded as a requirement; the plan must cover it before work continues." : "This change request was already recorded.");
        return this.follow(s, signal);
      }
      case "cancel": {
        if (!this.o.decisionForms) { await this.client.message(s.sessionId, `Cancelling is final; it is decided in the CLI: \`agent-v cancel ${s.taskId}\``); return "end_turn"; }
        if (await this.formsMissing(s.sessionId, s.taskId)) return "end_turn";
        const f = await this.client.form(s.sessionId, `Cancel task **${s.taskId}**? This is final: in-flight work is abandoned (never resent) and workers are stopped. The workspace is kept for inspection.`, {
          type: "object", required: ["decision"],
          properties: { decision: { type: "string", title: "Cancel the task?", oneOf: [{ const: "cancel", title: "Yes, cancel the task" }, { const: "keep", title: "No, keep it" }] } },
        }, signal);
        if (f.action !== "accept" || f.content.decision !== "cancel") { await this.client.message(s.sessionId, "The task was not cancelled."); return "end_turn"; }
        const r = await this.commands.cancelTask({ taskId: s.taskId });
        await this.client.message(s.sessionId, r === "requested" ? "Cancel requested: the process driving the task stops at its next bounded wait." : r === "applied" ? "Task cancelled." : "The task was already cancelled.");
        return "end_turn";
      }
      default: await this.client.message(s.sessionId, `Unknown command /${name}.\n\n${HELP}`); return "end_turn";
    }
  }

  /** A message in a conversation without a task: an engineering task, created only after explicit confirmation. */
  private async createFlow(s: AcpSession, text: string, signal: AbortSignal): Promise<StopReason> {
    if (!text) { await this.client.message(s.sessionId, HELP); return "end_turn"; }
    if (await this.formsMissing(s.sessionId)) return "end_turn";
    const projects = this.commands.projects().filter((p) => p.kind === "personal" || p.kind === "fixture");
    if (!projects.length) { await this.client.message(s.sessionId, "No personal or fixture project is registered. Register one with the CLI (`agent-v project add …`), then describe the task again."); return "end_turn"; }
    const title = text.split("\n")[0].trim().slice(0, 100);
    const f = await this.client.form(s.sessionId, `Create an engineering task from your message?\n\n**Title:** ${title}\n\nNothing runs until you approve its plan.`, {
      type: "object", required: ["project"],
      properties: {
        project: { type: "string", title: "Registered project", oneOf: projects.map((p) => ({ const: p.id, title: `${p.id} — ${p.path}` })) },
        title: { type: "string", title: "Task title", default: title, maxLength: 100 },
      },
    }, signal);
    if (signal.aborted) return "cancelled";
    if (f.action !== "accept") { await this.client.message(s.sessionId, "No task was created."); return "end_turn"; }
    const projectId = String(f.content.project ?? "");
    const finalTitle = String(f.content.title ?? title).trim() || title;
    let r: Awaited<ReturnType<SupervisorCommands["createTask"]>>;
    try {
      r = await this.commands.createTask({ requestId: `acp:task:${s.sessionId}`, projectId, title: finalTitle, description: text });
    } catch (e) {
      await this.client.message(s.sessionId, `No task was created: ${redact((e as Error).message).slice(0, 600)}`);
      return "end_turn";
    }
    s.taskId = r.taskId;
    saveSession(s);
    await this.client.message(s.sessionId, `${r.status === "applied" ? "Created" : "This conversation already created"} task **${r.taskId}** in project ${projectId}. ${this.link(r.taskId)}`.trim());
    return this.follow(s, signal);
  }

  // ------------------------------------------------------------------------------------------------ following

  /** Show progress from the journal and present decisions until the task needs something a form cannot give. */
  private async follow(s: AcpSession, signal: AbortSignal): Promise<StopReason> {
    const taskId = s.taskId!;
    let lastProgress = Date.now();
    let restarts = 0;
    const refusals = new Map<string, number>();
    await this.drive(taskId);
    for (;;) {
      if (signal.aborted) return "cancelled";
      if (await this.showProgress(s)) { lastProgress = Date.now(); restarts = 0; }
      const t = this.commands.state(taskId);
      const pending = pendingDecisions(t);
      if (pending.length) {
        if (!this.o.decisionForms) { await this.client.message(s.sessionId, this.cliDecisionText(t, pending)); return "end_turn"; }
        if (await this.formsMissing(s.sessionId, taskId)) return "end_turn";
        const d = pending[0];
        const key = JSON.stringify(d.binding);
        if ((refusals.get(key) ?? 0) >= 2) { await this.client.message(s.sessionId, "The decision could not be applied twice; it stays open. Send `/decide` to retry, or `/status`."); return "end_turn"; }
        const r = await this.present(s, t, d, signal);
        if (r === "cancelled") return "cancelled";
        if (r === "deferred") { await this.client.message(s.sessionId, `The decision stays open. Send \`/decide\` when you are ready. ${this.link(taskId)}`.trim()); return "end_turn"; }
        if (r === "refused") refusals.set(key, (refusals.get(key) ?? 0) + 1);
        if (r === "applied") { await this.drive(taskId); lastProgress = Date.now(); }
        continue;
      }
      if (TERMINAL_MODES.includes(t.mode)) {
        await this.showProgress(s);
        await this.client.message(s.sessionId, this.finalText(t));
        return "end_turn";
      }
      const blocked = this.blockedText(t);
      if (blocked) { await this.client.message(s.sessionId, blocked); return "end_turn"; }
      if (Date.now() - lastProgress > this.o.stallMs) {
        const d = await this.drive(taskId);
        if (d === "started") {
          if (++restarts > 3) { await this.client.message(s.sessionId, `The engine keeps stopping without progress. Check \`/status\` or the CLI (\`agent-v status ${taskId}\`).`); return "end_turn"; }
        }
        lastProgress = Date.now();
      }
      await sleep(this.o.pollMs, signal);
    }
  }

  private async drive(taskId: string): Promise<string> {
    try { return await this.commands.drive(taskId); } catch (e) { if (e instanceof TransitionRefused) return "not-driveable"; throw e; }
  }

  private async showProgress(s: AcpSession): Promise<number> {
    let shown = 0;
    for (let page = 0; page < 20; page++) {
      const slice = journalSlice(s.taskId!, s.shownSeq, 200);
      if (!slice || !slice.entries.length) break;
      for (const e of slice.entries) {
        const p = progressLine(s.taskId!, e);
        if (p) { await this.client.progress(s.sessionId, p); shown++; }
        if (e.type === "plan.proposed" || e.type === "plan.approved") await this.showPlan(s);
        s.shownSeq = e.seq;
      }
      saveSession(s);
      if (!slice.hasMore) break;
    }
    return shown;
  }

  private async showPlan(s: AcpSession): Promise<void> {
    const t = this.commands.state(s.taskId!);
    if (!t.plan) return;
    const done = TERMINAL_MODES.includes(t.mode) && t.mode === "Done";
    await this.client.plan(s.sessionId, t.plan.steps.map((step) => ({ content: redact(step).slice(0, 300), status: done ? "completed" : t.plan!.status === "approved" ? "in_progress" : "pending" })));
  }

  // ------------------------------------------------------------------------------------------------ decisions

  private async present(s: AcpSession, t: TaskState, d: PendingDecision, signal: AbortSignal): Promise<"applied" | "deferred" | "refused" | "cancelled"> {
    const apply = async (fn: () => Promise<string>): Promise<"applied" | "refused"> => {
      try {
        const r = await fn();
        if (r === "already-applied") await this.client.message(s.sessionId, "This decision was already in effect (made earlier or from another interface); nothing was applied twice.");
        return "applied";
      } catch (e) {
        if (!(e instanceof TransitionRefused)) throw e;
        await this.client.message(s.sessionId, `Not applied: ${redact(e.message)}`);
        return "refused";
      }
    };
    switch (d.kind) {
      case "plan-approval": {
        const b = d.binding;
        const f = await this.client.form(s.sessionId, this.planText(t, d), {
          type: "object", required: ["decision"],
          properties: {
            decision: { type: "string", title: `Plan v${b.planVersion}`, oneOf: [{ const: "approve", title: `Approve plan v${b.planVersion} exactly as shown` }, { const: "reject", title: "Reject it with a correction" }] },
            correction: { type: "string", title: "Correction (required to reject)", maxLength: 4000 },
          },
        }, signal);
        if (signal.aborted) return "cancelled";
        if (f.action !== "accept") return "deferred";
        const key = `acp:plan:${b.taskId}:v${b.planVersion}:${b.planDigest.slice(0, 16)}`;
        if (f.content.decision === "approve") {
          const r = await apply(() => this.commands.approvePlan({ requestId: `${key}:approve`, ...b }));
          if (r === "applied") await this.client.message(s.sessionId, `Plan v${b.planVersion} approved. Agent V now coordinates its workers.`);
          return r;
        }
        const correction = String(f.content.correction ?? "").trim();
        if (!correction) { await this.client.message(s.sessionId, "A rejection needs a correction; nothing was decided."); return "refused"; }
        const r = await apply(async () => (await this.commands.rejectPlan({ requestId: `${key}:reject:${sha(correction).slice(0, 16)}`, ...b, reason: correction })).status);
        if (r === "applied") await this.client.message(s.sessionId, `Plan v${b.planVersion} rejected; Agent V re-plans with your correction.`);
        return r;
      }
      case "question": {
        const b = d.binding;
        const q = d.question;
        const f = await this.client.form(s.sessionId, `**Question ${q.id}** (${q.kind ?? "requirement"}): ${redact(q.text)}${q.whyNeeded ? `\n\n_Why it matters:_ ${redact(q.whyNeeded)}` : ""}`, {
          type: "object", required: ["answer"],
          properties: { answer: { type: "string", title: "Your answer", maxLength: 4000 } },
        }, signal);
        if (signal.aborted) return "cancelled";
        if (f.action !== "accept") return "deferred";
        const text = String(f.content.answer ?? "").trim();
        if (!text) { await this.client.message(s.sessionId, "An empty answer was not recorded."); return "refused"; }
        return apply(async () => (await this.commands.answerQuestion({ requestId: `acp:answer:${b.taskId}:${b.questionId}:${b.questionDigest.slice(0, 16)}:${sha(text).slice(0, 16)}`, ...b, text })).status);
      }
      case "artifact-acceptance": {
        const b = d.binding;
        const sensitive = sensitiveChanges(d.manifestFile);
        const properties: FormSchema["properties"] = {
          decision: { type: "string", title: "Delivery", oneOf: [{ const: "accept", title: "Accept and deliver this exact artifact" }, { const: "changes", title: "Request changes" }, { const: "later", title: "Decide later" }] },
          confirm: { type: "string", title: `To accept, type the first 12 characters of the artifact SHA-256 (${b.artifactSha.slice(0, 12)})`, maxLength: 64 },
          changes: { type: "string", title: "Requested changes", maxLength: 4000 },
        };
        if (sensitive.length) properties.acknowledgeSensitive = { type: "boolean", title: "I reviewed the sensitive changes listed above", default: false };
        const f = await this.client.form(s.sessionId, this.artifactText(t, d, sensitive), { type: "object", required: ["decision"], properties }, signal);
        if (signal.aborted) return "cancelled";
        if (f.action !== "accept" || f.content.decision === "later") return "deferred";
        if (f.content.decision === "changes") {
          const change = String(f.content.changes ?? "").trim();
          if (!change) { await this.client.message(s.sessionId, "No change was described; nothing was recorded."); return "refused"; }
          return apply(() => this.commands.requestChanges({ requestId: `acp:changes:${b.taskId}:${b.artifactSha.slice(0, 16)}:${sha(change).slice(0, 16)}`, taskId: b.taskId, text: change, requirementsChanged: false }));
        }
        if (String(f.content.confirm ?? "").trim().toLowerCase() !== b.artifactSha.slice(0, 12)) {
          await this.client.message(s.sessionId, "The confirmation did not match the artifact; nothing was delivered.");
          return "refused";
        }
        const r = await apply(() => this.commands.acceptArtifact({ ...b, acknowledgeSensitive: f.content.acknowledgeSensitive === true }));
        if (r === "applied") await this.client.message(s.sessionId, `Artifact ${b.artifactSha.slice(0, 12)} accepted. It was applied to your checkout's working tree only (no commit, no staging); Git stays yours.`);
        return r;
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ text

  private planText(t: TaskState, d: Extract<PendingDecision, { kind: "plan-approval" }>): string {
    const p = d.plan;
    const r = (x: string) => redact(x);
    return [
      `## ${d.approval === "plan-revision" ? "Plan revision" : "Plan"} v${p.version} — ${r(t.title)}`,
      `**Approach:** ${r(p.approach)}`,
      `**Steps:**\n${p.steps.map((x, i) => `${i + 1}. ${r(x)}`).join("\n")}`,
      `**Acceptance criteria:**\n${p.criteria.map((c) => `- ${c.id} r${c.revision ?? 1} [${c.evidenceType}] covers ${(c.requirementIds ?? []).join(", ")}: ${r(c.text)}`).join("\n")}`,
      `**Requirements:**\n${t.requirements.filter((x) => x.status === "active").map((x) => `- ${x.id} (${x.source}): ${r(x.text)}`).join("\n")}`,
      ...((p.assumptions ?? []).length ? [`**Assumptions (approved with the plan):**\n${p.assumptions!.map((a) => `- ${a.id}: ${r(a.text)}`).join("\n")}`] : []),
      `**May change:** ${p.touchSet.map((x) => `\`${r(x)}\``).join(", ")}`,
      `_Plan identity: v${p.version} · ${d.binding.planDigest.slice(0, 16)}. Approving binds to exactly this content._ ${this.link(t.id)}`.trim(),
    ].join("\n\n");
  }

  private artifactText(t: TaskState, d: Extract<PendingDecision, { kind: "artifact-acceptance" }>, sensitive: string[]): string {
    const v = t.verifications.at(-1);
    const review = t.reviews.at(-1) as { outcome?: string } | undefined;
    const open = (t.findings ?? []).filter((f) => f.status === "open").length;
    return [
      `## Ready for your review — ${redact(t.title)}`,
      `**Artifact:** \`${d.binding.artifactSha}\``,
      `**Verification:** ${d.passed ? "PASSED" : "FAILED"} (${v?.tests.length ?? 0} test(s)) · **Review:** ${review?.outcome ?? "none"} · open findings: ${open}`,
      `**Changed files:** ${(v?.changedFiles ?? []).slice(0, 30).map((x) => `\`${redact(x)}\``).join(", ") || "-"}`,
      ...(sensitive.length ? [`**Sensitive changes (need your acknowledgement):** ${sensitive.map(redact).join("; ")}`] : []),
      `Inspect the patch before accepting: \`${d.patchFile}\` ${this.link(t.id)}`.trim(),
      "Accepting applies this exact artifact to your checkout's working tree (never index, refs or history).",
    ].join("\n\n");
  }

  /** Decisions presented with the exact, bound CLI command that makes each (decision forms are off). */
  private cliDecisionText(t: TaskState, pending: PendingDecision[]): string {
    const out = [`**Task ${t.id} waits for your decision.** Decisions are made in the Agent V CLI (bound to exactly what is shown here):`];
    for (const d of pending) {
      if (d.kind === "plan-approval") out.push(this.planText(t, d), `\`agent-v approve ${t.id} --plan ${d.binding.planVersion}\`  or  \`agent-v reject ${t.id} "<correction>" --plan ${d.binding.planVersion}\``);
      else if (d.kind === "question") out.push(`**Question ${d.question.id}:** ${redact(d.question.text)}${d.question.whyNeeded ? ` _(${redact(d.question.whyNeeded)})_` : ""}\n\n\`agent-v answer ${t.id} ${d.question.id} "<answer>"\``);
      else out.push(this.artifactText(t, d, sensitiveChanges(d.manifestFile)), `\`agent-v accept ${t.id} --artifact ${d.binding.artifactSha}\`${sensitiveChanges(d.manifestFile).length ? " --acknowledge-sensitive" : ""}  or  \`/changes <what to change>\``);
    }
    out.push("Then send `/decide` here to keep following the task.");
    return out.join("\n\n");
  }

  private statusText(t: TaskState): string {
    const pending = pendingDecisions(t);
    const u = t.used;
    return [
      `**Task ${t.id}** — ${redact(t.title)}`,
      `Status: **${t.mode}**${t.modeReason ? ` — ${redact(t.modeReason)}` : ""}`,
      pending.length ? `Waiting for you: ${pending.map((p) => p.kind).join(", ")} → \`/decide\`` : "Nothing waits for you.",
      `Budgets: reasoner ${u.reasonerCalls}/${t.budgets.maxReasonerCalls}, worker turns ${u.workerTurns}/${t.budgets.maxWorkerTurns}, verifications ${u.verificationRuns}/${t.budgets.maxVerificationRuns}`,
      this.link(t.id),
    ].filter(Boolean).join("\n");
  }

  private blockedText(t: TaskState): string | undefined {
    if (t.mode === "Suspended") return `Task ${t.id} is **Suspended**: ${redact(t.modeReason ?? "")}. Decide in the CLI: \`agent-v resume ${t.id}\` or \`agent-v handover ${t.id}\`. ${this.link(t.id)}`.trim();
    if (t.mode !== "Waiting" || t.wait === "questions") return undefined;
    const how: Record<string, string> = {
      escalation: `\`agent-v resume ${t.id}\` once the cause is addressed`,
      quota: `\`agent-v resume ${t.id}\` after the subscription window resets`,
      "agent-unreachable": `\`agent-v resume ${t.id}\` once the Agent Server is reachable`,
      release: `\`agent-v resume ${t.id}\``,
      "uncertain-dispatch": `\`agent-v resolve ${t.id} <instructionId> --rerun|--abandon\` (an uncertain instruction is never resent automatically)`,
    };
    return `Task ${t.id} is **Waiting** (${t.wait ?? "?"}): ${redact(t.modeReason ?? "")}\n\n${t.report ? `${redact(t.report).slice(0, 3000)}\n\n` : ""}This decision stays in the CLI: ${how[t.wait ?? ""] ?? `\`agent-v status ${t.id}\``}. ${this.link(t.id)}`.trim();
  }

  private finalText(t: TaskState): string {
    return `Task ${t.id} is **${t.mode}**${t.modeReason ? ` — ${redact(t.modeReason)}` : ""}. It will not run again; start a new conversation for new work. ${this.link(t.id)}`.trim();
  }
}
