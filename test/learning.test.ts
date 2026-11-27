// Stage 3a: experiential learning v1, validated on SYNTHETIC engineering experiences: crafted task journals in a
// disposable Supervisor home (written fresh here, never derived from evaluation tasks, hidden tests, mutants or the
// reviewer benchmark). Deterministic; no model, no worker, no live quota. These tests demonstrate MECHANISM
// (what becomes a candidate, what is withheld, what binds, what is reconsidered); they cannot demonstrate that
// learning makes engineering better (that needs paired live runs on held-out tasks).
import { describe, expect, it, beforeEach, afterAll } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { Journal } from "../src/journal.ts";
import { DEFAULT_BUDGETS, paths } from "../src/config.ts";
import { emptyTask, reduce, TASK_STATE_SCHEMA, type TaskState } from "../src/state.ts";
import { MemoryRejected, MemoryStore, retrieve, type NewRecord } from "../src/memory.ts";
import { confirm, propose } from "../src/evidence/classification.ts";
import { extractTask, learnFromTask, sweep } from "../src/learning/run.ts";
import { acceptCandidate, learningEnvironment, LearningDisabled, pendingCandidates, projectSpecificTerms, recordIntegrationRejection, rejectCandidate, reviseRecord, usageSummary } from "../src/learning/learn.ts";
import { spawnSync } from "node:child_process";
import { reconsider } from "../src/learning/reconsider.ts";

const ON = { environment: "disposable-evaluation" as const, autoExtract: true, professionId: "java-backend", confidentialTerms: ["Zephyr"], shareableProjects: ["shop", "ledger"], shareableOrgs: ["acme", "globex"] };
const cfg = (learning: object | null = ON) => ({ projects: [{ id: "shop", orgId: "acme" }, { id: "ledger", orgId: "globex" }, { id: "intranet", orgId: "acme" }, { id: "fresh" }] as never, learning: (learning ?? undefined) as never });
let store: MemoryStore;
let n = 0;
const prevHome = process.env.SUPERVISOR_HOME;
beforeEach(() => { process.env.SUPERVISOR_HOME = mkdtempSync(join(tmpdir(), "sv-learn-")); store = new MemoryStore(paths.memory()); });
afterAll(() => { if (prevHome === undefined) delete process.env.SUPERVISOR_HOME; else process.env.SUPERVISOR_HOME = prevHome; });

const plan = (version: number, memoryCited: string[] = [], memoryNotApplied?: { id: string; reason: string }[]) => ({ plan: { version, approach: "model prose that must never become memory", steps: ["s"], criteria: [{ id: "AC1", text: "c", evidenceType: "test", requirementIds: ["R1"], revision: 1 }], touchSet: ["src/**"], risks: [], alternatives: [], memoryCited, ...(memoryNotApplied ? { memoryNotApplied } : {}), status: "draft" } });
function task(projectId: string, events: [string, object][], end: "Done" | "Cancelled" | "Executing" = "Done"): string {
  const id = `t-learn${String(++n).padStart(4, "0")}`;
  const j = new Journal<TaskState>(paths.task(id), reduce, emptyTask, 20, TASK_STATE_SCHEMA);
  j.load();
  j.append("task.created", { id, projectId, title: `synthetic task ${n}`, description: "d", constraints: [], budgets: DEFAULT_BUDGETS });
  j.append("requirement.recorded", { id: "R1", text: "do it", source: "task" });
  for (const [t, d] of events) j.append(t, d);
  if (end === "Done") { j.append("task.accepted", {}); j.append("mode.changed", { mode: "Done", reason: "accepted" }); }
  else if (end === "Cancelled") j.append("mode.changed", { mode: "Cancelled", reason: "stopped" });
  j.snapshot();
  return id;
}
const rejected = (reason: string, cited: string[] = []): [string, object][] => [["plan.proposed", plan(1, cited)], ["plan.rejected", { version: 1, reason }], ["plan.proposed", plan(2)], ["plan.approved", { version: 2 }]];
const postGate = (rid: string, text: string): [string, object][] => [["plan.proposed", plan(1)], ["plan.approved", { version: 1 }], ["mode.changed", { mode: "ReadyForReview", reason: "gate passed" }], ["requirement.recorded", { id: rid, text, source: "change-request", decisionId: `dec-${rid}` }]];
const rule = (o: Partial<NewRecord> & Pick<NewRecord, "title" | "statement">): NewRecord => ({ scope: "project:shop", kind: "convention", generality: "default", context: "c", rationale: "r", alternatives: [], appliesWhen: "", notWhen: "", authority: "user-stated", provenance: [{ kind: "test", at: "2026-01-01T00:00:00Z" }], tags: [], ...o });
const created = (r: ReturnType<typeof learnFromTask>) => r.candidates.filter((c) => c.outcome === "created").map((c) => store.get(c.id)!);

