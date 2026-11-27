// Learning v1 (Stage 3a): running extraction over the home's own journals. Read-only on task journals (no repair,
// no snapshot); writes only candidate records and observations to the home's memory store, and only when the
// home is an opted-in disposable evaluation environment (learn.ts learningEnvironment).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { paths, supervisorHome, type SupervisorConfig } from "../config.ts";
import { Journal } from "../journal.ts";
import { MemoryStore } from "../memory.ts";
import { readClassifications, statusBySubject } from "../evidence/classification.ts";
import { assertNotHeldOut } from "../security/held-out.ts";
import { emptyTask, reduce, TERMINAL_MODES, type TaskState } from "../state.ts";
import { extractFromTask, type Extraction } from "./extract.ts";
import { applyExtraction, assertLearningEnabled, consolidate, type ApplyResult, type Consolidation, type LearningConfig } from "./learn.ts";

type Cfg = Pick<SupervisorConfig, "projects"> & { learning?: LearningConfig };

/** Pure read of one task: journal entries (never repaired) + the engineer's classifications. */
export function extractTask(taskId: string): Extraction {
  assertNotHeldOut(supervisorHome(), "Supervisor home");
  const file = join(paths.task(taskId), "journal.jsonl");
  if (!existsSync(file)) throw new Error(`unknown task ${taskId}`);
  const { entries } = Journal.readEntries(file, { repair: false });
  let s: TaskState = emptyTask();
  for (const e of entries) s = reduce(s, e);
  return extractFromTask(s, entries, statusBySubject(readClassifications()));
}

export function learnFromTask(store: MemoryStore, cfg: Cfg, taskId: string): ApplyResult {
  assertLearningEnabled(cfg);
  return applyExtraction(store, extractTask(taskId));
}

/** Every finished task in the home, then consolidation. Idempotent: safe to re-run after any interruption. */
export function sweep(store: MemoryStore, cfg: Cfg): { tasks: ApplyResult[]; consolidations: Consolidation[] } {
  assertLearningEnabled(cfg);
  store.recover();
  const ids = existsSync(paths.tasks()) ? readdirSync(paths.tasks()).filter((d) => existsSync(join(paths.task(d), "journal.jsonl"))).sort() : [];
  const tasks: ApplyResult[] = [];
  for (const id of ids) {
    const s = Journal.peek(paths.task(id), reduce, emptyTask);
    if (!TERMINAL_MODES.includes(s.mode)) continue;
    tasks.push(applyExtraction(store, extractTask(id)));
  }
  const orgOf = (p: string) => cfg.projects.find((x) => x.id === p)?.orgId;
  return { tasks, consolidations: consolidate(store, { professionId: cfg.learning?.professionId, orgOf, confidentialTerms: cfg.learning?.confidentialTerms, shareableProjects: cfg.learning?.shareableProjects, shareableOrgs: cfg.learning?.shareableOrgs }) };
}
