// P5B-N9 / P5B-N10 (Phase 5B, Task 5B-2 dry run): memory priority, authority and applicability.
//  - N9: informational records (knowledge, episodes) never displace applicable binding records; verified episodes are
//    shown in a compact form derived from the durable record; binding content beyond the hard context ceiling escalates.
//  - N10: a binding record applies by declared technology, explicit project-wide applicability or its declared
//    condition, never by generic overlap of its statement wording. Deterministic; no model.
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, type NewRecord } from "../src/memory.ts";
import { retrieve } from "../src/memory/retrieval.ts";
import { assembleContext } from "../src/context/assembler.ts";
import { DEFAULT_BUDGETS } from "../src/config.ts";
import { emptyTask, type TaskState } from "../src/state.ts";

const store = () => new MemoryStore(mkdtempSync(join(tmpdir(), "sv-n9-")));
const rec = (o: Partial<NewRecord> & Pick<NewRecord, "title" | "statement">): NewRecord => ({
  scope: "project:svc", kind: "preference", generality: "default", context: "c", rationale: "r", alternatives: [], appliesWhen: "tasks in project svc", notWhen: "",
  authority: "user-stated", provenance: [{ kind: "test", at: "2026-01-01T00:00:00Z" }], tags: [], ...o,
});
const CTX = { projectId: "svc", orgId: "acme", professions: ["java-backend"] };
// The 5B-2 shape: an info endpoint in a Spring Boot repository (repository context terms included, as memoryFor does).
const Q = "Add an info endpoint. Implement a GET /api/info endpoint that returns the application's name and description as a JSON response. Include appropriate automated tests. RestController GreetingController GetMapping record StatusService spring-boot";
const TECH = ["java", "maven", "spring-boot"];
// Four engineer preferences worded like the real ones: little or no lexical overlap with an info endpoint.
const PREFS = [
  ["Response DTOs are separate immutable records", "Response DTOs are separate immutable Java records; never nest the response contract inside the service."],
  ["Criteria describe observable behaviour", "Acceptance criteria describe observable behaviour, each with a verification strategy."],
  ["Tests verify behaviour; review complements", "Where practical, automated tests verify functional behaviour directly; review complements them."],
  ["Keep the change proportional", "Keep the implementation proportional; no unnecessary abstractions."],
] as const;
const longEpisode = (task: string, n: number): NewRecord => rec({
  key: `episode:${task}`, kind: "episode", generality: "case", authority: "verified", title: `Delivered: endpoint ${task}`, context: `Add GET /api/${task} returning the application name as JSON with tests`,
  statement: `Problem: ${Array.from({ length: n }, (_, i) => `R${i + 1} (inherited): GET /api/${task} returns the application name and version as JSON, verified by an automated MockMvc test of the endpoint response`).join("; ")}. Decisions: Plan v2 approved: controller delegates to a service returning a record; Change request from the engineer: responses set Cache-Control: no-store. Delivered: src/main/java/${task}Controller.java, src/test/java/${task}ControllerTest.java. Acceptance criteria met: ${Array.from({ length: n }, (_, i) => `AC${i + 1} endpoint JSON response application name verified`).join("; ")}. Evidence: verified by verify1; 9 test(s) passed; verification ev-${task} at abc. Outcome: delivered and accepted; artifact 2bc8159a967c.`,
  appliesWhen: "similar work in project svc", provenance: [{ taskId: `t-${task}`, kind: "acceptance", at: "2026-01-01T00:00:00Z" }],
  evidence: { taskId: `t-${task}`, artifactSha: "2bc8159a967c2ca1330de4f42a282bff4966d632a1da6c84de999b635fc6709b", verificationId: `ev-${task}` },
});
const withPrefs = (s: MemoryStore) => PREFS.map(([title, statement]) => s.create(rec({ title, statement })).id);
const ids = (r: ReturnType<typeof retrieve>) => new Set(r.shownIds);

describe("P5B-N9: informational memory never displaces applicable binding preferences", () => {
  it("a very large verified episode cannot displace the four binding preferences; it is shown compactly", () => {
    const s = store();
    const prefs = withPrefs(s);
    const ep = s.create(longEpisode("status", 60)); // about 13,000 characters of durable statement
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    for (const id of prefs) expect(ids(r).has(id), id).toBe(true);
    expect(r.precedents.map((x) => x.id)).toEqual([ep.id]);
    const line = r.lines.precedents[0];
    expect(line.length).toBeLessThan(2_500);                                           // compact, not the 13k record
    expect(line).not.toContain("R7 (inherited)");                                      // no repeated requirement texts
    for (const keep of ["Objective:", "Delivered:", "Approved approach:", "Engineer decisions:", "Verified outcome:", `task t-status`, "artifact 2bc8159a967c", "verification ev-status", ep.id]) expect(line).toContain(keep);
  });

  it("several relevant episodes and a large history compete only for the space binding leaves", () => {
    const s = store();
    const prefs = withPrefs(s);
    for (let i = 0; i < 300; i++) s.create(longEpisode(`thing${i}`, 3));
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    for (const id of prefs) expect(ids(r).has(id), id).toBe(true);
    expect(r.precedents.length).toBeGreaterThan(0);
    expect(r.precedents.length).toBeLessThanOrEqual(3);
    const binding = r.lines.binding.join("\n").length, info = [...r.lines.knowledge, ...r.lines.precedents].join("\n").length;
    expect(binding + info).toBeLessThanOrEqual(6_000 + 200);                           // the budget is not raised
    expect(r.explanations.filter((e) => !e.included && /space left for informational memory|precedents limit/.test(e.excludedBecause ?? "")).length).toBeGreaterThan(290);
  });

  it("binding content beyond the hard context ceiling escalates instead of being cut", () => {
    const s = store();
    const word = (i: number) => `zq${(i * 7919 + 101).toString(36)}`;                // distinct titles (no similar-title conflicts)
    for (let i = 0; i < 120; i++) s.create(rec({ title: `Directive ${word(i)}`, statement: `Project-wide rule ${word(i)}: ${"a long engineer instruction ".repeat(25)}` }));
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    expect(r.binding.length).toBe(120);                                                // nothing silently dropped in retrieval
    const task: TaskState = { ...emptyTask(), id: "t", title: "Info", description: "d", mode: "Clarifying", budgets: { ...DEFAULT_BUDGETS } };
    const c = assembleContext(task, { allowed: ["PROPOSE_PLAN"], projectSummary: "p", now: 0, memory: { binding: r.lines.binding, knowledge: [], precedents: [], stale: [] } });
    expect(c.overflow).toBe(true);
    expect(c.overflowReason).toMatch(/memory-binding/);
  });

  it("retrieval never rewrites the durable record: the full episode, its evidence and provenance are preserved", () => {
    const s = store();
    const ep = s.create(longEpisode("status", 20));
    retrieve(s, CTX, Q, { technologies: TECH });
    const after = s.get(ep.id)!;
    expect(after.statement).toBe(ep.statement);
    expect(after.provenance).toEqual(ep.provenance);
    expect(after.evidence).toEqual(ep.evidence);
    expect(after.updatedAt).toBe(ep.updatedAt);
  });
});

