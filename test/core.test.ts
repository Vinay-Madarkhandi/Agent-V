import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal, JournalCorruptError } from "../src/journal.ts";
import { emptyTask, reduce, type TaskState } from "../src/state.ts";
import { DEFAULT_BUDGETS, defaultHome, isDefaultHome, legacyDefaultHome, supervisorHome } from "../src/config.ts";
import { homedir } from "node:os";
import { budgetExhaustion, validateAction, type PolicyContext } from "../src/policy.ts";
import type { Action } from "../src/actions.ts";
import { parseAction } from "../src/actions.ts";
import { MemoryStore, MemoryRejected, retrieve, type NewRecord } from "../src/memory.ts";
import { globToRegExp, findSecret } from "../src/util/misc.ts";
import { acquireFileLock, LockHeldError } from "../src/util/lock.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sv-test-"));

function newTaskJournal(dir = tmp()) {
  const j = new Journal<TaskState>(dir, reduce, emptyTask, 3);
  j.append("task.created", { id: "t1", projectId: "p1", title: "T", description: "d", constraints: [], budgets: DEFAULT_BUDGETS });
  return j;
}

describe("journal", () => {
  it("assigns monotonic sequence numbers and rebuilds identical state from snapshot + replay", () => {
    const dir = tmp();
    const j = newTaskJournal(dir);
    for (let i = 0; i < 7; i++) j.append("observation", { kind: "x", summary: `o${i}` });
    const reloaded = new Journal<TaskState>(dir, reduce, emptyTask);
    const r = reloaded.load();
    expect(r.lastSeq).toBe(8);
    expect(r.fromSnapshot).toBe(true);
    expect(reloaded.state).toEqual(j.state);
  });

  it("truncates a torn tail (crash mid-append) and keeps every committed entry", () => {
    const dir = tmp();
    const j = newTaskJournal(dir);
    j.append("observation", { kind: "x", summary: "committed" });
    appendFileSync(j.file, '{"seq":3,"ts":"x","type":"observation","da'); // torn write
    const r = new Journal<TaskState>(dir, reduce, emptyTask).load();
    expect(r.repairedTail).toBe(true);
    expect(r.lastSeq).toBe(2);
    expect(r.state.observations.map((o) => o.summary)).toEqual(["committed"]);
  });

  it("refuses to load a journal corrupted in the middle", () => {
    const dir = tmp();
    const j = newTaskJournal(dir);
    j.append("observation", { kind: "x", summary: "a" });
    j.append("observation", { kind: "x", summary: "b" });
    const lines = readFileSync(j.file, "utf8").split("\n");
    lines[1] = lines[1].replace('"a"', '"tampered"');
    writeFileSync(j.file, lines.join("\n"));
    expect(() => new Journal<TaskState>(dir, reduce, emptyTask).load()).toThrow(JournalCorruptError);
  });

  it("replays from the journal when the snapshot is corrupt (journal is authoritative)", () => {
    const dir = tmp();
    const j = newTaskJournal(dir);
    j.append("observation", { kind: "x", summary: "a" });
    writeFileSync(j.snapshotFile, "{not json");
    const r = new Journal<TaskState>(dir, reduce, emptyTask).load();
    expect(r.fromSnapshot).toBe(false);
    expect(r.state.observations).toHaveLength(1);
  });
});

const plan = (over: Partial<NonNullable<Action["plan"]>> = {}): NonNullable<Action["plan"]> => ({
  approach: "add controller", steps: ["s"], criteria: [{ id: "AC1", text: "GET /api/version returns version", evidenceType: "test" }],
  touchSet: ["src/main/java/**", "src/test/java/**"], risks: [], alternatives: [], memoryCited: [], memoryNotApplied: [], ...over,
});
const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => ({ ownsRepoLock: true, enabledEngines: ["fake"], bindingMemoryIds: [], shownMemoryIds: [], forbiddenPaths: [".github/**", "pom.xml"], now: Date.now(), ...over });

