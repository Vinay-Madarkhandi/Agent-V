#!/usr/bin/env node
// Deterministic fake ACP v1 agent for integration tests (no LLM, no quota).
// It runs inside the real jail via the real launcher. Behaviour comes from the
// FAKE_ACP_SCRIPT env var (JSON): { turns: Turn[] }. Each prompt consumes the next
// turn (per session, persisted under $HOME so session/load resumes the count).
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

interface Step {
  write?: { path: string; content: string };
  append?: { path: string; content: string };
  remove?: string;
  sleepMs?: number;
  shell?: string;                 // run synchronously (sh -c); output is reported in the reply
  timeoutMs?: number;             // for shell (default 60s)
  background?: string;            // spawn detached (sh -c) and do NOT wait: models a lingering background task
  crash?: boolean;                // exit the process mid-turn
  hang?: boolean;                 // never finish (until session/cancel)
}
interface Turn { match?: string; steps: Step[]; reply: string }

const script = JSON.parse(process.env.FAKE_ACP_SCRIPT ?? '{"turns":[]}') as { turns: Turn[] };
const stateFile = join(process.env.HOME ?? "/tmp", ".fake-acp-state.json");
const log = (m: string) => { try { appendFileSync(join(process.env.HOME ?? "/tmp", "fake-acp.log"), `${new Date().toISOString()} ${m}\n`); } catch { /* ignore */ } };

let cwd = process.cwd();
const cancelled = new Set<string>();

function send(msg: object): void { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n"); }
const update = (sessionId: string, u: object) => send({ method: "session/update", params: { sessionId, update: u } });
const say = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

function loadState(): Record<string, number> { try { return JSON.parse(readFileSync(stateFile, "utf8")); } catch { return {}; } }
function saveState(s: Record<string, number>): void { mkdirSync(dirname(stateFile), { recursive: true }); writeFileSync(stateFile, JSON.stringify(s)); }

async function runTurn(id: number | string, sessionId: string, promptText: string): Promise<void> {
  const st = loadState();
  let idx = st[sessionId] ?? 0;
  let turn: Turn | undefined = script.turns.find((t, i) => i >= idx && t.match !== undefined && promptText.includes(t.match));
  if (turn) idx = script.turns.indexOf(turn);
  else turn = script.turns.slice(idx).find((t) => t.match === undefined);
  if (turn) idx = script.turns.indexOf(turn);
  st[sessionId] = idx + 1;
  saveState(st);
  log(`prompt session=${sessionId} turn=${idx} text=${promptText.slice(0, 80).replace(/\n/g, " ")}`);
  if (!turn) { say(sessionId, "Nothing scripted for this prompt."); send({ id, result: { stopReason: "end_turn" } }); return; }
  const outputs: string[] = [];
  let n = 0;
  for (const s of turn.steps) {
    if (cancelled.has(sessionId)) break;
    const callId = `call-${Date.now()}-${n++}`;
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: callId, title: JSON.stringify(s).slice(0, 80), kind: "execute", status: "in_progress" });
    if (s.write) { const p = resolve(cwd, s.write.path); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s.write.content); }
    if (s.append) appendFileSync(resolve(cwd, s.append.path), s.append.content);
    if (s.remove) rmSync(resolve(cwd, s.remove), { force: true, recursive: true });
    if (s.sleepMs) await new Promise((r) => setTimeout(r, s.sleepMs));
    if (s.shell) { const r = spawnSync("/bin/sh", ["-c", s.shell], { cwd, encoding: "utf8", timeout: s.timeoutMs ?? 60_000 }); outputs.push(`$ ${s.shell}\nexit=${r.status}\n${(r.stdout + r.stderr).slice(0, 2000)}`); }
    if (s.background) { const c = spawn("/bin/sh", ["-c", s.background], { cwd, detached: true, stdio: "ignore" }); c.unref(); }
    if (s.crash) { log("crashing"); process.exit(9); }
    if (s.hang) { while (!cancelled.has(sessionId)) await new Promise((r) => setTimeout(r, 200)); }
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: callId, status: "completed" });
  }
  if (cancelled.has(sessionId)) { cancelled.delete(sessionId); send({ id, result: { stopReason: "cancelled" } }); return; }
  say(sessionId, turn.reply + (outputs.length ? `\n\n${outputs.join("\n")}` : ""));
  send({ id, result: { stopReason: "end_turn" } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try { msg = JSON.parse(line); } catch { continue; }
    const { id, method, params = {} } = msg;
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false } }, authMethods: [], agentInfo: { name: process.env.FAKE_ACP_AGENT_NAME ?? "fake-acp", version: "1.0.0" } } });
    else if (method === "session/new") { cwd = String(params.cwd ?? cwd); const sid = `fake-${Date.now().toString(36)}`; log(`new ${sid}`); send({ id, result: { sessionId: sid } }); }
    else if (method === "session/load") {
      cwd = String(params.cwd ?? cwd);
      // Test switch (P5B-N8): simulate a session that can no longer be loaded (the Agent SDK then falls back to a fresh session).
      if (existsSync(join(process.env.HOME ?? "/tmp", ".fake-fail-load"))) { log(`load-failed ${String(params.sessionId)}`); send({ id, error: { code: -32603, message: "session not found" } }); }
      else { log(`load ${String(params.sessionId)}`); send({ id, result: {} }); }
    }
    else if (method === "session/set_mode" || method === "session/set_model" || method === "session/set_config_option") { log(`config ${method} ${JSON.stringify(params)}`); send({ id, result: {} }); }
    else if (method === "session/prompt") {
      const text = ((params.prompt as { type: string; text?: string }[]) ?? []).map((p) => p.text ?? "").join("\n");
      void runTurn(id!, String(params.sessionId), text);
    } else if (method === "session/cancel") { cancelled.add(String(params.sessionId)); log("cancel"); }
    else if (id !== undefined) send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
});
process.stdin.on("end", () => process.exit(0));
if (!existsSync(dirname(stateFile))) mkdirSync(dirname(stateFile), { recursive: true });
