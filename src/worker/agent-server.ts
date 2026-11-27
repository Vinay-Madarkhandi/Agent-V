// Worker adapter over the existing OpenHands Agent Server (REST via the pinned
// typescript-client) and its ACP bridge. One conversation = one logical session.
import { readFileSync } from "node:fs";
import { ConversationClient } from "@openhands/typescript-client/clients";
import type { DispatchIntent, WorkerRole } from "../state.ts";

export interface ServerSnapshot {
  reachable: boolean;
  exists: boolean;
  executionStatus?: string;
  lastUserMessageId?: string;
  inflight?: string | null;
  lastPrompted?: string | null;
  acpSessionId?: string;
  /** Present when the intent's nonce was looked up. */
  message?: { id: string; index: number };
  /** Events after the message (in log order). */
  after?: { finished: boolean; finalText?: string; errorCode?: string; errorSource?: string; errorDetail?: string; toolCalls: number; foreignUserMessages: { id: string; text: string }[]; interrupted: boolean };
}

export interface WorkerAdapter {
  create(o: { conversationId: string; acpServer: "claude-code" | "custom"; acpCommand: string[]; cwd: string; tags: Record<string, string>; title: string }): Promise<{ created: boolean }>;
  /** Persist a message WITHOUT running (run:false); the Supervisor triggers /run explicitly. */
  queue(conversationId: string, text: string): Promise<void>;
  run(conversationId: string): Promise<"started" | "already-running">;
  interrupt(conversationId: string): Promise<void>;
  snapshot(conversationId: string, intent?: Pick<DispatchIntent, "nonce">, knownNonces?: string[]): Promise<ServerSnapshot>;
  title(conversationId: string, title: string): Promise<void>;
  /** Every user message on the conversation with its Supervisor nonce, if any. */
  userMessages(conversationId: string): Promise<{ id: string; nonce?: string; text: string }[]>;
}

interface Ev { id: string; kind?: string; source?: string; timestamp?: string; sender?: string | null; llm_message?: { content?: { text?: string }[] }; action?: { kind?: string; message?: string }; tool_name?: string; code?: string; detail?: string; status?: string }

const textOf = (e: Ev) => (e.llm_message?.content ?? []).map((c) => c.text ?? "").join("\n");
export const NONCE_RE = /\[sv:([A-Za-z0-9-]+)\]/;

export class AgentServerWorker implements WorkerAdapter {
  private c?: ConversationClient;
  private url: string;
  private apiKeyFile: string;
  constructor(url: string, apiKeyFile: string) {
    this.url = url;
    this.apiKeyFile = apiKeyFile;
  }

  /** Lazy: planning and memory work without a reachable Agent Server; only worker operations need it. */
  private get client(): ConversationClient {
    if (!this.c) {
      let apiKey: string;
      try { apiKey = readFileSync(this.apiKeyFile, "utf8").trim(); } catch { throw new Error(`Agent Server key file not readable at ${this.apiKeyFile} (configure with \`agent-v config agent-server <url> <keyFile>\`)`); }
      this.c = new ConversationClient({ host: this.url, apiKey, timeout: 30_000 });
    }
    return this.c;
  }

  async create(o: { conversationId: string; acpServer: "claude-code" | "custom"; acpCommand: string[]; cwd: string; tags: Record<string, string>; title: string }): Promise<{ created: boolean }> {
    // No initial_message: on the idempotent re-create path the server would drop it (M1 baseline C6/§6).
    await this.client.createConversation({
      conversation_id: o.conversationId,
      agent_settings: { agent_kind: "acp", acp_server: o.acpServer, acp_command: o.acpCommand },
      workspace: { kind: "LocalWorkspace", working_dir: o.cwd },
      tags: o.tags,
      autotitle: false,
    });
    await this.title(o.conversationId, o.title).catch(() => undefined);
    return { created: true };
  }

  async title(conversationId: string, title: string): Promise<void> {
    await this.client.updateConversation(conversationId, { title });
  }

  async queue(conversationId: string, text: string): Promise<void> {
    await this.client.sendEvent(conversationId, { role: "user", content: [{ type: "text", text }] }, { run: false });
  }

