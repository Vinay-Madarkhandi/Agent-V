// Centralized lifecycle transition policy (Phase 2, REL-01/REL-12). Every engineer command and the
// autonomous loop ask this module whether an operation is allowed in the task's current state.
// Pure: no I/O. The full matrix with preconditions, side effects, journal records, recovery and
// idempotency is documented in docs/ARCHITECTURE.md (task lifecycle).
import { isLegacyTask, TERMINAL_MODES, unresolvedDispatches, type TaskState, type WaitKind } from "./state.ts";

export type Command =
  | "run" | "approve" | "reject" | "answer" | "changes" | "budget" | "resume" | "release" | "handover"
  | "resolve" | "cancel" | "accept" | "remember" | "workspace-remove" | "finding" | "migrate";

export class TransitionRefused extends Error {}

/** Wait kinds that `resume` may end, and those that need a different, specific decision. */
export const RESUMABLE_WAITS: WaitKind[] = ["escalation", "release", "quota", "agent-unreachable"];
export const WAIT_GUIDANCE: Record<WaitKind, string> = {
  questions: "answer the open questions (`agent-v answer`)",
  escalation: "`agent-v resume` once the cause is addressed",
  release: "`agent-v resume` to take the repository lock back",
  "uncertain-dispatch": "decide the uncertain instruction (`agent-v resolve <task> <id> --rerun|--abandon`)",
  quota: "`agent-v resume` after the subscription window resets",
  "agent-unreachable": "`agent-v resume` once the Agent Server is reachable (in-flight work is reconciled first, never resent)",
};

const deliveryBusy = (s: TaskState) => !!s.delivery && ["approved", "applying", "applied", "uncertain"].includes(s.delivery.state);

/** Undefined when allowed; otherwise the reason it is refused (no state is changed by a refusal). */
export function refusal(cmd: Command, s: TaskState): string | undefined {
  const terminal = TERMINAL_MODES.includes(s.mode);
  // Phase 4 compatibility policy: a task created before Phase 3 (no requirement records) is never driven,
  // approved or delivered under rules it was not created with. It is migrated explicitly, or cancelled.
  const legacy = isLegacyTask(s);
  if (cmd === "migrate") return !legacy ? `task ${s.id} does not need migration` : terminal ? `task ${s.id} is ${s.mode}, which is final; nothing to migrate (retry it as a new task)` : undefined;
  if (legacy && !terminal && !["cancel", "remember"].includes(cmd)) {
    return `task ${s.id} was created before Phase 3 (no requirement records); it is not driven under rules it was not created with. Run \`agent-v task migrate ${s.id}\` (records R1, converts legacy records into structured ones and requires the plan to cover R1), or cancel it`;
  }
  // The only operation on a terminal task besides learning and cleanup: finishing an interrupted finalization
  // of an already-applied delivery (it never touches the delivery or any worker).
  const finishing = cmd === "accept" && s.mode === "Done" && s.delivery?.state === "applied";
  if (terminal && !finishing && !["remember", "workspace-remove"].includes(cmd)) {
    return `task ${s.id} is ${s.mode}, which is final; nothing can resume it. To retry the work, create a new task (\`agent-v task retry ${s.id}\`)`;
  }
  switch (cmd) {
    case "run":
      return undefined; // non-terminal: run reconciles in-flight work and drives only modes that allow it
    case "approve":
      if (s.mode !== "AwaitingApproval" || !s.plan || !["draft", "approved"].includes(s.plan.status)) return `task is ${s.mode}; nothing to approve`;
      return undefined;
    case "reject":
      if (s.mode !== "AwaitingApproval" || !s.plan || s.plan.status !== "draft") return `task is ${s.mode}; nothing to reject`;
      return undefined;
    case "answer":
      if (s.mode !== "Waiting" || s.wait !== "questions") return `task is ${s.mode}${s.wait ? ` (${s.wait})` : ""}; there are no open questions`;
      return undefined;
    case "changes":
      if (deliveryBusy(s)) return `delivery ${s.delivery!.state} in progress; finish it with \`agent-v accept\` first`;
      if (!["ReadyForReview", "Executing", "Waiting"].includes(s.mode)) return `task is ${s.mode}; changes can be requested from ReadyForReview, Executing or Waiting`;
      return undefined;
    case "budget":
    case "remember":
      return undefined;
    case "resume":
      if (s.mode === "Suspended") return undefined;
      if (s.mode === "Waiting" && s.wait && RESUMABLE_WAITS.includes(s.wait)) return undefined;
      if (s.mode === "Waiting" && s.wait) return `task is waiting for: ${WAIT_GUIDANCE[s.wait]}`;
      return `task is ${s.mode}; nothing to resume`;
    case "release":
      if (deliveryBusy(s)) return `delivery ${s.delivery!.state} in progress; the repository lock is needed to finish it`;
      if (!["Executing", "Waiting", "Suspended", "ReadyForReview"].includes(s.mode) || (s.mode === "Waiting" && s.wait === "release")) return `task is ${s.mode}${s.wait ? ` (${s.wait})` : ""}; nothing to release`;
      return undefined;
    case "handover":
      if (deliveryBusy(s)) return `delivery ${s.delivery!.state} in progress; finish it first`;
      if (!["Executing", "Waiting", "Suspended", "ReadyForReview"].includes(s.mode)) return `task is ${s.mode}; there is no worker session to hand over`;
      if (!s.workers.some((w) => w.role === "implementer" && (w.status === "active" || w.status === "unusable"))) return "there is no implementer session to hand over";
      return undefined;
    case "resolve":
      if (!unresolvedDispatches(s).length) return "no UNCERTAIN or SUPERSEDED instruction to resolve";
      return undefined;
    case "cancel":
      if (s.delivery && ["approved", "applying", "applied"].includes(s.delivery.state)) return `delivery ${s.delivery.state}: run \`agent-v accept\` to reconcile and finish it; it cannot be cancelled half-way`;
      return undefined;
    case "accept":
      if (s.mode !== "ReadyForReview" && !deliveryBusy(s)) return `task is ${s.mode}; only ReadyForReview can be accepted`;
      return undefined;
    case "finding":
      if (s.delivery && ["approved", "applying", "applied"].includes(s.delivery.state)) return `delivery ${s.delivery.state}: findings can no longer change the delivered artifact`;
      return undefined;
    case "workspace-remove":
      if (!terminal) return `task is ${s.mode}; cancel or finish it before removing its workspace`;
      return undefined;
  }
}

export function assertAllowed(cmd: Command, s: TaskState): void {
  const r = refusal(cmd, s);
  if (r) throw new TransitionRefused(r);
}