describe("learning environment (opt-in, disposable only)", () => {
  it("is off unless the home opted in, never in the default professional home, never over held-out material", () => {
    expect(learningEnvironment(cfg(null)).enabled).toBe(false);
    expect(() => learnFromTask(store, cfg(null), task("shop", rejected("Never log request bodies")))).toThrow(LearningDisabled);
    expect(learningEnvironment(cfg()).enabled).toBe(true);
    for (const defaultHome of [join(homedir(), ".openhands", "supervisor"), join(homedir(), ".agent-v")]) {
      process.env.SUPERVISOR_HOME = defaultHome;
      expect(learningEnvironment(cfg())).toMatchObject({ enabled: false, reason: expect.stringContaining("default professional home") });
    }
    // a home inside a configured held-out root (machine configuration, see src/security/held-out.ts)
    const heldOut = mkdtempSync(join(tmpdir(), "sv-learn-ho-"));
    const prevHeldOut = process.env.SUPERVISOR_HELD_OUT;
    process.env.SUPERVISOR_HELD_OUT = heldOut;
    try {
      process.env.SUPERVISOR_HOME = join(heldOut, "reviewer-benchmark", "home");
      expect(learningEnvironment(cfg())).toMatchObject({ enabled: false, reason: expect.stringContaining("held-out") });
    } finally {
      if (prevHeldOut === undefined) delete process.env.SUPERVISOR_HELD_OUT; else process.env.SUPERVISOR_HELD_OUT = prevHeldOut;
    }
  });
});

