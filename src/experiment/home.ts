// X0: disposable EXPERIMENT homes. Only the experiment broker creates them, each for one experiment run, in its own
// broker root. Two things are allowed ONLY in such a home, and refused everywhere else:
//   - the mechanical authorization stand-in (`by: "harness"` plan approvals): never the engineer's authorization;
//   - candidate skill artifacts in the Reasoner's and reviewer's context.
// A home is an experiment home only if it carries the broker's marker, is not the default professional home, and does
// not overlap held-out material. Learning v1 is never enabled in one (no `learning` config is written).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDefaultHome, supervisorHome } from "../config.ts";
import { heldOutOverlap } from "../security/held-out.ts";

export const EXPERIMENT_MARKER = "experiment-home.json";

export class NotAnExperimentHome extends Error {}

export function markExperimentHome(home: string, o: { experimentId: string; brokerRoot: string }): void {
  if (isDefaultHome(home)) throw new NotAnExperimentHome("the default professional home can never be an experiment home");
  writeFileSync(join(home, EXPERIMENT_MARKER), JSON.stringify({ kind: "disposable-experiment", createdBy: "experiment-broker", ...o }, null, 1));
}

export function isExperimentHome(home = supervisorHome()): boolean {
  const h = resolve(home);
  if (isDefaultHome(h) || heldOutOverlap(h)) return false;
  const f = join(h, EXPERIMENT_MARKER);
  if (!existsSync(f)) return false;
  try { return (JSON.parse(readFileSync(f, "utf8")) as { kind?: string }).kind === "disposable-experiment"; } catch { return false; }
}

export function assertExperimentHome(what: string): void {
  if (!isExperimentHome()) throw new NotAnExperimentHome(`${what} is allowed only in a disposable experiment home created by the experiment broker (this home: ${supervisorHome()})`);
}