describe("P5B-N10: binding records apply by applicability, not by generic word overlap", () => {
  it("a conditional default whose statement shares only generic words with the task does not apply; the reason says why", () => {
    const s = store();
    const a = s.create(rec({ title: "Triggers are avoided", statement: "Triggers are avoided; logic stays in application code.", appliesWhen: "when changing the database schema with migrations" }));
    const b = s.create(rec({ title: "Enum types as lookup tables", statement: "Enum types are modelled as lookup tables.", appliesWhen: "when designing relational schemas" }));
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    for (const x of [a, b]) {
      expect(ids(r).has(x.id)).toBe(false);
      expect(r.explanations.find((e) => e.id === x.id)?.excludedBecause).toMatch(/condition .* is not met/);
    }
  });

  it("explicit project-wide defaults and technology-declared preferences apply without lexical overlap", () => {
    const s = store();
    const wide = s.create(rec({ title: "Constructor injection only", statement: "Use constructor injection only.", appliesWhen: "tasks in project svc" }));
    const empty = s.create(rec({ title: "No field injection", statement: "Never use field injection.", appliesWhen: "" }));
    const tech = s.create(rec({ title: "Prefer slices for web tests", statement: "Web layer checks use slice annotations.", appliesWhen: "Spring Boot work", technologies: ["spring-boot"] }));
    const cond = s.create(rec({ title: "Controllers stay thin", statement: "Keep them thin and delegating.", appliesWhen: "when adding a RestController" }));
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    for (const x of [wide, empty, tech, cond]) expect(ids(r).has(x.id), x.title).toBe(true);
    expect(r.explanations.find((e) => e.id === tech.id)?.reasons.join(" ")).toMatch(/technology spring-boot/);
    expect(r.explanations.find((e) => e.id === cond.id)?.reasons.join(" ")).toMatch(/condition met/);
  });

  it("technology-specific records apply only to matching tasks, declared or named in the condition", () => {
    const s = store();
    const declared = s.create(rec({ title: "Commit offsets after processing", statement: "Commit offsets manually after processing.", appliesWhen: "when consuming messages", technologies: ["kafka"] }));
    const named = s.create(rec({ title: "Keys carry a TTL", statement: "Every key has an explicit TTL; the application never relies on eviction.", appliesWhen: "when caching data in Redis" }));
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    expect(ids(r).has(declared.id)).toBe(false);
    expect(ids(r).has(named.id)).toBe(false);
    expect(r.explanations.find((e) => e.id === named.id)?.excludedBecause).toMatch(/names redi?s?/);
    const kafkaTask = retrieve(s, CTX, "Consume order events from Kafka and cache them in Redis", { technologies: ["java", "kafka"] });
    expect(ids(kafkaTask).has(declared.id)).toBe(true);
    expect(ids(kafkaTask).has(named.id)).toBe(true);
  });

  it("other projects and organizations stay invisible even when perfectly on topic; a policy applies without overlap", () => {
    const s = store();
    const otherProject = s.create(rec({ scope: "project:other", title: "Info endpoints include the build timestamp", statement: "GET /api/info JSON responses include the application name, description and build timestamp." }));
    const otherOrg = s.create(rec({ scope: "org:other-org", generality: "rule", title: "Info endpoint description source", statement: "GET /api/info returns the application description from application.yml.", appliesWhen: "all work in organization other-org" }));
    const policy = s.create(rec({ scope: "org:acme", kind: "policy", generality: "rule", title: "Never write customer personal data to logs", statement: "Never write customer personal data to logs.", appliesWhen: "all work in organization acme" }));
    const r = retrieve(s, CTX, Q, { technologies: TECH });
    const seen = new Set(r.explanations.map((e) => e.id));
    expect(seen.has(otherProject.id)).toBe(false);
    expect(seen.has(otherOrg.id)).toBe(false);
    expect(r.policies.map((x) => x.id)).toEqual([policy.id]);
    expect(r.lines.binding.join("\n")).toContain("MANDATORY POLICY");
  });
});
