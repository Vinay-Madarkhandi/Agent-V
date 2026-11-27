// ACP binding for the Agent V front-end (Phase 2), on the official SDK
// (@agentclientprotocol/sdk 2.1.0, ACP protocol version 1, stable surface only).
//
// What it offers a client: initialize, session/new, session/load, session/prompt, session/cancel.
// What it uses from the client: session/update (messages, progress as tool calls, the plan as a todo list,
// available commands) and elicitation/create in FORM mode for every human decision.
// It never uses session/request_permission (clients may answer those automatically), never connects to MCP
// servers the client offers, never asks for files or terminals, and has no credentials.
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, RequestError, type AgentApp } from "@agentclientprotocol/sdk";
import { paths } from "../config.ts";
import { TransitionRefused } from "../lifecycle.ts";
import { acquireFileLock, LockHeldError } from "../util/lock.ts";
import { ensureDir } from "../util/fs.ts";
import type { Driver } from "../commands/commands.ts";
import { SupervisorAcpFrontend, type ClientPort, type FrontendOptions } from "./frontend.ts";

export const AGENT_NAME = "engineering-supervisor";

/** Builds the ACP agent app. The frontend's client port is bound to whichever connection is active. */
export function supervisorAcpAgent(o: FrontendOptions): AgentApp {
  let current: import("@agentclientprotocol/sdk").AgentContext | undefined;
  const ctx = () => { if (!current) throw new Error("no ACP connection"); return current; };
  const port: ClientPort = {
    message: (sessionId, text) => ctx().notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${text}\n\n` } } }),
    progress: (sessionId, p) => ctx().notify("session/update", { sessionId, update: { sessionUpdate: "tool_call", toolCallId: p.id, title: p.title, kind: p.kind, status: "completed" } }),
    plan: (sessionId, entries) => ctx().notify("session/update", { sessionId, update: { sessionUpdate: "plan", entries: entries.map((e) => ({ ...e, priority: "medium" as const })) } }),
    commands: (sessionId, commands) => ctx().notify("session/update", { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: commands.map((c) => ({ name: c.name, description: c.description, ...(c.hint ? { input: { hint: c.hint } } : {}) })) } }),
    form: async (sessionId, message, schema, signal) => {
      const r = await ctx().request("elicitation/create", { sessionId, mode: "form", message, requestedSchema: schema } as never, { signal } as never) as { action: string; content?: Record<string, unknown> | null };
      return r.action === "accept" ? { action: "accept", content: r.content ?? {} } : { action: r.action === "decline" ? "decline" : "cancel" };
    },
  };
  const fe = new SupervisorAcpFrontend(o, port);
  const refused = (e: unknown) => (e instanceof TransitionRefused ? new RequestError(-32002, e.message) : e);
  return agent({ name: AGENT_NAME })
    .onConnect((c) => { current = c.client; })
    .onRequest("initialize", ({ params }) => {
      fe.setClientCapabilities({ forms: !!(params.clientCapabilities as { elicitation?: { form?: unknown } } | undefined)?.elicitation?.form });
      return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
      agentInfo: { name: AGENT_NAME, title: "Agent V", version: o.version ?? "m1" },
      authMethods: [],
    };
    })
    .onRequest("session/new", async ({ params }) => fe.newSession({ cwd: params.cwd }))
    .onRequest("session/load", async ({ params }) => { try { await fe.loadSession({ sessionId: params.sessionId }); return {}; } catch (e) { throw refused(e); } })
    .onRequest("session/prompt", async ({ params }) => { try { return await fe.prompt({ sessionId: params.sessionId, prompt: params.prompt as { type: string; text?: string }[] }); } catch (e) { throw refused(e); } })
    .onNotification("session/cancel", ({ params }) => { fe.cancel({ sessionId: params.sessionId }); });
}

/** Serve the agent over stdio (newline-delimited JSON-RPC). Nothing else may write to stdout. */
export async function serveAcpStdio(o: FrontendOptions): Promise<void> {
  const app = supervisorAcpAgent(o);
  const conn = app.connect(ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await conn.closed;
}

/**
 * Production engine driver: starts `agent-v run <task>` as a detached process (its own process group) so
 * that stopping, restarting or disconnecting the front-end never stops or restarts the engine or its workers.
 * The task's kernel lock is probed first; a task already being driven is never started twice.
 */
export function detachedRunDriver(cliPath: string, argvFor: (taskId: string) => string[] = (taskId) => ["--no-warnings", cliPath, "run", taskId]): Driver {
  return (taskId) => {
    try { acquireFileLock(join(paths.task(taskId), "lock"), { purpose: "acp drive probe" }).release(); } catch (e) {
      if (e instanceof LockHeldError) return "already-running";
      throw e;
    }
    ensureDir(join(paths.run(), "acp"));
    const log = openSync(join(paths.run(), "acp", `run-${taskId}.log`), "a", 0o600);
    const child = spawn(process.execPath, argvFor(taskId), { detached: true, stdio: ["ignore", log, log], env: process.env });
    child.unref();
    return "started";
  };
}