describe("extraction: only engineer decisions and confirmed observations become candidates", () => {
  it("turns a plan rejection into a project-scoped CANDIDATE with evidence, provenance, scope, applicability and uncertainty, never binding", () => {
    const id = task("shop", rejected("Do not add a new dependency for date parsing; use java.time"));
    const [c] = created(learnFromTask(store, cfg(), id));
    expect(c).toMatchObject({ status: "candidate", scope: "project:shop", kind: "correction", authority: "user-stated", statement: "Do not add a new dependency for date parsing; use java.time" });
    expect(c.learning).toMatchObject({ signal: "plan-rejection", evidence: [{ taskId: id, ref: "plan-v1", seq: expect.any(Number) }], uncertainty: "medium", transfer: "project-only" });
    expect(c.provenance[0]).toMatchObject({ taskId: id, kind: "learning:plan-rejection" });
    expect(JSON.stringify(c)).not.toContain("model prose"); // plan text is a claim, never knowledge
    expect(retrieve(store, { projectId: "shop" }, "date parsing dependency java.time").shownIds).not.toContain(c.id); // candidates never enter retrieval
  });

  it("withholds every uncertain observation; only an engineer-confirmed defect or preference becomes a candidate", () => {
    const id = task("shop", [...postGate("R2", "Return 404 for unknown orders"), ["requirement.recorded", { id: "R3", text: "Add Cache-Control: no-store", source: "change-request" }], ["requirement.recorded", { id: "R4", text: "Prefer records over Lombok", source: "change-request" }], ["requirement.recorded", { id: "R5", text: "Maybe paginate", source: "change-request" }], ["requirement.recorded", { id: "R6", text: "Check under load", source: "change-request" }], ["requirement.recorded", { id: "R7", text: "Rename the field", source: "change-request" }]]);
    const subj = (ref: string) => ({ taskId: id, kind: "change-request" as const, ref });
    confirm({ subject: subj("R2"), class: "confirmed-defect", rationale: "AC2 required 404; the delivered code returned 500" });
    const p3 = propose({ subject: subj("R3"), class: "changed-requirement", rationale: "not in the approved requirements", evidence: ["no mention before R3"], by: "test-agent" });
    confirm({ proposalId: p3.id, rationale: "agreed: new requirement" });
    confirm({ subject: subj("R4"), class: "changed-preference", rationale: "style only" });
    confirm({ subject: subj("R5"), class: "potential-defect", rationale: "unclear" });
    confirm({ subject: subj("R6"), class: "inconclusive", rationale: "needs a load test" });
    propose({ subject: subj("R7"), class: "confirmed-defect", rationale: "agent thinks so", evidence: ["x"], by: "test-agent" }); // proposal only
    const r = learnFromTask(store, cfg(), id);
    const made = created(r);
    expect(made.map((m) => [m.learning!.signal, m.kind, m.authority])).toEqual([["escaped-defect", "lesson", "verified"], ["changed-preference", "preference", "user-stated"]]);
    expect(made[0].statement).toContain("Return 404 for unknown orders");
    expect(made[0].learning!.uncertainty).toBe("low");
    expect(r.withheld.map((w) => [w.ref, w.why.split(":")[0]])).toEqual([["R3", "changed requirement"], ["R5", "classified potential-defect"], ["R6", "classified inconclusive"], ["R7", "only an agent proposal exists; the engineer has not classified it"]]);
    expect(made.every((m) => m.status === "candidate")).toBe(true);
  });

  it("distinguishes dismissal dispositions: false positive, changed requirement, preference, trade-off, explicit risk acceptance", () => {
    const f = (id: string) => ({ id, text: `reviewer claim ${id}`, raisedBy: "rev", candidateId: "c1", status: "open" });
    const review = { id: "rv1", candidateId: "c1", artifactSha: "a", outcome: "blocking", blocking: [], nonBlocking: [], findings: ["F1", "F2", "F3", "F4", "F5", "F6"].map(f) };
    const id = task("shop", [["plan.proposed", plan(1)], ["plan.approved", { version: 1 }], ["review.recorded", review],
      ...["F1:false-positive:the null check exists upstream", "F2:changed-requirement:R2 removed that field", "F3:preference:we prefer explicit loops here", "F4:accepted-trade-off:N+1 acceptable for 20 rows", "F5:risk-accepted:no rate limit on the internal endpoint for now", "F6::legacy dismissal"].map((x) => { const [fid, disp, reason] = x.split(":"); return ["finding.dismissed", { id: fid, reason, decisionId: `d-${fid}`, ...(disp ? { disposition: disp } : {}) }] as [string, object]; })]);
    const r = learnFromTask(store, cfg(), id);
    const made = created(r);
    expect(made.map((m) => [m.kind, m.tags.at(-1)])).toEqual([["lesson", "false-positive"], ["preference", "preference-difference"], ["decision", "trade-off"], ["decision", "risk-acceptance"]]);
    expect(made[3]).toMatchObject({ notWhen: expect.stringContaining("any other task"), learning: { uncertainty: "high" } });
    expect(made.every((m) => m.rationale && m.context.includes("dismissed by the engineer as"))).toBe(true);
    expect(r.withheld.map((w) => w.ref)).toEqual(["F2", "F6"]);
    expect(r.withheld[0].why).toContain("not evidence that the reviewer was wrong");
  });

  it("turns a repeated gate rejection code into an INFERRED procedure candidate with Supervisor-authored text", () => {
    const g = (code: string) => ["gate.rejected", { stateId: "s", at: "2026-01-01T00:00:00Z", signature: code, problems: [{ code, message: "the model said something long", requiresWorkerExecution: false, requiresVerification: true, requiresReview: false, correctableWithoutExecution: false }] }] as [string, object];
    const [c] = created(learnFromTask(store, cfg(), task("shop", [g("VERIFICATION_STALE"), g("VERIFICATION_STALE"), g("REVIEW_MISSING")])));
    expect(c).toMatchObject({ kind: "procedure", authority: "inferred", statement: expect.stringMatching(/^Re-run verification after the last change/) });
    expect(c.statement).not.toContain("the model said");
  });
});

