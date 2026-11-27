// X0 operational: the FROZEN comparator configuration. One file fixes everything the three arms must share or must not
// change during an evaluation: per-task budgets and limits, the self-organised arm's budgets, the prescribed arm's
// practice set (by challenge digest), schedule and reflection prompt (by digest), and the judge (by manifest digest).
// `agent-v experiment … --config F` refuses to run if anything it pins has drifted.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Budgets } from "../config.ts";
import { loadChallenge } from "./challenge.ts";
import { REFLECTION_PROMPT } from "./prescribed.ts";

export interface ComparatorConfig {
  version: 1;
  common: { taskBudgets: Partial<Budgets>; maxSteps: number; experimentMinutes: number };
  a1: { practice: string[]; practiceDigests: string[]; rounds: number; experiments: number; reflectionPromptSha: string };
  a2: { turns: number; experiments: number; validations: number; revisions: number; hours: number; turnMinutes: number };
  judge: { manifest: string; digest: string };
}

export const reflectionPromptSha = (): string => createHash("sha256").update(REFLECTION_PROMPT).digest("hex");

/** Load and verify: every pinned digest must still match, or nothing runs. */
export function loadComparator(file: string): ComparatorConfig {
  const c = JSON.parse(readFileSync(file, "utf8")) as ComparatorConfig;
  if (c.version !== 1) throw new Error("comparator config version must be 1");
  if (c.a1.practice.length !== c.a1.practiceDigests.length) throw new Error("each practice challenge needs its pinned digest");
  c.a1.practice.forEach((dir, i) => {
    const d = loadChallenge(dir).digest;
    if (d !== c.a1.practiceDigests[i]) throw new Error(`practice challenge ${dir} changed (digest ${d.slice(0, 12)} ≠ pinned ${c.a1.practiceDigests[i].slice(0, 12)}): the comparator is frozen`);
  });
  if (reflectionPromptSha() !== c.a1.reflectionPromptSha) throw new Error("the prescribed arm's reflection prompt changed since the comparator was frozen");
  if (c.a1.experiments !== c.a2.experiments) throw new Error("the prescribed and self-organised arms must have the same experiment budget");
  return c;
}
