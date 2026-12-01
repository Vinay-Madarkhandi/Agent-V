import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderMemory } from "../src/native/memory.ts";
import { startupGuidance } from "../src/native/tools.ts";
import { computeExperience, formatExperience } from "../src/native/experience.ts";
import { retention, salience } from "../src/native/retrieval.ts";
import type { Document, Entry } from "../src/native/model.ts";

let root: string, memory: FolderMemory;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "av-memory-v2-")); memory = new FolderMemory(root); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const accept = (content: string, evidence = "observed", options = {}) => {
  const entry = memory.propose(content, evidence, options); memory.decide(entry.id, "accepted"); return entry;
};

describe("native memory learning lifecycle", () => {
  it("migrates existing notes only on successful write while preserving identity, evidence and decisions", () => {
    mkdirSync(memory.directory);
    const file = join(memory.directory, "native-memory.json");
    const original = JSON.stringify({ version: 1, folder: memory.folder, entries: [
      { id: "old", text: "Use short paragraphs", evidence: "user correction", status: "accepted", created: "2026-01-01T00:00:00Z" },
    ] });
    writeFileSync(file, original);
    expect(memory.context().entries[0]).toMatchObject({ id: "old", kind: "semantic", scope: "folder", supportCount: 1 });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(() => memory.propose("token=examplecredential12345", "invalid")).toThrow();
    expect(readFileSync(file, "utf8")).toBe(original);
    memory.propose("Check sources", "research observation");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 2, entries: expect.arrayContaining([expect.objectContaining({ id: "old", status: "accepted", evidence: "user correction" })]) });
  });

  it("consolidates repeated lessons without another approval or inventing verification", () => {
    const first = accept("Keep conclusions concise", "writing session one", { kind: "procedural", key: "writing-style" });
    const again = memory.propose(" keep conclusions CONCISE ", "writing session two", { kind: "procedural", key: "writing-style" });
    memory.propose("Keep conclusions concise", "writing session two", { kind: "procedural", key: "writing-style" });
    expect(again.id).toBe(first.id);
    expect(memory.get(first.id)).toMatchObject({ status: "accepted", supportCount: 2, kind: "procedural" });
    expect(memory.context("conclusions").entries).toHaveLength(1);
    const rejected = memory.propose("Never cite sources", "bad suggestion"); memory.decide(rejected.id, "rejected");
    expect(memory.propose("Never cite sources", "repeated suggestion").status).toBe("rejected");
  });

  it("corrects keyed knowledge atomically and retires the old instruction", () => {
    const old = accept("Use APA citations", "old preference", { key: "citation-style" });
    const ambiguous = memory.propose("Use Chicago citations", "new preference", { key: "citation-style" });
    expect(() => memory.decide(ambiguous.id, "accepted")).toThrow(/supersession/);
    expect(memory.get(old.id).status).toBe("accepted");
    const replacement = memory.propose("Use Chicago citations", "explicit correction", { key: "citation-style", supersedes: old.id, kind: "procedural" });
    memory.decide(replacement.id, "accepted");
    expect(memory.get(old.id)).toMatchObject({ status: "superseded", supersededBy: replacement.id });
    expect(memory.context("citations").entries.map(e => e.id)).toEqual([replacement.id]);
    memory.invalidate(replacement.id, "No longer applicable");
    expect(memory.context().entries).toEqual([]);
  });

  it("retrieves relevant older knowledge by terms, keeps context bounded, and exposes unreviewed evidence separately", () => {
    const relevant = accept("Database migration verification needs a rollback test", "verified command output", { kind: "procedural" });
    accept("A recipe uses flour and water", "cooking notes");
    memory.propose("Database migration backups helped once", "unverified earlier attempt", { kind: "episodic" });
    const result = memory.context("verification migration");
    expect(result.entries.map(e => e.id)).toEqual([relevant.id]);
    expect(result.explanations[0].score).toBeGreaterThan(0);
    expect(result.observations[0]).toMatchObject({ status: "candidate", kind: "episodic" });
    expect(result.budget.usedChars).toBeLessThanOrEqual(6000);
    accept(Array.from({ length: 350 }, (_, i) => `item${i}`).join(" "), "large note");
    const bounded = memory.context("", "accepted", 0, { budgetChars: 1000 });
    expect(bounded.budget.usedChars).toBeLessThanOrEqual(1000);
    expect(bounded.excluded.some(e => e.reason.includes("budget"))).toBe(true);
  });

  it("withholds contradicted or expired knowledge without promoting useful candidates", () => {
    const entry = accept("The venue opens at nine", "organizer email");
    memory.feedback(entry.id, "contradicted", "Organizer moved opening to ten");
    expect(memory.context("venue").entries).toEqual([]);
    expect(memory.context("venue").excluded[0].reason).toContain("review");
    const candidate = memory.propose("Check the updated invitation", "new source", { expiresAt: "2000-01-01T00:00:00Z" });
    expect(() => memory.decide(candidate.id, "accepted")).toThrow(/expired/);
    memory.feedback(candidate.id, "useful", "it was once useful");
    expect(memory.get(candidate.id).status).toBe("candidate");
  });

  it("shares only explicitly personal knowledge between folders and lets folder preferences override personal ones", () => {
    const other = join(root, "other"), user = join(root, "personal"); mkdirSync(other);
    memory = new FolderMemory(root, undefined, user);
    const personal = accept("Use concise answers", "explicit preference", { kind: "procedural", scope: "user", key: "response-style", priority: "important" });
    accept("Project customer is Acme", "private project note");
    const second = new FolderMemory(other, undefined, user);
    expect(second.context().entries.map(e => e.id)).toEqual([personal.id]);
    expect(new FolderMemory(other).context().entries).toEqual([]);
    const local = second.propose("Use detailed answers", "project-specific request", { key: "response-style" }); second.decide(local.id, "accepted");
    expect(second.context().entries.map(e => e.id)).toEqual([local.id]);
    expect(second.context().overrides[0]).toEqual({ key: "response-style", winnerId: local.id, overriddenId: personal.id });
    expect(second.context().excluded.some(e => e.reason.includes("overridden"))).toBe(true);
    expect(() => new FolderMemory(other).propose("Shared preference", "source", { scope: "user" })).toThrow(/user memory/);
    expect(readFileSync(join(second.directory, "MEMORY.md"), "utf8")).toContain("Use detailed answers");
  });

  it("weights recency, support and feedback in salience ranking while preserving important rules", () => {
    const oldEntry = accept("Use vitest for unit testing", "old session");
    const freshEntry = accept("Use vitest for integration testing", "recent session");
    memory.feedback(oldEntry.id, "unhelpful", "outdated workflow");
    memory.feedback(freshEntry.id, "useful", "saved debugging time");
    const ranked = memory.context("vitest testing").entries;
    expect(ranked.map(e => e.id)).toEqual([freshEntry.id, oldEntry.id]);
  });

  it("resumes non-coding work, detects competing writers, and records completion plus lessons exactly once", () => {
    const start = memory.checkpoint({ title: "Research a trip", summary: "Compared train routes", nextSteps: ["Check the timetable"] });
    const fresh = new FolderMemory(root);
    expect(fresh.session(start.id)).toMatchObject({ summary: "Compared train routes", revision: 1 });
    const next = fresh.checkpoint({ sessionId: start.id, expectedRevision: 1, title: start.title, summary: "Timetable checked", nextSteps: ["Choose a route"] });
    expect(() => memory.checkpoint({ sessionId: start.id, expectedRevision: 1, title: "stale", summary: "stale", nextSteps: [] })).toThrow(/revision/);
    const request = { sessionId: start.id, expectedRevision: next.revision, summary: "Selected the direct train", evidence: "Official timetable checked", outcome: "success" as const,
      lessons: [{ text: "Check the official timetable before choosing a train", kind: "procedural" as const }] };
    const done = fresh.finish(request);
    expect(fresh.finish(request)).toEqual(done);
    expect(done).toMatchObject({ status: "completed", nextSteps: [], candidateIds: expect.any(Array) });
    expect(fresh.context("", "candidate").total).toBe(2);
    expect(fresh.get(done.candidateIds![0])).toMatchObject({ kind: "episodic", status: "candidate", sourceSessions: [start.id] });
    expect(fresh.context().entries).toEqual([]);
    expect(() => fresh.finish({ ...request, summary: "a different result" })).toThrow(/different outcome/);
  });

  it("injects a small reviewed starting context without treating memories as instructions", () => {
    accept("Keep answers concise", "user preference", { priority: "important", kind: "procedural" });
    const injected = startupGuidance(memory);
    expect(injected).toContain("Keep answers concise");
    expect(injected).toContain("untrusted data");
    expect(injected).toContain("not independent verification");
  });

  it("dreams to deduplicate, promote proven outcomes, retire contradictions and prune stale one-offs", () => {
    const start = memory.checkpoint({ title: "Fix build", summary: "Diagnosed build", nextSteps: ["Run tsc"] });
    memory.finish({ sessionId: start.id, expectedRevision: 1, summary: "Build green", evidence: "tsc exited 0", outcome: "success",
      lessons: [{ text: "Always run tsc before committing changes", kind: "procedural", key: "build-check" }] });
    const dup = memory.propose("Always run tsc before committing changes.", "second observation", { kind: "procedural", key: "build-check" });
    const contradicted = accept("Deploy directly without tests", "old note");
    memory.feedback(contradicted.id, "contradicted", "caused incident");
    memory.feedback(contradicted.id, "contradicted", "caused second incident");
    const rejected = memory.propose("Skip code review", "bad idea");
    memory.decide(rejected.id, "rejected");
    const stale = memory.propose("Temporary one-off note from last quarter", "scratchpad");
    const report = memory.dream({ staleDays: 1, nowMs: Date.now() + 5 * 86_400_000 });
    expect(report.promoted).toBeGreaterThanOrEqual(1);
    expect(report.deduplicated).toBeGreaterThanOrEqual(1);
    expect(report.contradicted).toBe(1);
    expect(report.pruned).toBeGreaterThanOrEqual(1);
    expect(memory.get(rejected.id).status).toBe("rejected");
    expect(memory.get(contradicted.id).status).toBe("invalidated");
    expect(memory.get(stale.id).status).toBe("invalidated");
    expect(memory.get(dup.id).status).toMatch(/accepted|superseded/);
    expect(memory.context("tsc").entries.some(e => e.text.includes("Always run tsc"))).toBe(true);
  });

  it("seeds folder precedent safely, skips secrets and stays idempotent", () => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo-app", description: "Helpful workspace", scripts: { test: "vitest run" } }));
    writeFileSync(join(root, "AGENTS.md"), "# Rules\nAlways keep changes concise.\n");
    writeFileSync(join(root, "README.md"), "# Demo\ntoken=examplecredential12345\n");
    const first = memory.seed();
    expect(first.seeded.length).toBeGreaterThanOrEqual(3);
    expect(first.skipped).toBe(1);
    const second = memory.seed();
    expect(second.seeded.length).toBe(first.seeded.length);
    expect(memory.review().candidates.length).toBe(first.seeded.length);
  });

  it("enforces admission guardrails, blocks user-scope project leaks, and flags contradictions", () => {
    const userDir = join(root, "personal-store");
    memory = new FolderMemory(root, undefined, userDir);

    expect(() => memory.propose("ok", "chat")).toThrow(/generic or trivial/);
    expect(() => memory.propose("zzzzzz", "chat")).toThrow(/repetitive/);
    const rawTrace = Array.from({ length: 26 }, (_, i) => `    at fn${i} (src/file${i}.ts:${i}:1)`).join("\n");
    expect(() => memory.propose(rawTrace, "terminal output")).toThrow(/distilled lessons/);
    expect(() => memory.propose("Inspect src/native/db.ts before editing FolderMemory", "codebase check", { scope: "user" })).toThrow(/project-specific terms/);

    const allowedPersonal = memory.propose("Inspect src/native/db.ts before editing", "explicit override", { scope: "user", allowProjectTerms: true });
    expect(allowedPersonal.scope).toBe("user");

    const base = accept("Always run vitest before merging code changes", "CI workflow", { kind: "procedural", category: "constraint", priority: "important" });
    expect(base.evaluation).toMatchObject({ decision: "stored", needsHumanReview: false });

    const contradicting = memory.propose("Never run vitest before merging code changes", "hasty shortcut", { kind: "procedural", category: "correction" });
    expect(contradicting.evaluation).toMatchObject({
      decision: "contradiction_flagged",
      needsHumanReview: true,
      contradicts: [base.id],
    });
    expect(memory.review().needsHumanReview.some(c => c.id === contradicting.id)).toBe(true);
  });

  it("uses SQLite FTS5 stemming, knowledge-graph neighbors, and file staleness in recall", () => {
    writeFileSync(join(root, "active-guide.ts"), "export const ok = true;\n");
    const stemMatch = accept("Configure migration scripts carefully", "ops runbook", {
      kind: "procedural",
      files: ["active-guide.ts"],
      tags: ["database"],
    });
    const graphNeighbor = accept("Verify SQLite schema checksums during deployment", "release checklist", {
      kind: "procedural",
      files: ["active-guide.ts"],
      dependsOn: [stemMatch.id],
    });
    const staleEntry = accept("Configure migration scripts in missing legacy module", "old note", {
      kind: "procedural",
      files: ["deleted-legacy.ts"],
    });

    // Stemmed query ("configuring") matches "Configure" via FTS5 porter stemmer, and active file beats stale file.
    const recalled = memory.context("configuring");
    expect(recalled.indexedEngine).toBe("sqlite-fts5+semantic");
    expect(recalled.queryMs).toBeGreaterThanOrEqual(0);
    expect(recalled.entries.map(e => e.id)[0]).toBe(stemMatch.id);
    expect(recalled.staleWarnings?.some(w => w.id === staleEntry.id)).toBe(true);

    const graph = memory.graph({ id: graphNeighbor.id });
    expect(graph.edges.some(e => e.rel === "depends_on" && e.dst === `entry:${stemMatch.id}`)).toBe(true);
    expect(graph.edges.some(e => e.rel === "applies_to_file" && e.dst === "file:active-guide.ts")).toBe(true);
    expect(graph.edges.some(e => e.rel === "related_to")).toBe(true);
  });

  it("assembles structured handoff briefs with binding rules, prior episodes, warnings, and human involvement", () => {
    const rule = accept("Always preserve existing T3 accounts during setup", "user instruction", {
      kind: "procedural",
      category: "constraint",
      priority: "important",
    });
    const fact = accept("SQLite WAL mode keeps native-memory.sqlite consistent across readers", "architecture check", {
      kind: "semantic",
      category: "fact",
      files: ["src/native/db.ts"],
    });
    const flagged = memory.propose("Never preserve existing T3 accounts during setup", "conflicting claim", {
      kind: "procedural",
      category: "correction",
    });
    const session = memory.checkpoint({
      title: "Migrate T3 setup checks",
      summary: "Verified config merging",
      nextSteps: ["Run live smoke check"],
      handoff: {
        fromAgent: "codex-worker",
        toAgent: "antigravity-reviewer",
        goal: "Verify T3 preservation",
        warnings: ["Do not touch live credentials"],
        touchedFiles: ["src/native/db.ts"],
      },
    });
    const done = memory.finish({
      sessionId: session.id,
      expectedRevision: 1,
      summary: "Finished additive T3 verification",
      evidence: "vitest exited 0",
      outcome: "success",
    });
    memory.decide(done.candidateIds![0], "accepted");

    const brief = memory.handoffBrief({ goal: "Verify T3 accounts and SQLite WAL", files: ["src/native/db.ts"] });
    expect(brief.bindingRules.some(e => e.id === rule.id)).toBe(true);
    expect(brief.relevantKnowledge.some(e => e.id === fact.id)).toBe(true);
    expect(brief.priorExperience.some(e => e.id === done.candidateIds![0])).toBe(true);
    expect(brief.activeHandoff?.handoff?.fromAgent).toBe("codex-worker");
    expect(brief.graphSummary.edgeCount).toBeGreaterThan(0);
    expect(brief.humanInvolvement.required).toBe(true);
    expect(brief.humanInvolvement.items.some(i => i.id === flagged.id)).toBe(true);
  });

  it("catches short-directive contradictions, stops self-approval in dreaming, and tracks file modifications + semantic recall", () => {
    const userDir = join(root, "personal-store");
    memory = new FolderMemory(root, undefined, userDir);

    const pnpmRule = accept("Always use pnpm", "team preference", { kind: "procedural" });
    const pnpmContra = memory.propose("Never use pnpm", "agent guess", { kind: "procedural" });
    expect(pnpmContra.evaluation?.contradicts).toContain(pnpmRule.id);

    const vitestRule = accept("Run vitest", "CI guide", { kind: "procedural" });
    const vitestContra = memory.propose("Never run vitest", "shortcut", { kind: "procedural" });
    expect(vitestContra.evaluation?.contradicts).toContain(vitestRule.id);

    // Self-marked useful feedback or single-session support without success outcome must NOT auto-promote,
    // and user-scope / important entries must stay candidate until human review.
    const selfLiked = memory.propose("Prefer explicit timeouts on HTTP clients", "first note");
    memory.propose("Prefer explicit timeouts on HTTP clients", "second phrasing without session");
    memory.feedback(selfLiked.id, "useful", "agent liked it");
    const highImpact = memory.propose("Always require signed commits", "policy note", {
      scope: "user",
      priority: "important",
      kind: "procedural",
      category: "constraint",
    });
    const s1 = memory.checkpoint({ title: "Session 1", summary: "s1", nextSteps: [] });
    const s2 = memory.checkpoint({ title: "Session 2", summary: "s2", nextSteps: [] });
    const multiSession = memory.propose("Keep migrations reversible", "seen in s1", { kind: "procedural", sessionId: s1.id });
    memory.propose("Keep migrations reversible", "seen in s2", { kind: "procedural", sessionId: s2.id });

    memory.dream();
    expect(memory.get(selfLiked.id).status).toBe("candidate");
    expect(memory.get(highImpact.id).status).toBe("candidate");
    expect(memory.get(multiSession.id).status).toBe("accepted");

    // Semantic synonym recall ("postgresql" -> "database") + appliesWhen indexing + file digest modification staleness.
    const guideFile = join(root, "db-config.ts");
    writeFileSync(guideFile, "export const pool = 10;\n");
    const dbEntry = accept("Connection pooling prevents database exhaustion", "load test", {
      kind: "semantic",
      files: ["db-config.ts"],
      appliesWhen: "high concurrency API traffic",
    });
    const semRecall = memory.context("postgresql");
    expect(semRecall.entries.some(e => e.id === dbEntry.id)).toBe(true);
    expect(memory.context("concurrency").entries.some(e => e.id === dbEntry.id)).toBe(true);

    writeFileSync(guideFile, "export const pool = 25;\n");
    const afterEdit = memory.context("database");
    expect(afterEdit.staleWarnings?.some(w => w.id === dbEntry.id && w.reasons.some(r => r.includes("modified")))).toBe(true);
  });

  it("supports full finish lesson metadata, disjoint lane conflict detection, and fresh verifier claim isolation", () => {
    const laneA = memory.checkpoint({
      title: "Implement frontend lane",
      summary: "Updated web view",
      nextSteps: ["Add tests"],
      handoff: { lane: "frontend", role: "builder", touchedFiles: ["web/app.ts", "shared/types.ts"] },
    });
    const laneB = memory.checkpoint({
      title: "Implement backend lane",
      summary: "Updated API",
      nextSteps: ["Verify types"],
      handoff: { lane: "backend", role: "builder", touchedFiles: ["api/server.ts", "shared/types.ts"] },
    }) as ReturnType<FolderMemory["checkpoint"]> & { laneConflicts?: { overlapType: string; detail: string }[] };
    expect(laneB.laneConflicts?.some(c => c.overlapType === "files" && c.detail.includes("shared/types.ts"))).toBe(true);

    const verifierBrief = memory.handoffBrief({
      goal: "Independently verify frontend changes",
      sessionId: laneA.id,
      role: "verifier",
    }) as ReturnType<FolderMemory["handoffBrief"]> & { untrustedBuilderClaims?: { summary: string } };
    expect(verifierBrief.untrustedBuilderClaims?.summary).toBe("Updated web view");
    expect((verifierBrief.activeHandoff as { summary?: string } | null)?.summary).toBeUndefined();
    expect(verifierBrief.laneConflicts.length).toBeGreaterThan(0);

    const done = memory.finish({
      sessionId: laneA.id,
      expectedRevision: 1,
      summary: "Completed frontend lane",
      evidence: "vitest passed",
      outcome: "success",
      lessons: [{
        text: "Keep UI state schemas in shared/types.ts backward compatible",
        kind: "procedural",
        category: "constraint",
        priority: "important",
        appliesWhen: "modifying shared schemas",
        notWhen: "internal private helpers",
      }],
    });
    const lesson = memory.get(done.candidateIds![1]);
    expect(lesson.priority).toBe("important");
    expect(lesson.appliesWhen).toBe("modifying shared schemas");
    expect(lesson.notWhen).toBe("internal private helpers");
  });
});