describe("policy", () => {
  let s: TaskState;
  beforeEach(() => { s = newTaskJournal().state; });

  it("only allows mode-appropriate actions", () => {
    const v = validateAction({ type: "DELEGATE", rationale: "r", instruction: "do it" }, s, ctx());
    expect(v).toMatchObject({ ok: false });
  });

  it("always requires approval for a valid plan (D3) and rejects unsafe touch sets", () => {
    expect(validateAction({ type: "PROPOSE_PLAN", rationale: "r", plan: plan() }, s, ctx())).toEqual({ ok: true, requiresApproval: "plan" });
    expect(validateAction({ type: "PROPOSE_PLAN", rationale: "r", plan: plan({ touchSet: ["**"] }) }, s, ctx())).toMatchObject({ ok: false });
    expect(validateAction({ type: "PROPOSE_PLAN", rationale: "r", plan: plan({ touchSet: ["pom.xml"] }) }, s, ctx())).toMatchObject({ ok: false });
  });

  it("requires binding memory to be applied or explicitly justified, and rejects invented citations", () => {
    const c = ctx({ bindingMemoryIds: ["mem-1"], shownMemoryIds: ["mem-1"] });
    expect(validateAction({ type: "PROPOSE_PLAN", rationale: "r", plan: plan() }, s, c)).toMatchObject({ ok: false });
    expect(validateAction({ type: "PROPOSE_PLAN", rationale: "r", plan: plan({ memoryCited: ["mem-1"] }) }, s, c)).toMatchObject({ ok: true });
    expect(validateAction({ type: "PROPOSE_PLAN", rationale: "r", plan: plan({ memoryCited: ["mem-1", "mem-x"] }) }, s, c)).toMatchObject({ ok: false });
  });

  it("forces escalation when budgets are exhausted", () => {
    const ex: TaskState = { ...s, mode: "Executing", used: { ...s.used, workerTurns: s.budgets.maxWorkerTurns } };
    expect(validateAction({ type: "RUN_VERIFICATION", rationale: "r" }, ex, ctx())).toMatchObject({ ok: false, forceEscalate: true });
    expect(validateAction({ type: "ESCALATE", rationale: "r", escalation: { reason: "stuck", options: [] } }, ex, ctx())).toEqual({ ok: true });
  });

  it("an engineer budget raise lifts exhaustion for that task, durably, and a replayed raise never lowers it", () => {
    const dir = tmp();
    const j = newTaskJournal(dir);
    j.append("mode.changed", { mode: "Executing", reason: "approved" });
    j.append("budget.used", { field: "reasonerCalls", delta: DEFAULT_BUDGETS.maxReasonerCalls });
    expect(budgetExhaustion(j.state, Date.now())).toContain("reasoner call budget exhausted");
    j.append("budget.raised", { field: "maxReasonerCalls", from: DEFAULT_BUDGETS.maxReasonerCalls, to: DEFAULT_BUDGETS.maxReasonerCalls + 10 });
    j.append("budget.raised", { field: "maxReasonerCalls", from: 1, to: 1 });
    const replayed = new Journal<TaskState>(dir, reduce, emptyTask, 3).load().state;
    expect(replayed.budgets.maxReasonerCalls).toBe(DEFAULT_BUDGETS.maxReasonerCalls + 10);
    expect(budgetExhaustion(replayed, Date.now())).toBeUndefined();
  });

  it("blocks worker actions while a dispatch is uncertain, and without the repo lock", () => {
    const ex: TaskState = {
      ...s, mode: "Executing", plan: { ...plan(), version: 1, status: "approved" },
      dispatches: { d1: { id: "d1", nonce: "n", conversationId: "c", role: "implementer", kind: "message", text: "t", state: "UNCERTAIN", createdAt: "", updatedAt: "" } },
      dispatchOrder: ["d1"],
    };
    expect(validateAction({ type: "RUN_VERIFICATION", rationale: "r" }, ex, ctx())).toMatchObject({ ok: false, forceEscalate: true });
    const clean = { ...ex, dispatches: {}, dispatchOrder: [] };
    expect(validateAction({ type: "RUN_VERIFICATION", rationale: "r" }, clean, ctx({ ownsRepoLock: false }))).toMatchObject({ ok: false });
  });

  it("allows read-only investigation before approval, without the implementation lock", () => {
    expect(validateAction({ type: "INVESTIGATE", rationale: "r", investigateQuestion: "how is app.version defined?" }, s, ctx({ ownsRepoLock: false }))).toEqual({ ok: true });
  });

  it("rejects unknown fields and types from the Reasoner", () => {
    expect(parseAction({ type: "RM_RF", rationale: "x" }).ok).toBe(false);
    expect(parseAction({ type: "ESCALATE", rationale: "x", sudo: true }).ok).toBe(false);
  });
});

