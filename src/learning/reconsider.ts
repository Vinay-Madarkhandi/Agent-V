// Learning v1 (Stage 3a): staleness as RECONSIDERATION, never as expiry.
//
// A record is listed for the engineer's decision (keep, narrow, revise, supersede, invalidate) when checkable
// evidence says it may no longer hold:
//   technology-version     the project's current version of a technology differs from the one it was learned under
//   architecture           a file it describes changed or disappeared (digest recorded when learned)
//   superseding-decision   a NEWER active engineer record on the same subject says something different
//   contradictory-evidence the engineer's own words named it in a rejection or a confirmed defect, or a candidate
//                          on the same subject contradicts it
//   invalidated-assumption a record it depends on was invalidated or superseded
//   applicability          its declared technologies no longer occur in the project
//   outcome-association    it was applied in ≥2 tasks that later had confirmed escaped defects (an association,
//                          reported as such; never attribution)
//   review-due             its reviewAfter date passed. TIME ONLY PROMPTS REVIEW: it is labelled "time-only" and is
//                          never, on its own, a reason to treat a useful principle as stale.
// Nothing here changes a record. Retrieval separately treats a failed version or dependency condition as STALE
// (shown, never binding): memory/retrieval.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { scopesFor, type MemoryRecord, type MemoryStore, type ScopeContext } from "../memory.ts";
import { categoryOf, isBinding } from "../memory/model.ts";
import { terms } from "../memory/retrieval.ts";
import { jaccard, normalizeText } from "../util/misc.ts";
import { usageSummary } from "./learn.ts";
import { conditionFailures } from "./conditions.ts";
export { conditionFailures, technologyVersions, versionMatches } from "./conditions.ts";

export type TriggerKind = "technology-version" | "architecture" | "superseding-decision" | "contradictory-evidence" | "invalidated-assumption" | "applicability" | "outcome-association" | "review-due";
export interface Trigger { kind: TriggerKind; strength: "evidence" | "association" | "time-only"; detail: string }
export interface Reconsideration { id: string; title: string; scope: string; role: "binding" | "informational"; triggers: Trigger[] }

const digest = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const titleTerms = (r: MemoryRecord) => new Set(terms(r.title.replace(/^[A-Za-z -]+: /, "")));

export function reconsider(store: MemoryStore, ctx: ScopeContext & { repoPath?: string; technologies?: string[]; versions?: Record<string, string>; now?: Date }): Reconsideration[] {
  const now = ctx.now ?? new Date();
  const visible = store.list({ scopes: scopesFor(ctx), status: ["active"] }).filter((r) => r.kind !== "episode");
  const out: Reconsideration[] = [];
  for (const r of visible) {
    const t: Trigger[] = [];
    for (const f of conditionFailures(r, store, ctx.versions)) t.push({ kind: f.startsWith("learned under") ? "technology-version" : "invalidated-assumption", strength: "evidence", detail: f });
    for (const b of r.conditions?.basis ?? []) {
      if (!ctx.repoPath) continue;
      const p = join(ctx.repoPath, b.path);
      if (!existsSync(p)) t.push({ kind: "architecture", strength: "evidence", detail: `${b.path} no longer exists` });
      else if (digest(p) !== b.digest) t.push({ kind: "architecture", strength: "evidence", detail: `${b.path} changed since the record was learned` });
    }
    if (r.verify?.kind === "path-exists" && ctx.repoPath && !existsSync(join(ctx.repoPath, r.verify.path))) t.push({ kind: "architecture", strength: "evidence", detail: `${r.verify.path} no longer exists` });
    const newer = visible.filter((o) => o.id !== r.id && isBinding(o) && o.scope === r.scope && categoryOf(o.kind) === categoryOf(r.kind) && o.createdAt > r.createdAt && jaccard(titleTerms(o), titleTerms(r)) >= 0.5 && normalizeText(o.statement) !== normalizeText(r.statement));
    for (const o of newer) t.push({ kind: "superseding-decision", strength: "evidence", detail: `newer engineer record ${o.id} on the same subject says something different` });
    const u = usageSummary(store, r.id);
    for (const o of store.observations(r.id).filter((x) => x.kind === "contradicts")) t.push({ kind: "contradictory-evidence", strength: "evidence", detail: `${o.detail.by === "engineer" ? "the engineer's words" : "candidate"} in ${o.taskId ?? o.ref}: ${String(o.detail.text ?? o.detail.statement ?? "").slice(0, 160)}` });
    if (r.technologies?.length && ctx.technologies?.length && !r.technologies.some((x) => ctx.technologies!.map((y) => y.toLowerCase()).includes(x.toLowerCase())) && r.scope.startsWith("project:")) t.push({ kind: "applicability", strength: "evidence", detail: `declared technologies ${r.technologies.join(", ")} no longer occur in the project (${ctx.technologies.join(", ")})` });
    const bad = u.appliedThenEscapedDefect + u.appliedThenRejectedAtIntegration;
    if (bad >= 2) t.push({ kind: "outcome-association", strength: "association", detail: `applied in ${u.applied} task(s), ${u.appliedThenEscapedDefect} later with confirmed escaped defects and ${u.appliedThenRejectedAtIntegration} refused at project integration (association, not attribution)` });
    if (r.conditions?.reviewAfter && Date.parse(r.conditions.reviewAfter) < now.getTime()) t.push({ kind: "review-due", strength: "time-only", detail: `review date ${r.conditions.reviewAfter} passed; age alone is not evidence that it is wrong` });
    if (t.length) out.push({ id: r.id, title: r.title, scope: r.scope, role: isBinding(r) ? "binding" : "informational", triggers: t });
  }
  return out.sort((a, b) => Number(b.triggers.some((x) => x.strength === "evidence")) - Number(a.triggers.some((x) => x.strength === "evidence")) || a.id.localeCompare(b.id));
}
