// PURE classification of a dispatch intent from Agent Server state.
// Delivery facts this relies on (M0 S7/S8 + source review, see ARCHITECTURE §6.1):
//  - a message is persisted before POST /events returns; no event id is returned;
//  - execution is cursor-driven: an interrupted/crashed prompt is RE-PROMPTED on
//    the next run; a superseded prompt is marked prompted and never retried;
//  - a server crash mid-prompt leaves status=error with the inflight marker set.
// Hence: never resend when the nonce exists, and never /run while UNCERTAIN.
import type { DispatchIntent, DispatchState } from "../state.ts";
import type { ServerSnapshot } from "./agent-server.ts";

export interface Classification {
  state: DispatchState;
  messageId?: string;
  reason: string;
  /** A non-Supervisor message appeared on the worker conversation. */
  intervention?: { id: string; text: string }[];
  /** Safe next step for the caller (the policy may still refuse). */
  next: "none" | "resend" | "run" | "wait" | "human";
  /** "run" would re-prompt a message that may already have reached the worker (REL-07): only if proven harmless. */
  repeats?: boolean;
  result?: DispatchIntent["result"];
}

export function classify(intent: DispatchIntent, snap: ServerSnapshot): Classification {
  if (!snap.reachable) return { state: intent.state, reason: "Agent Server unreachable; delivery status unknown", next: "wait" };
  if (!snap.exists) {
    if (intent.kind === "create") return { state: "PLANNED", reason: "conversation does not exist; create is idempotent by id", next: "resend" };
    return { state: "UNCERTAIN", reason: "worker conversation no longer exists", next: "human" };
  }
  if (intent.kind === "create") return { state: "COMPLETED", reason: "conversation exists", next: "none" };

  if (!snap.message) {
    // Nonce absent from a reachable, existing conversation: the POST never landed.
    if (intent.state === "PLANNED" || intent.state === "SUBMITTING") return { state: "PLANNED", reason: "nonce not found on server: message never persisted", next: "resend" };
    return { state: "UNCERTAIN", reason: `intent was ${intent.state} but its message is missing from the event log`, next: "human" };
  }
  const m = snap.message.id;
  const a = snap.after ?? { finished: false, toolCalls: 0, foreignUserMessages: [], interrupted: false };
  const intervention = a.foreignUserMessages.length ? a.foreignUserMessages : undefined;
  const result = { finalText: a.finalText, errorCode: a.errorCode, detail: a.errorDetail, toolCalls: a.toolCalls };
  const status = snap.executionStatus;

  if (snap.lastPrompted === m && a.finished && status !== "running") return { state: "COMPLETED", messageId: m, reason: "cursor at message and finish observed", next: "none", result, intervention };
  if (snap.inflight === m && status === "running") return { state: "PROMPTING", messageId: m, reason: "worker executing this message", next: "wait", intervention };
  if (snap.inflight === m && status === "error") return { state: "UNCERTAIN", messageId: m, reason: "server stopped while this message was being executed; side effects may be partial", next: "human", result, intervention };
  if (snap.lastPrompted && snap.lastPrompted !== m && !a.finished && snap.inflight !== m && (intervention || a.interrupted)) {
    return { state: "SUPERSEDED", messageId: m, reason: "another message replaced this instruction before it finished", next: "human", result, intervention };
  }
  if (status === "error" && snap.lastPrompted !== m) {
    if (a.toolCalls === 0) return { state: "FAILED", messageId: m, reason: `worker error before any tool activity (${a.errorCode ?? "error"})`, next: "run", repeats: true, result, intervention };
    return { state: "UNCERTAIN", messageId: m, reason: `worker error after ${a.toolCalls} tool call(s) (${a.errorCode ?? "error"}); side effects may be partial`, next: "human", result, intervention };
  }
  if (status === "paused" && snap.lastPrompted !== m) {
    if (a.toolCalls === 0 && !intervention) return { state: "PERSISTED", messageId: m, reason: "paused before execution started", next: "run", repeats: true, intervention };
    return { state: "UNCERTAIN", messageId: m, reason: `interrupted after ${a.toolCalls} tool call(s); the server would re-prompt it on the next run`, next: "human", result, intervention };
  }
  if (snap.lastPrompted !== m && snap.inflight !== m) return { state: "PERSISTED", messageId: m, reason: "persisted but not yet executed", next: "run", intervention };
  return { state: "PROMPTING", messageId: m, reason: `waiting (status=${status})`, next: "wait", intervention };
}