const rec = (over: Partial<NewRecord> = {}): NewRecord => ({
  scope: "project:p1", kind: "correction", generality: "default", title: "Use constructor injection for controllers",
  statement: "Controllers use constructor injection, never field @Autowired.", context: "T-1 review", rationale: "testability",
  alternatives: [], appliesWhen: "writing Spring controllers in this project", notWhen: "", authority: "user-stated",
  provenance: [{ taskId: "t1", kind: "correction", at: "now" }], tags: ["spring", "injection"], ...over,
});

describe("memory", () => {
  it("isolates projects: a project record is never retrieved for another project", () => {
    const m = new MemoryStore(tmp());
    m.create(rec());
    expect(retrieve(m, { projectId: "p1" }, "add controller").binding).toHaveLength(1);
    expect(retrieve(m, { projectId: "p2" }, "add controller").shownIds).toHaveLength(0);
    expect(retrieve(m, { projectId: "p2", orgId: "acme" }, "add controller").shownIds).toHaveLength(0);
  });

  it("keeps agent claims as non-authoritative candidates", () => {
    const m = new MemoryStore(tmp());
    const r = m.create(rec({ authority: "agent-claimed" }));
    expect(r.status).toBe("candidate");
    expect(retrieve(m, { projectId: "p1" }, "controller").shownIds).not.toContain(r.id);
  });

  it("treats one-off decisions as precedents, not rules", () => {
    const m = new MemoryStore(tmp());
    m.create(rec({ generality: "case", title: "Skipped caching for v1 endpoint", tags: ["cache"] }));
    const r = retrieve(m, { projectId: "p1" }, "endpoint");
    expect(r.binding).toHaveLength(0);
    expect(r.precedents).toHaveLength(1);
    expect(r.text).toContain("PRECEDENT");
  });

  it("refuses a silent contradiction and supersedes atomically", () => {
    const m = new MemoryStore(tmp());
    const old = m.create(rec());
    expect(() => m.create(rec({ statement: "Field injection is fine." }))).toThrow(MemoryRejected);
    const neu = m.supersede([old.id], rec({ statement: "Constructor injection, and final fields." }));
    const active = m.list({ scopes: ["project:p1"], status: ["active"] });
    expect(active.map((r) => r.id)).toEqual([neu.id]);
    expect(m.get(old.id)?.status).toBe("superseded");
    expect(m.get(old.id)?.supersededBy).toBe(neu.id);
  });

  it("recovers a supersession interrupted after the op was logged (no double-active state)", () => {
    const dir = tmp();
    const m = new MemoryStore(dir);
    const old = m.create(rec());
    // Simulate a crash: op logged, nothing applied.
    const opId = "op-crash";
    const record = { ...rec({ statement: "new" }), id: "mem-new", status: "active", supersedes: [old.id], createdOp: opId, lastOp: opId, createdAt: "t", updatedAt: "t" };
    const body = JSON.stringify({ opId, type: "supersede", record, oldIds: [old.id] });
    const { crc32 } = require("node:zlib");
    appendFileSync(join(dir, "ops.jsonl"), JSON.stringify({ crc: crc32(body), body }) + "\n");
    expect(m.list({ status: ["active"] }).map((r) => r.id)).toEqual([old.id]); // readers ignore the unapplied op
    expect(m.recover()).toBe(1);
    expect(m.list({ status: ["active"] }).map((r) => r.id)).toEqual(["mem-new"]);
    expect(m.recover()).toBe(0); // idempotent
  });

  it("rejects secrets and cross-scope supersession", () => {
    const m = new MemoryStore(tmp());
    expect(() => m.create(rec({ statement: "token: abcdefghijklmnop" }))).toThrow(MemoryRejected);
    const a = m.create(rec());
    expect(() => m.supersede([a.id], rec({ scope: "project:p2" }))).toThrow(MemoryRejected);
  });
});