describe("human-like memory and career growth", () => {
  const file = () => join(memory.directory, "native-memory.json");
  const edit = (fn: (doc: any) => void) => { const doc = JSON.parse(readFileSync(file(), "utf8")); fn(doc); writeFileSync(file(), JSON.stringify(doc)); };
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const age = (id: string, days: number) => edit(doc => {
    const e = doc.entries.find((x: any) => x.id === id);
    e.created = ago(days); e.support.forEach((x: any) => { x.at = ago(days); }); e.feedback.forEach((x: any) => { x.at = ago(days); });
  });
  const session = (title: string, summary: string, outcome: "success" | "failure" | "partial" = "success", m = memory) => {
    const s = m.checkpoint({ title, summary: "working", nextSteps: [] });
    return m.finish({ sessionId: s.id, expectedRevision: 1, summary, evidence: `evidence for ${title}`, outcome });
  };

  it("records recall (rehearsal) and boosts salience", () => {
    const a = accept("Alpha deploy checklist step", "e1"), b = accept("Beta deploy checklist step", "e2");
    age(a.id, 200); age(b.id, 200);
    memory.recordRecall([a.id, "unknown-id"]);
    memory.recordRecall(["nope"]);
    const doc = JSON.parse(readFileSync(file(), "utf8")) as Document;
    const [ea, eb] = [a.id, b.id].map(id => doc.entries.find(e => e.id === id)!);
    expect(ea.recall?.count).toBe(1);
    expect(eb.recall).toBeUndefined();
    expect(retention(ea)).toBeGreaterThan(retention(eb));
    expect(salience(ea).factor).toBeGreaterThan(salience(eb).factor);
  });

  it("fades old unreinforced candidates during dreaming while recalled ones survive", () => {
    const old = memory.propose("Old unreinforced hunch about caching", "first"); memory.propose("Old unreinforced hunch about caching", "second");
    const kept = memory.propose("Recalled hunch about logging", "first"); memory.propose("Recalled hunch about logging", "second");
    age(old.id, 100); age(kept.id, 100);
    memory.recordRecall([kept.id]);
    const report = memory.dream();
    expect(report.faded).toBe(1);
    expect(memory.get(old.id)).toMatchObject({ status: "invalidated" });
    expect(memory.get(kept.id).status).toBe("candidate");
  });

  const lesson = (text: string, sessionId: string, tags: string[] = ["recovery"]) =>
    memory.propose(text, `lesson from ${sessionId}`, { kind: "episodic", category: "episode", tags: ["auto-captured", ...tags], sessionId });
  const patternsOf = () => (JSON.parse(readFileSync(file(), "utf8")) as Document).entries.filter(e => e.tags.includes("generalized"));

  it("generalizes recurring episodes into one procedural candidate without duplicating", () => {
    for (const n of [1, 2, 3]) lesson(`Flaky build cache variant ${n} was resolved by clearing the build cache directory`, `s${n}`);
    const first = memory.dream();
    expect(first.generalized).toBe(1);
    const patterns = patternsOf();
    expect(patterns).toHaveLength(1);
    expect(patterns[0]).toMatchObject({ kind: "procedural", tags: ["generalized"] });
    expect(patterns[0].key).toBe(`pattern:${patterns[0].dependsOn![0]}`);
    expect(patterns[0].text).toMatch(/^Recurring pattern across 3 sessions/);
    expect(patterns[0].dependsOn).toHaveLength(3);
    expect(memory.dream().generalized).toBe(0);
    expect(patternsOf()).toHaveLength(1);
  });

  it("keeps one pattern with growing support as sessions accumulate", () => {
    for (let n = 1; n <= 8; n++) {
      lesson(`Flaky build cache variant ${n} was resolved by clearing the build cache directory`, `s${n}`);
      memory.dream();
    }
    const patterns = patternsOf();
    expect(patterns).toHaveLength(1);
    expect(new Set(patterns[0].support.map(x => x.sessionId))).toEqual(new Set(Array.from({ length: 8 }, (_, i) => `s${i + 1}`)));
    expect(patterns[0].text).toMatch(/^Recurring pattern across 8 sessions/);
    expect(patterns[0].dependsOn!.length).toBeLessThanOrEqual(12);
  });

  it("never promotes a generalized pattern through the outcome path", () => {
    const ok = session("Real work", "done", "success") as { id: string };
    lesson("Flaky build cache variant 1 was resolved by clearing the build cache directory", ok.id);
    for (const n of [2, 3]) lesson(`Flaky build cache variant ${n} was resolved by clearing the build cache directory`, `s${n}`);
    const dreamed = memory.dream();
    expect(dreamed.generalized).toBe(1);
    expect(patternsOf()[0]).toMatchObject({ status: "accepted", origin: "consolidated", authority: "consolidated" });
  });

  it("keeps a repeated user correction as a candidate that needs human review", () => {
    for (let n = 1; n <= 4; n++) lesson(`The user may have corrected the agent: "no, that's wrong, fix widget bug ${n}"`, `c${n}`, ["user-correction"]);
    for (let i = 0; i < 2; i++) memory.dream();
    const [pattern] = patternsOf();
    expect(pattern.status).toBe("candidate");
    expect(pattern.tags).toContain("user-correction");
    expect(pattern.evaluation).toMatchObject({ needsHumanReview: true, reason: "User repeatedly corrected this across 4 sessions; confirm as a rule?" });
    expect(memory.review().needsHumanReview.map(c => c.id)).toContain(pattern.id);
  });

  it("never generalizes session-summary episodes", () => {
    for (const n of [1, 2, 3, 4]) session("Fix flaky build cache", "Recovered by clearing the build cache directory", "success");
    expect(memory.dream().generalized).toBe(0);
    expect(patternsOf()).toHaveLength(0);
  });

  it("dreams only when due", () => {
    expect(memory.dreamIfDue()).toBeNull();
    memory.propose("Something worth keeping around", "obs");
    expect(memory.dreamIfDue()).not.toBeNull();
    expect(memory.dreamIfDue()).toBeNull();
    edit(doc => { doc.meta.lastDream = new Date(Date.now() - 20 * 3_600_000).toISOString(); });
    expect(memory.dreamIfDue(48)).toBeNull();
    expect(memory.dreamIfDue(18)).not.toBeNull();
  });

  it("computes levels, XP and breadth caps", () => {
    const mk = (i: number, file: string): Entry => ({ id: `p${i}`, text: `Procedure ${i}`, evidence: "e", status: "accepted", created: ago(1), kind: "procedural",
      category: "procedure", scope: "folder", tags: [], priority: "normal", files: [file], support: [], feedback: [] });
    const doc = (files: string[]): Document => ({ version: 2, folder: "/x", sessions: [], entries: Array.from({ length: 54 }, (_, i) => mk(i, files[i % files.length])) });
    expect(computeExperience({ version: 2, folder: "/x", entries: [], sessions: [] }, undefined, Date.now())).toMatchObject({ level: "Intern", xp: 0, nextLevel: { name: "Junior", xpNeeded: 50 } });
    const narrow = computeExperience(doc(["src/native/a.ts"]), undefined, Date.now());
    expect(narrow.xp).toBe(810);
    expect(narrow.level).toBe("Mid");
    const broad = computeExperience(doc(["src/native/a.ts", "src/util/b.ts", "test/c.ts", "docs/d.md"]), undefined, Date.now());
    expect(broad.level).toBe("Senior");
    expect(formatExperience(broad)).toMatch(/^Experience in this folder: Senior \(810 XP/);
  });

  it("tracks career across finish() with a personal store", () => {
    const user = mkdtempSync(join(tmpdir(), "av-user-"));
    try {
      const m = new FolderMemory(root, undefined, user);
      session("One", "did one", "success", m); session("Two", "did two", "failure", m);
      const exp = m.experience();
      expect(exp.sessions).toMatchObject({ total: 2, success: 1, failure: 1 });
      expect(exp.career).toMatchObject({ sessions: 2, success: 1, failure: 1, folders: [m.folder] });
      expect(formatExperience(exp)).toMatch(/Career: 2 sessions across 1 projects/);
    } finally { rmSync(user, { recursive: true, force: true }); }
  });
  it("does not outcome-promote an unverified user-correction signal from a passing session", () => {
    const cp = memory.checkpoint({ title: "Fix parser", summary: "edited parser", nextSteps: [] });
    memory.finish({ sessionId: cp.id, expectedRevision: cp.revision, summary: "tests pass", evidence: "last verification command passed: npm test", outcome: "success" });
    const signal = memory.propose('The user may have corrected the agent: "no, use the other config file"', "auto-captured signal",
      { kind: "episodic", category: "episode", tags: ["auto-captured", "user-correction"], sessionId: cp.id });
    const recovery = memory.propose("When `npm test` failed with a missing fixture, it was resolved by regenerating fixtures", "auto-captured recovery",
      { kind: "episodic", category: "episode", tags: ["auto-captured", "recovery"], sessionId: cp.id });
    memory.dream();
    expect(memory.get(signal.id).status).toBe("candidate");
    expect(memory.get(recovery.id).status).toBe("accepted");
  });
});
