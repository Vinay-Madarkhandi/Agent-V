// Typed action model. The Reasoner PROPOSES one action; policy.ts DECIDES.
import type { Criterion, DecisionKind, Plan, WorkerRole } from "./state.ts";
import { REASONER_MEMORY_KINDS } from "./memory.ts";

export const ACTION_TYPES = [
  "INVESTIGATE", "ASK_USER", "PROPOSE_PLAN", "DELEGATE", "CONTINUE_SESSION", "REQUEST_REVIEW",
  "RUN_VERIFICATION", "REVISE_PLAN", "UPDATE_MEMORY", "ESCALATE", "COMPLETE",
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export interface PlanPayload {
  approach: string;
  steps: string[];
  /** Revisions are assigned by the Supervisor; anything the Reasoner sends there is ignored. */
  criteria: Omit<Criterion, "revision">[];
  touchSet: string[];
  risks: string[];
  alternatives: { option: string; rejectedBecause: string }[];
  memoryCited: string[];
  memoryNotApplied: { id: string; reason: string }[];
  facts?: string[];
  assumptions?: NonNullable<Plan["assumptions"]>;
  proposedChanges?: NonNullable<Plan["proposedChanges"]>;
  configReferences?: NonNullable<Plan["configReferences"]>;
  unresolvedDecisions?: NonNullable<Plan["unresolvedDecisions"]>;
}

export interface MemoryPayload {
  kind: (typeof REASONER_MEMORY_KINDS)[number];
  title: string;
  statement: string;
  rationale: string;
  appliesWhen: string;
  generality: "case" | "default" | "rule";
}

export interface Action {
  type: ActionType;
  rationale: string;
  questions?: { text: string; whyNeeded: string; kind?: DecisionKind }[];
  plan?: PlanPayload;
  instruction?: string;
  engine?: "claude" | "fake";
  role?: WorkerRole;
  /**
   * P5B-N5: REQUEST_REVIEW must state its scope. "full": the reviewer assesses every requirement and criterion of
   * the candidate (the only review that is evidence for [diff]/[review] criteria and confirms [test] coverage).
   * "focused": a narrower check of reviewFocus only; never evidence for criteria. reviewFocus items are additional
   * review instructions; they never select or narrow the scope.
   */
  reviewScope?: "full" | "focused";
  reviewFocus?: string[];
  investigateQuestion?: string;
  memory?: MemoryPayload;
  escalation?: { reason: string; options: string[] };
  criteria?: { id: string; status: "met" | "unmet" | "unknown"; evidenceRefs: string[] }[];
}

const str = { type: "string" };
const strArr = { type: "array", items: str };

/** JSON schema passed to `claude -p --json-schema` (flat; semantic checks happen in policy). */
export const ACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["type", "rationale"],
  properties: {
    type: { type: "string", enum: [...ACTION_TYPES] },
    rationale: str,
    questions: { type: "array", items: { type: "object", additionalProperties: false, required: ["text", "whyNeeded", "kind"], properties: { text: str, whyNeeded: str, kind: { type: "string", enum: ["requirement", "business", "security", "architecture", "technical"] } } } },
    plan: {
      type: "object",
      additionalProperties: false,
      required: ["approach", "steps", "criteria", "touchSet", "risks", "alternatives", "memoryCited", "memoryNotApplied", "facts", "assumptions", "proposedChanges", "configReferences", "unresolvedDecisions"],
      properties: {
        approach: str,
        steps: strArr,
        criteria: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "text", "evidenceType", "requirementIds", "regression"], properties: { id: str, text: str, evidenceType: { type: "string", enum: ["test", "diff", "command", "review"] }, requirementIds: strArr, regression: { type: "boolean" } } } },
        facts: strArr,
        assumptions: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "text", "basis"], properties: { id: str, text: str, basis: str } } },
        proposedChanges: { type: "array", items: { type: "object", additionalProperties: false, required: ["path", "action", "reason"], properties: { path: str, action: { type: "string", enum: ["create", "modify", "delete"] }, reason: str } } },
        configReferences: { type: "array", items: { type: "object", additionalProperties: false, required: ["file", "key", "status", "valueSource"], properties: { file: str, key: str, status: { type: "string", enum: ["existing", "new"] }, valueSource: { type: "object", additionalProperties: false, required: ["kind", "ref"], properties: { kind: { type: "string", enum: ["existing", "requirement", "answer", "assumption"] }, ref: str } } } } },
        unresolvedDecisions: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "question", "kind"], properties: { id: str, question: str, kind: { type: "string", enum: ["requirement", "business", "security", "architecture", "technical"] } } } },
        touchSet: strArr,
        risks: strArr,
        alternatives: { type: "array", items: { type: "object", additionalProperties: false, required: ["option", "rejectedBecause"], properties: { option: str, rejectedBecause: str } } },
        memoryCited: strArr,
        memoryNotApplied: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "reason"], properties: { id: str, reason: str } } },
      },
    },
    instruction: str,
    engine: { type: "string", enum: ["claude", "fake"] },
    role: { type: "string", enum: ["implementer", "reviewer", "investigator"] },
    reviewScope: { type: "string", enum: ["full", "focused"] },
    reviewFocus: strArr,
    investigateQuestion: str,
    memory: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "title", "statement", "rationale", "appliesWhen", "generality"],
      properties: {
        kind: { type: "string", enum: [...REASONER_MEMORY_KINDS] },
        title: str, statement: str, rationale: str, appliesWhen: str,
        generality: { type: "string", enum: ["case", "default", "rule"] },
      },
    },
    escalation: { type: "object", additionalProperties: false, required: ["reason", "options"], properties: { reason: str, options: strArr } },
    criteria: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["id", "status", "evidenceRefs"], properties: { id: str, status: { type: "string", enum: ["met", "unmet", "unknown"] }, evidenceRefs: strArr } },
    },
  },
} as const;

/** Structural validation of untrusted JSON (the CLI's schema enforcement is not trusted blindly). */
export function parseAction(raw: unknown): { ok: true; action: Action } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "action is not an object" };
  const a = raw as Record<string, unknown>;
  if (typeof a.type !== "string" || !(ACTION_TYPES as readonly string[]).includes(a.type)) return { ok: false, error: `unknown action type ${String(a.type)}` };
  if (typeof a.rationale !== "string") return { ok: false, error: "missing rationale" };
  const allowedKeys = Object.keys(ACTION_SCHEMA.properties);
  const extra = Object.keys(a).filter((k) => !allowedKeys.includes(k));
  if (extra.length) return { ok: false, error: `unexpected fields: ${extra.join(", ")}` };
  return { ok: true, action: a as unknown as Action };
}