describe("utilities", () => {
  it("matches globs", () => {
    expect(globToRegExp("src/main/java/**").test("src/main/java/a/B.java")).toBe(true);
    expect(globToRegExp("src/**/*.java").test("src/x/Y.java")).toBe(true);
    expect(globToRegExp("src/*.java").test("src/x/Y.java")).toBe(false);
  });
  it("detects secret-looking strings", () => {
    expect(findSecret("Authorization uses sk-ant-oat01-abcdefghijklmnop")).toBeDefined();
    expect(findSecret("use constructor injection")).toBeUndefined();
  });
  it("enforces exclusive locks; a released lock is available again; claimed-dead content never revokes a holder", () => {
    const p = join(tmp(), "repo.lock");
    const a = acquireFileLock(p, { purpose: "a" });
    expect(() => acquireFileLock(p, { purpose: "b" })).toThrow(LockHeldError);
    writeFileSync(p, JSON.stringify({ owner: "dead", pid: 999999, purpose: "repo" })); // content is informational only
    expect(() => acquireFileLock(p, { purpose: "b" })).toThrow(LockHeldError);
    a.release();
    acquireFileLock(p, { purpose: "b" }).release();
  });
});

describe("Agent V home resolution", () => {
  const withEnv = (env: { AGENT_V_HOME?: string; SUPERVISOR_HOME?: string }, fn: () => void) => {
    const prev = { a: process.env.AGENT_V_HOME, s: process.env.SUPERVISOR_HOME };
    for (const [k, v] of Object.entries({ AGENT_V_HOME: env.AGENT_V_HOME, SUPERVISOR_HOME: env.SUPERVISOR_HOME })) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fn(); } finally {
      if (prev.a === undefined) delete process.env.AGENT_V_HOME; else process.env.AGENT_V_HOME = prev.a;
      if (prev.s === undefined) delete process.env.SUPERVISOR_HOME; else process.env.SUPERVISOR_HOME = prev.s;
    }
  };

  it("uses AGENT_V_HOME, then the legacy SUPERVISOR_HOME, then ~/.agent-v", () => {
    withEnv({}, () => expect(supervisorHome()).toBe(join(homedir(), ".agent-v")));
    withEnv({ SUPERVISOR_HOME: "/tmp/legacy-home" }, () => expect(supervisorHome()).toBe("/tmp/legacy-home"));
    withEnv({ AGENT_V_HOME: "/tmp/av-home" }, () => expect(supervisorHome()).toBe("/tmp/av-home"));
    withEnv({ AGENT_V_HOME: "/tmp/same", SUPERVISOR_HOME: "/tmp/same/" }, () => expect(supervisorHome()).toBe("/tmp/same"));
  });

  it("refuses an ambiguous home instead of letting an inherited variable win", () => {
    withEnv({ AGENT_V_HOME: "/tmp/professional", SUPERVISOR_HOME: "/tmp/experiment" }, () => expect(() => supervisorHome()).toThrow(/different homes/));
  });

  it("treats both the new and the legacy default location as the default professional home", () => {
    expect(isDefaultHome(defaultHome())).toBe(true);
    expect(isDefaultHome(legacyDefaultHome())).toBe(true);
    expect(isDefaultHome(join(homedir(), ".openhands", "supervisor-experiments"))).toBe(false);
  });
});
