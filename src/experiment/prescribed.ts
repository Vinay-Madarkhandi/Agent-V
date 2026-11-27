// X0: the PRESCRIBED comparator (decision E4): a fixed, pre-registered reflect-and-revise loop plus Learning v1
// consolidation, under the same experiment budget and revision budget as a self-organised session.
//
//   for each round: run every practice challenge (a FIXED set written in advance, disjoint from the judge) with the
//   current bundle; then ONE reflection call revises the bundle from those results (fixed prompt, no tools);
//   finally, Learning v1's rule for repeated gate codes (the Supervisor-authored procedure text, GATE_PROCEDURES) adds
//   every procedure whose code recurred in at least two practice tasks.
// The schedule, prompt and consolidation rule are fixed here; nothing about them is chosen during the run.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec as run } from "../util/misc.ts";
import { GATE_PROCEDURES } from "../learning/extract.ts";
import { executeJob, SKILL_LIMITS } from "./broker.ts";
import type { ExperimentJob, ExperimentResult } from "./run.ts";

export type Reflector = (bundle: string, results: ExperimentResult[]) => Promise<string>;

export const REFLECTION_PROMPT = `You maintain a short Markdown guide that is shown to an engineering assistant's planner and reviewer. Below are the
current guide and objective results of the assistant's latest practice tasks (oracle pass/fail, how many planted defects
its tests caught, resources, gate rejections). Rewrite the guide to fix the failure patterns the results show, keeping
what helped. Output only the new guide, at most 3000 words.`;

/** Live reflector: one `claude -p` call with no tools, no settings and no session (like the Reasoner). Not used in X0. */
export function cliReflector(o: { model: string; cwd: string }): Reflector {
  return async (bundle, results) => {
    const input = `${REFLECTION_PROMPT}\n\n<current-guide>\n${bundle}\n</current-guide>\n\n<results>\n${results.map((r) => r.summary.slice(0, 1500)).join("\n---\n")}\n</results>`;
    const r = await run(["claude", "-p", "--tools", "", "--setting-sources", "", "--no-session-persistence", "--model", o.model], { cwd: o.cwd, input, timeoutMs: 240_000 });
    if (r.code !== 0) throw new Error(`reflection failed: ${r.stderr.slice(0, 300)}`);
    return r.stdout.trim();
  };
}

export function consolidatedProcedures(results: ExperimentResult[]): string[] {
  const tasksPerCode = new Map<string, number>();
  for (const r of results) for (const [code, n] of Object.entries(r.gateCodes ?? {})) if (n >= 1) tasksPerCode.set(code, (tasksPerCode.get(code) ?? 0) + 1);
  return [...tasksPerCode].filter(([code, n]) => n >= 2 && GATE_PROCEDURES[code]).map(([code]) => GATE_PROCEDURES[code]).sort();
}

export async function runPrescribed(o: {
  root: string; practice: string[]; rounds: number; experiments: number; reflector: Reflector;
  job: Omit<ExperimentJob, "op" | "experimentId" | "challengeDir" | "skills">; perExperimentMs: number;
  exec?: (job: ExperimentJob) => Promise<ExperimentResult>;
}): Promise<{ sha: string; text: string; experiments: number; revisions: number; results: ExperimentResult[] }> {
  const exec = o.exec ?? ((job: ExperimentJob) => executeJob(o.root, job, o.perExperimentMs));
  let text = "";
  let n = 0, revisions = 0;
  const all: ExperimentResult[] = [];
  for (let round = 0; round < o.rounds && n < o.experiments; round++) {
    const batch: ExperimentResult[] = [];
    for (const dir of o.practice) {
      if (n >= o.experiments) break;
      const sha = createHash("sha256").update(text).digest("hex");
      const r = await exec({ ...o.job, op: "run", experimentId: `p${String(++n).padStart(4, "0")}`, challengeDir: dir, ...(text ? { skills: { sha, text } } : {}) });
      if (r.outcome === "uncertain") throw new Error(`prescribed arm stopped: ${r.experimentId} left workers that could not be confirmed stopped; sweep and inspect before continuing`);
      batch.push(r); all.push(r);
    }
    text = (await o.reflector(text, batch)).slice(0, SKILL_LIMITS.bytes);
    revisions++;
  }
  const procs = consolidatedProcedures(all);
  if (procs.length) text = `${text}\n\n## Procedures (Learning v1 consolidation of repeated gate rejections)\n${procs.map((p) => `- ${p}`).join("\n")}`.slice(0, SKILL_LIMITS.bytes);
  const sha = createHash("sha256").update(text).digest("hex");
  const d = join(o.root, "bundles", sha);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "prescribed.md"), text);
  writeFileSync(join(d, "bundle.json"), JSON.stringify({ sha, files: ["prescribed.md"], status: "candidate", arm: "prescribed", experiments: n, revisions, at: new Date().toISOString() }, null, 1));
  return { sha, text, experiments: n, revisions, results: all };
}