describe("consolidation, transfer and confidentiality", () => {
  it("consolidates the same lesson from independent tasks into one candidate; accepting it makes it a DEFAULT in the next task's retrieval", () => {
    const a = task("shop", rejected("Validate request payloads with Bean Validation annotations, not manual checks"));
    const b = task("shop", rejected("Validate request payloads with Bean Validation annotations rather than manual checks"));
    task("shop", rejected("Validate request payloads with Bean Validation annotations, not manual checks"), "Executing"); // unfinished: not learned from
    const s1 = sweep(store, cfg());
    const cons = s1.consolidations.filter((c) => c.scope === "project:shop");
    expect(cons).toHaveLength(1);
    expect(cons[0]).toMatchObject({ outcome: "created", independentTasks: 2 });
    const rec = store.get(cons[0].id!)!;
    expect(rec).toMatchObject({ status: "candidate", kind: "procedure", authority: "inferred", generality: "default" });
    expect(rec.learning!.evidence.map((e) => e.taskId).sort()).toEqual([a, b]);
    // Idempotent and non-accumulating: a second sweep creates nothing.
    const before = store.list().length;
    const s2 = sweep(store, cfg());
    expect(store.list().length).toBe(before);
    expect(s2.tasks.flatMap((t) => t.candidates).every((c) => c.outcome !== "created")).toBe(true);
    expect(s2.consolidations[0].outcome).toBe("exists");
    // Nothing binds until the engineer accepts it.
    const q = "validate request payloads bean validation";
    expect(retrieve(store, { projectId: "shop" }, q).binding).toHaveLength(0);
    acceptCandidate(store, rec.id, { reason: "yes, project-wide" });
    const after = retrieve(store, { projectId: "shop" }, q);
    expect(after.binding.map((r) => r.id)).toEqual([rec.id]);
    expect(after.lines.binding[0]).toContain("DEFAULT");
  });

  it("proposes reusable professional knowledge only from generic text recurring in independent projects; confidential text never leaves its project", () => {
    task("shop", rejected("Never swallow exceptions in a catch block without logging them"));
    task("ledger", rejected("Never swallow exceptions in catch blocks without logging them"));
    task("shop", rejected("Route payouts through ZephyrPayoutClient at payouts.acme.internal"));
    task("ledger", rejected("Route payouts through ZephyrPayoutClient at payouts.acme.internal"));
    const { consolidations } = sweep(store, cfg());
    const reusable = consolidations.filter((c) => c.scope === "profession:java-backend");
    expect(reusable.map((c) => c.outcome).sort()).toEqual(["created", "not-transferable"]);
    const blocked = reusable.find((c) => c.outcome === "not-transferable")!;
    expect(blocked.blockedTerms).toEqual(expect.arrayContaining(["ZephyrPayoutClient", "payouts.acme.internal"]));
    const ok = store.get(reusable.find((c) => c.outcome === "created")!.id!)!;
    expect(ok.learning).toMatchObject({ transfer: "proposed-reusable" });
    expect(ok.context).not.toMatch(/synthetic task|shop|ledger/); // no project context travels with it
    // Accepting the generic one makes it visible to a THIRD project with the profession; the confidential one is in no other project.
    expect(() => acceptCandidate(store, ok.id, { reason: "general Java practice" })).toThrow(/state where it applies/); // reusable never applies everywhere by default
    const accepted = acceptCandidate(store, ok.id, { reason: "general Java practice", appliesWhen: "Java code with catch blocks" });
    expect(accepted).toMatchObject({ scope: "profession:java-backend", authority: "user-confirmed", appliesWhen: "Java code with catch blocks" });
    const fresh = retrieve(store, { projectId: "fresh", professions: ["java-backend"] }, "catch block exceptions logging swallow");
    expect(fresh.binding.map((r) => r.id)).toEqual([accepted.id]);
    expect(retrieve(store, { projectId: "fresh", professions: ["java-backend"] }, "rename a field in a properties file").binding).toEqual([]); // its condition is not met
    const all = JSON.stringify(store.list({ scopes: ["user", "profession:java-backend", "org:globex", "project:ledger", "project:fresh"] }));
    expect(all.includes("payouts.acme.internal") && !store.list({ scopes: ["project:ledger"] }).some((r) => r.statement.includes("Zephyr") && r.scope !== "project:ledger")).toBe(true);
    expect(store.list({ scopes: ["user", "profession:java-backend", "project:fresh"] }).some((r) => /Zephyr|acme/.test(JSON.stringify(r)))).toBe(false);
    // The engineer cannot widen confidential text by accident either.
    const conf = pendingCandidates(store).find((r) => r.scope === "project:shop" && r.statement.includes("Zephyr"))!;
    expect(() => acceptCandidate(store, conf.id, { reason: "widen", scope: "profession:java-backend", appliesWhen: "payouts" })).toThrow(/project-specific text/);
  });

  it("enforces transfer policy explicitly, not only by wording: authorization, organization, source authority, kind and applicability", () => {
    const lesson = "Never swallow exceptions in a catch block without logging them";
    task("shop", rejected(lesson)); task("ledger", rejected(lesson));
    const run = (learning: object) => sweep(store, cfg(learning)).consolidations.find((c) => c.scope === "profession:java-backend")!;
    // Generic text, but no project authorized to share: refused by policy, whatever the wording.
    let c = run({ ...ON, shareableProjects: [], shareableOrgs: [] });
    expect(c).toMatchObject({ outcome: "not-transferable" });
    expect(c.blockedTerms).toBeUndefined();
    expect(c.blockedBy!.join(" ")).toMatch(/project shop is not authorized.*organization acme/);
    // Projects authorized, one organization not: still refused.
    c = run({ ...ON, shareableOrgs: ["acme"] });
    expect(c.blockedBy).toEqual(["organization globex (project ledger) is not authorized to share knowledge (learning.shareableOrgs)"]);
    // Contextual kinds never transfer, even when authorized and generic.
    const fx = (id: string) => ["finding.dismissed", { id, reason: "N+1 queries acceptable for small pages", decisionId: `d-${id}`, disposition: "accepted-trade-off" }] as [string, object];
    const rv = { id: "rv", candidateId: "c1", artifactSha: "a", outcome: "blocking", blocking: [], nonBlocking: [], findings: [{ id: "F1", text: "n+1", raisedBy: "rev", candidateId: "c1", status: "open" }] };
    task("shop", [["review.recorded", rv], fx("F1")]); task("ledger", [["review.recorded", rv], fx("F1")]);
    const all = sweep(store, cfg()).consolidations.filter((x) => x.scope === "profession:java-backend");
    expect(all.find((x) => x.blockedBy?.some((b) => b.includes("trade-off") || b.includes("decision")))).toBeTruthy();
    expect(all.filter((x) => x.outcome === "created").map((x) => store.get(x.id!)!.statement)).toEqual([lesson]);
    // An already-consolidated reusable candidate stays a candidate; widening a single project record obeys the same policy.
    const single = created(learnFromTask(store, cfg(), task("intranet", rejected("Always add a timeout to outbound HTTP calls"))))[0];
    expect(() => acceptCandidate(store, single.id, { reason: "x", scope: "profession:java-backend", appliesWhen: "outbound HTTP", shareableProjects: ["shop"], shareableOrgs: ["acme"], orgOf: () => "acme" })).toThrow(/project intranet is not authorized/);
  });

  it("never counts a task refused at project integration as a success, and the old confirm path cannot bypass learn accept", () => {
    const r = store.create(rule({ title: "Problem details", statement: "Return RFC 7807 problem details for errors" }));
    const t = task("shop", [["memory.retrieved", { ids: [r.id] }], ["plan.proposed", plan(1, [r.id])], ["plan.approved", { version: 1 }]]);
    learnFromTask(store, cfg(), t);
    expect(usageSummary(store, r.id)).toMatchObject({ appliedThenAccepted: 1, appliedThenRejectedAtIntegration: 0 });
    recordIntegrationRejection(store, { taskId: t, projectId: "p", reason: "project acceptance failed" });
    recordIntegrationRejection(store, { taskId: t, projectId: "p", reason: "project acceptance failed" }); // idempotent
    expect(usageSummary(store, r.id)).toMatchObject({ applied: 1, appliedThenAccepted: 0, appliedThenRejectedAtIntegration: 1 });
    const [c] = created(learnFromTask(store, cfg(), task("shop", rejected("Prefer constructor injection everywhere in this service"))));
    const cli = new URL("../src/cli.ts", import.meta.url).pathname;
    const res = spawnSync(process.execPath, [cli, "memory", "confirm", c.id], { env: { ...process.env }, encoding: "utf8" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("use `learn accept`");
    expect(store.get(c.id)!.status).toBe("candidate");
  });

  it("never shows one project's or organization's knowledge to another project's task", () => {
    const id = task("shop", rejected("Use the acme-billing retry policy of three attempts"));
    acceptCandidate(store, created(learnFromTask(store, cfg(), id))[0].id, { reason: "ok", generality: "default" });
    expect(retrieve(store, { projectId: "shop", orgId: "acme" }, "billing retry policy attempts").binding).toHaveLength(1);
    expect(retrieve(store, { projectId: "ledger", orgId: "globex" }, "billing retry policy attempts").shownIds).toEqual([]);
    expect(retrieve(store, { projectId: "intranet", orgId: "acme" }, "billing retry policy attempts").shownIds).toEqual([]); // same org, other project
    expect(projectSpecificTerms("Use src/main/java/com/acme/Billing.java and OrderService")).toEqual(expect.arrayContaining(["src/main/java/com/acme/Billing.java", "OrderService"]));
  });
});

describe("revision, rejection, invalidation and contradictions", () => {
  it("a rejected candidate is never proposed again; an invalidated record leaves retrieval and invalidates what assumes it", () => {
    const id = task("shop", rejected("Put DTO mapping in the controller"));
    const [c] = created(learnFromTask(store, cfg(), id));
    rejectCandidate(store, c.id, "mapping belongs in a mapper class");
    expect(learnFromTask(store, cfg(), id).candidates[0]).toMatchObject({ outcome: "previously-rejected", id: c.id });
    expect(pendingCandidates(store).map((r) => r.id)).not.toContain(c.id);
    const base = store.create(rule({ title: "Mapper classes", statement: "Map entities to DTOs in dedicated mapper classes" }));
    const dependent = store.create(rule({ title: "Mapper tests", statement: "Every mapper class gets a unit test", conditions: { dependsOn: [base.id] } }));
    expect(retrieve(store, { projectId: "shop" }, "mapper classes unit test dto").binding.map((r) => r.id).sort()).toEqual([base.id, dependent.id].sort());
    store.setStatus(base.id, "invalidated", "we moved to MapStruct");
    const r = retrieve(store, { projectId: "shop" }, "mapper classes unit test dto");
    expect(r.binding).toHaveLength(0);
    expect(r.stale.map((x) => x.id)).toEqual([dependent.id]);
    expect(reconsider(store, { projectId: "shop" }).find((x) => x.id === dependent.id)!.triggers[0]).toMatchObject({ kind: "invalidated-assumption", strength: "evidence" });
    const rev = reviseRecord(store, dependent.id, { statement: "Every MapStruct mapper gets a unit test", reason: "follow the new mapper approach" });
    expect(store.get(dependent.id)!.status).toBe("superseded");
    expect(store.get(rev.id)).toMatchObject({ status: "active", supersedes: [dependent.id] });
  });

  it("records contradictions on both sides and refuses to accept a contradicting candidate silently", () => {
    const old = store.create(rule({ title: "Injection style", statement: "Use constructor injection in Spring components" }));
    const id = task("shop", [["plan.proposed", plan(1, [old.id])], ["plan.rejected", { version: 1, reason: `Injection style: use field injection here; ${old.id} does not fit generated beans` }], ["plan.proposed", plan(2)], ["plan.approved", { version: 2 }]]);
    const [c] = created(learnFromTask(store, cfg(), id));
    expect(c.learning!.contradicts).toEqual([old.id]);
    const obs = store.observations(old.id);
    expect(obs.map((o) => o.kind).sort()).toEqual(["contradicts", "contradicts", "usage"]); // candidate conflict + the engineer's words naming it
    expect(obs.find((o) => o.detail.by === "engineer")!.ref).toBe("plan-v1");
    expect(reconsider(store, { projectId: "shop" }).find((x) => x.id === old.id)!.triggers.every((t) => t.kind === "contradictory-evidence")).toBe(true);
    expect(() => acceptCandidate(store, c.id, { reason: "x" })).toThrow(/contradicts active record/);
    const accepted = acceptCandidate(store, c.id, { reason: "generated beans need it", supersedes: [old.id], generality: "default" });
    expect(store.get(old.id)!.status).toBe("superseded");
    expect(store.get(c.id)!.status).toBe("superseded");
    expect(accepted).toMatchObject({ status: "active", authority: "user-confirmed", supersedes: [old.id] });
  });

  it("supports an existing record instead of duplicating it", () => {
    const old = store.create(rule({ kind: "correction", title: "Pagination", statement: "Paginate list endpoints with page and size parameters" }));
    const r = learnFromTask(store, cfg(), task("shop", rejected("Paginate list endpoints with page and size parameters")));
    expect(r.candidates[0]).toMatchObject({ outcome: "duplicate-of", id: old.id });
    expect(usageSummary(store, old.id).supports).toBe(1);
    expect(store.list().filter((x) => x.statement.startsWith("Paginate"))).toHaveLength(1);
  });
});

describe("usage, outcomes and staleness", () => {
  it("tracks retrieval, application and outcome as associations, without ever changing a record because a task succeeded", () => {
    const r = store.create(rule({ title: "Problem details", statement: "Return RFC 7807 problem details for errors" }));
    const before = JSON.stringify(store.get(r.id));
    const t1 = task("shop", [["memory.retrieved", { ids: [r.id] }], ["plan.proposed", plan(1, [r.id])], ["plan.approved", { version: 1 }]]);
    const t2 = task("shop", [["memory.retrieved", { ids: [r.id] }], ["plan.proposed", plan(1, [], [{ id: r.id, reason: "internal health endpoint has no error body" }])], ["plan.approved", { version: 1 }]]);
    for (const t of [t1, t2, t1]) learnFromTask(store, cfg(), t);
    const u = usageSummary(store, r.id);
    expect(u).toMatchObject({ retrieved: 2, applied: 1, notApplied: 1, appliedThenAccepted: 1, applicabilityExceptions: 1 });
    expect(u.note).toContain("not evidence that the record caused the success");
    expect(JSON.stringify(store.get(r.id))).toBe(before);
  });

  it("reconsiders on version and architecture changes, never by age alone", () => {
    const sb3 = store.create(rule({ title: "Security config", statement: "Extend WebSecurityConfigurerAdapter for security configuration", conditions: { versions: { "spring-boot": "2" } } }));
    const old = store.create(rule({ title: "Commit messages", statement: "Write commit messages in the imperative mood", conditions: { reviewAfter: "2020-01-01T00:00:00Z" } }));
    const r = retrieve(store, { projectId: "shop" }, "security configuration commit messages imperative", { versions: { "spring-boot": "3.4.0" } });
    expect(r.stale.map((x) => x.id)).toEqual([sb3.id]);
    expect(r.binding.map((x) => x.id)).toEqual([old.id]); // old, still useful, still binding
    const rc = reconsider(store, { projectId: "shop", versions: { "spring-boot": "3.4.0" } });
    expect(rc.find((x) => x.id === sb3.id)!.triggers[0]).toMatchObject({ kind: "technology-version", strength: "evidence" });
    expect(rc.find((x) => x.id === old.id)!.triggers).toEqual([expect.objectContaining({ kind: "review-due", strength: "time-only" })]);
  });
});

describe("recovery and isolation", () => {
  it("recovers an extraction interrupted after its write-ahead op without duplicating the candidate", () => {
    const id = task("shop", rejected("Keep controllers thin"));
    const x = extractTask(id);
    // Simulate a crash after the create op was logged but before it was applied (the record file never written).
    const ops = join(paths.memory(), "ops.jsonl");
    const rec = { ...x.candidates[0].record, id: "mem-crashed01", status: "candidate", supersedes: [], createdOp: "op-crashed01", lastOp: "op-crashed01", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
    const body = JSON.stringify({ opId: "op-crashed01", type: "create", record: rec });
    appendFileSync(ops, JSON.stringify({ crc: crc32(body), body }) + "\n");
    expect(store.list().find((r) => r.key === x.candidates[0].key)).toBeUndefined(); // not visible until applied
    const s = sweep(store, cfg()); // recovers first, then extraction finds the key: nothing new
    expect(s.tasks[0].candidates[0]).toMatchObject({ outcome: "already-extracted", id: "mem-crashed01" });
    expect(store.list().filter((r) => r.key === x.candidates[0].key)).toHaveLength(1);
  });

  it("no Supervisor source outside the held-out guard names evaluation material (future learning and experiment code included)", () => {
    const root = new URL("../src/", import.meta.url).pathname;
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []));
    const offenders = walk(root).filter((f) => !f.endsWith("security/held-out.ts") && /evaluation-pack|reviewer-benchmark|held-out-docs|evaluation-extension|judge-v\d|practice-v\d|private-evaluation/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("learning code reads only the home's journals, classifications and memory: no path to evaluation material", () => {
    const dir = new URL("../src/learning/", import.meta.url).pathname;
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src).not.toMatch(/evaluation-pack|reviewer-benchmark|mutant/);
      if (/from "node:fs"/.test(src)) expect(["run.ts", "reconsider.ts"]).toContain(f); // journals (run.ts) and repository basis digests (reconsider.ts)
    }
  });
});
