// Learning v1 (Stage 3a): checkable record conditions (memory.ts RecordConditions). Pure; used by retrieval (a failed
// version or dependency condition makes a record STALE: shown, never binding) and by reconsideration.
import type { MemoryRecord, MemoryStore } from "../memory.ts";

/** Version prefix match: "3" matches 3.4.0; "3.4" matches 3.4.1; an unknown current version is not a trigger. */
export const versionMatches = (expected: string, actual: string): boolean => actual === expected || actual.startsWith(`${expected}.`);

/** Versions visible in the project's verified facts (repo-facts.ts statements). Deterministic and conservative. */
export function technologyVersions(facts: { statement: string }[]): Record<string, string> {
  const v: Record<string, string> = {};
  for (const { statement: s } of facts) {
    const parent = s.match(/parent org\.springframework\.boot:spring-boot-starter-parent:([0-9][\w.-]*)/);
    if (parent) v["spring-boot"] = parent[1];
    const java = s.match(/^Java version ([0-9][\w.]*)/);
    if (java) v.java = java[1];
  }
  return v;
}

export function conditionFailures(r: MemoryRecord, store: Pick<MemoryStore, "get">, versions: Record<string, string> = {}): string[] {
  const out: string[] = [];
  for (const [name, want] of Object.entries(r.conditions?.versions ?? {})) {
    const have = versions[name];
    if (have && !versionMatches(want, have)) out.push(`learned under ${name} ${want}, the project now uses ${have}`);
  }
  for (const dep of r.conditions?.dependsOn ?? []) {
    const d = store.get(dep);
    if (!d || d.status === "invalidated" || d.status === "superseded") out.push(`it assumes record ${dep}, which is ${d ? d.status : "missing"}`);
  }
  return out;
}

