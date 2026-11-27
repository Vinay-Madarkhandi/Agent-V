// Phase 3 measurements, computed read-only from a task's journal and reasoning logs (no effect on budgets): repository discovery, context size, investigator use, Reasoner calls needed to
// reach ReadyForReview, evidence reuse, and why the completion gate rejected COMPLETE.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Journal, type JournalEntry } from "./journal.ts";
import { paths } from "./config.ts";

import { reduce, emptyTask } from "./state.ts";
import { timeAccounting, type TimeAccounting } from "./core/budget.ts";

export interface TaskMetrics {
  /** Real token usage from Reasoner reasoning logs, when the CLI reported it (never estimated). */
  tokens: { calls: number; reported: number; input: number; output: number; cacheRead: number; cacheCreation: number };
  workers: { launches: number; startupMsMedian?: number; startupMsMax?: number };
  retries: { resubmissions: number; reruns: number };
  time?: TimeAccounting;
  discovery?: { durationMs: number; filesListed: number; filesRead: number; bytesRead: number; facts: number };
  context: { calls: number; avgPackChars: number; maxPackChars: number };
  investigations: number;
  plansProposed: number;
  plansWithoutInvestigation: number;
  reasonerCallsToReadyForReview?: number;
  evidence: { accepted: number; reused: number };
  gateRejections: Record<string, number>;
}

export function taskMetrics(taskId: string, preread?: JournalEntry[]): TaskMetrics {
  const dir = paths.task(taskId);
  const entries = preread ?? Journal.readEntries(join(dir, "journal.jsonl"), { repair: false }).entries;
  const m: TaskMetrics = { tokens: { calls: 0, reported: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, workers: { launches: 0 }, retries: { resubmissions: 0, reruns: 0 }, context: { calls: 0, avgPackChars: 0, maxPackChars: 0 }, investigations: 0, plansProposed: 0, plansWithoutInvestigation: 0, evidence: { accepted: 0, reused: 0 }, gateRejections: {} };
  let reasonerCalls = 0;
  let investigationsSoFar = 0;
  const created = new Map<string, number>();
  const startup: number[] = [];
  let structuredRetries = false;
  const legacyRetries = { resubmissions: 0, reruns: 0 };
  for (const e of entries) {
    const d = e.data as Record<string, unknown>;
    if (e.type === "worker.created") { m.workers.launches++; created.set(String(d.conversationId), Date.parse(e.ts)); }
    // Worker startup latency: session created → its first instruction observed by the server (or executing).
    if (e.type === "dispatch.state" && (d.state === "PERSISTED" || d.state === "PROMPTING" || d.state === "COMPLETED")) {
      const conv = entries.find((x) => x.type === "dispatch.planned" && (x.data as { id: string }).id === d.id && (x.data as { kind: string }).kind === "message");
      const c = conv ? String((conv.data as { conversationId: string }).conversationId) : undefined;
      if (c && created.has(c)) { startup.push(Date.parse(e.ts) - created.get(c)!); created.delete(c); }
    }
    // Stage 0: retries are structured events; journals written before them are read from the observation text.
    if (e.type === "dispatch.retried") { structuredRetries = true; if (d.kind === "resubmission") m.retries.resubmissions++; else m.retries.reruns++; }
    if (e.type === "observation" && /not on the server and every earlier submission was definitively refused/.test(String(d.summary))) legacyRetries.resubmissions++;
    if (e.type === "observation" && /; re-running \(/.test(String(d.summary))) legacyRetries.reruns++;
    if (e.type === "facts.discovered") { const x = d as { metrics: { durationMs: number; filesListed: number; filesRead: number; bytesRead: number }; factCount: number }; m.discovery = { ...x.metrics, facts: x.factCount }; }
    if (e.type === "budget.used" && d.field === "reasonerCalls" && !d.reset) reasonerCalls += Number(d.delta);
    if (e.type === "dispatch.planned" && d.role === "investigator" && d.kind === "message") { m.investigations++; investigationsSoFar++; }
    if (e.type === "plan.proposed") { m.plansProposed++; if (investigationsSoFar === 0) m.plansWithoutInvestigation++; }
    if (e.type === "mode.changed" && d.mode === "ReadyForReview" && m.reasonerCallsToReadyForReview === undefined) m.reasonerCallsToReadyForReview = reasonerCalls;
    if (e.type === "evidence.accepted") { m.evidence.accepted += Number(d.records); m.evidence.reused += Number(d.reused); }
    if (e.type === "gate.rejected") for (const p of (d.problems as { code: string }[]) ?? []) m.gateRejections[p.code] = (m.gateRejections[p.code] ?? 0) + 1;
  }
  if (!structuredRetries) m.retries = legacyRetries;
  startup.sort((a, b) => a - b);
  if (startup.length) m.workers = { ...m.workers, startupMsMedian: startup[Math.floor(startup.length / 2)], startupMsMax: startup.at(-1) };
  const state = entries.reduce(reduce, emptyTask());
  if (entries.length) m.time = timeAccounting(state, Date.parse(entries.at(-1)!.ts));
  const logDir = join(dir, "evidence", "reasoning");
  const logs = existsSync(logDir) ? readdirSync(logDir).filter((f) => f.endsWith(".json")).map((f) => { try { return JSON.parse(readFileSync(join(logDir, f), "utf8")) as { pack?: string; usage?: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number } }; } catch { return {}; } }) : [];
  const sizes = logs.map((l) => String(l.pack ?? "").length);
  for (const l of logs) {
    m.tokens.calls++;
    if (!l.usage) continue;
    m.tokens.reported++;
    m.tokens.input += l.usage.inputTokens ?? 0; m.tokens.output += l.usage.outputTokens ?? 0;
    m.tokens.cacheRead += l.usage.cacheReadInputTokens ?? 0; m.tokens.cacheCreation += l.usage.cacheCreationInputTokens ?? 0;
  }
  m.context = { calls: sizes.length, avgPackChars: sizes.length ? Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length) : 0, maxPackChars: Math.max(0, ...sizes) };
  return m;
}
