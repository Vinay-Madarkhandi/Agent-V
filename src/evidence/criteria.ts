// Acceptance-criterion lifecycle (Phase 3, L13 / L16). Pure.
//
// A criterion keeps its id across plan versions. Its REVISION changes only when its meaning may have
// changed; evidence and reviews bind to (id, revision), so unrelated evidence survives a plan revision
// and a reworded-but-identical criterion keeps its evidence. Classification is deterministic and
// conservative: only differences in case, punctuation and whitespace count as a non-semantic wording
// change; any other edit (one word, the evidence type, the requirements it covers, its regression flag)
// is a semantic modification that needs fresh assessment.
import type { Criterion, Requirement } from "../state.ts";

export type CriterionChangeKind = "new" | "modified" | "wording" | "unchanged" | "removed";
export interface CriterionChange { id: string; change: CriterionChangeKind; fromRevision?: number; toRevision?: number }

import { normalizeText } from "../util/misc.ts";

const semanticKey = (c: Pick<Criterion, "text" | "evidenceType" | "requirementIds" | "regression">) =>
  JSON.stringify([normalizeText(c.text), c.evidenceType, [...(c.requirementIds ?? [])].sort(), !!c.regression]);

/**
 * Assign revisions to the proposed criteria relative to the last APPROVED criteria (the history the
 * engineer agreed to), and classify every change.
 */
export function reconcileCriteria(approved: Criterion[] | undefined, proposed: Omit<Criterion, "revision">[]): { criteria: Criterion[]; changes: CriterionChange[] } {
  const prev = new Map((approved ?? []).map((c) => [c.id, c]));
  const changes: CriterionChange[] = [];
  const criteria = proposed.map((c): Criterion => {
    const o = prev.get(c.id);
    if (!o) { changes.push({ id: c.id, change: "new", toRevision: 1 }); return { ...c, revision: 1 }; }
    const rev = o.revision ?? 1;
    if (semanticKey(o) !== semanticKey(c)) { changes.push({ id: c.id, change: "modified", fromRevision: rev, toRevision: rev + 1 }); return { ...c, revision: rev + 1 }; }
    changes.push({ id: c.id, change: o.text === c.text ? "unchanged" : "wording", fromRevision: rev, toRevision: rev });
    return { ...c, revision: rev };
  });
  const ids = new Set(proposed.map((c) => c.id));
  for (const o of approved ?? []) if (!ids.has(o.id)) changes.push({ id: o.id, change: "removed", fromRevision: o.revision ?? 1 });
  return { criteria, changes };
}

export const materialCriteriaChange = (changes: CriterionChange[]): boolean => changes.some((c) => c.change === "new" || c.change === "modified" || c.change === "removed");

/** Active requirements that no criterion of `criteria` covers (COVERAGE_MISSING). */
export function uncoveredRequirements(requirements: Requirement[] | undefined, criteria: Criterion[] | undefined): Requirement[] {
  const covered = new Set((criteria ?? []).flatMap((c) => c.requirementIds ?? []));
  return (requirements ?? []).filter((r) => r.status === "active" && !covered.has(r.id));
}