  async run(conversationId: string): Promise<"started" | "already-running"> {
    try {
      await this.client.runConversation(conversationId);
      return "started";
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 409) return "already-running";
      throw e;
    }
  }

  async interrupt(conversationId: string): Promise<void> {
    await this.client.interruptConversation(conversationId);
  }

  private async events(conversationId: string): Promise<Ev[]> {
    const out: Ev[] = [];
    let pageId: string | undefined;
    do {
      const page = await this.client.searchEvents(conversationId, { limit: 100, sort_order: "TIMESTAMP", ...(pageId ? { page_id: pageId } : {}) });
      out.push(...((page.items ?? []) as unknown as Ev[]));
      pageId = page.next_page_id ?? undefined;
    } while (pageId);
    return out;
  }

  async userMessages(conversationId: string): Promise<{ id: string; nonce?: string; text: string }[]> {
    return (await this.events(conversationId))
      .filter((e) => e.kind === "MessageEvent" && e.source === "user")
      .map((e) => ({ id: e.id, nonce: NONCE_RE.exec(textOf(e))?.[1], text: textOf(e).slice(0, 500) }));
  }

  async snapshot(conversationId: string, intent?: Pick<DispatchIntent, "nonce">, knownNonces: string[] = []): Promise<ServerSnapshot> {
    let info: Record<string, unknown>;
    try {
      info = (await this.client.getConversation(conversationId)) as unknown as Record<string, unknown>;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 404) return { reachable: true, exists: false };
      return { reachable: false, exists: false };
    }
    const agentState = (info.agent_state ?? {}) as Record<string, unknown>;
    const snap: ServerSnapshot = {
      reachable: true,
      exists: true,
      executionStatus: String(info.execution_status ?? ""),
      lastUserMessageId: info.last_user_message_id as string | undefined,
      inflight: (agentState.acp_inflight_prompt_user_message_id as string | undefined) ?? null,
      lastPrompted: (agentState.acp_last_prompt_user_message_id as string | undefined) ?? null,
      acpSessionId: agentState.acp_session_id as string | undefined,
    };
    if (!intent) return snap;
    let events: Ev[];
    try { events = await this.events(conversationId); } catch { return { ...snap, reachable: false }; }
    const index = events.findIndex((e) => e.kind === "MessageEvent" && e.source === "user" && textOf(e).includes(`[sv:${intent.nonce}]`));
    if (index < 0) return snap;
    snap.message = { id: events[index].id, index };
    const after = events.slice(index + 1);
    const res: NonNullable<ServerSnapshot["after"]> = { finished: false, toolCalls: 0, foreignUserMessages: [], interrupted: false };
    for (const e of after) {
      if (e.kind === "MessageEvent" && e.source === "user") {
        const t = textOf(e);
        const m = NONCE_RE.exec(t);
        if (!m || !knownNonces.includes(m[1])) res.foreignUserMessages.push({ id: e.id, text: t.slice(0, 500) });
        else if (m[1] !== intent.nonce) break; // the next Supervisor instruction starts a new turn
      }
      if (e.kind === "ACPToolCallEvent") res.toolCalls++;
      if (e.kind === "InterruptEvent" || e.kind === "PauseEvent") res.interrupted = true;
      if (e.kind === "ActionEvent" && (e.action?.kind === "FinishAction" || e.tool_name === "finish")) { res.finished = true; res.finalText = e.action?.message ?? res.finalText; }
      if (e.kind === "MessageEvent" && e.source === "agent" && !res.finished) res.finalText = textOf(e);
      if (e.kind === "ConversationErrorEvent" || e.kind === "AgentErrorEvent") {
        // Keep the agent's specific code (e.g. ACPStartupTimeout) over the environment's generic wrapper (TimeoutError).
        if (!(res.errorCode && res.errorSource === "agent" && e.source === "environment")) { res.errorCode = e.code ?? "error"; res.errorSource = e.source; }
        res.errorDetail = String(e.detail ?? "").slice(0, 500);
      }
    }
    snap.after = res;
    return snap;
  }
}

export const tagsFor = (taskId: string, role: WorkerRole): Record<string, string> => ({ svtask: taskId.replace(/[^a-z0-9]/gi, "").toLowerCase(), svrole: role });
