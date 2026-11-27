// Stage 4a (O3) + Stage 3a, end to end with ZERO quota: a small greenfield Java project built node by node by the
// EXISTING Supervisor (real Agent Server, real jail, real Maven verification, real review gate, real delivery), with a
// REPLAY worker (the existing fake ACP agent applying PREPARED patches) and a scripted Reasoner. The test plays the
// engineer exactly where the engineer acts: plan approval or rejection per task, and acceptance of each exact artifact.
// Learning is opted in for this disposable home: candidates are extracted automatically at task completion.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IT, startAgentServer, FAKE_AGENT, type AgentServerHandle } from "./harness.ts";
import { freshHome, JAVA17, MVN, reasoner, mode, lastObservation, hasImplementer, requirementIds, bindingIds, taskState } from "./setup.ts";
import { defaultConfig, paths, saveConfig, type ProjectConfig, type SupervisorConfig } from "../../src/config.ts";
import { MemoryStore } from "../../src/memory.ts";
import { SeatbeltSandbox } from "../../src/sandbox/sandbox.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { Supervisor } from "../../src/supervisor.ts";
import type { Action } from "../../src/actions.ts";
import { ProjectOrchestrator, SimulatedProjectCrash, type StepResult } from "../../src/project/orchestrator.ts";
import { initGreenfield } from "../../src/project/integration.ts";
import { jailedAcceptanceRunner, supervisorEngine } from "../../src/project/runtime.ts";
import type { ProjectSpec } from "../../src/project/spec.ts";
import { pendingCandidates } from "../../src/learning/learn.ts";

const PKG = "src/main/java/com/example/notes", TPKG = "src/test/java/com/example/notes";
const MVN_TEST = [MVN, "-q", "-B", "test"];
const SKELETON: Record<string, string> = {
  "pom.xml": readFileSync(new URL("../../fixtures/spring-boot-version/pom.xml", import.meta.url), "utf8").replace("<artifactId>fixture</artifactId>", "<artifactId>notes</artifactId>").replace("<name>supervisor-fixture</name>", "<name>notes</name>"),
  ".gitignore": "target/\n",
  "src/main/resources/application.properties": "spring.main.banner-mode=off\n",
  "src/test/resources/mockito-extensions/org.mockito.plugins.MockMaker": readFileSync(new URL("../../fixtures/spring-boot-version/src/test/resources/mockito-extensions/org.mockito.plugins.MockMaker", import.meta.url), "utf8"),
  [`${PKG}/NotesApplication.java`]: `package com.example.notes;\n\nimport org.springframework.boot.SpringApplication;\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n\n@SpringBootApplication\npublic class NotesApplication {\n    public static void main(String[] args) {\n        SpringApplication.run(NotesApplication.class, args);\n    }\n}\n`,
};
const NOTE = `package com.example.notes.domain;\n\npublic record Note(long id, String title, String body) {\n}\n`;
const REPO = `package com.example.notes.domain;\n\nimport java.util.ArrayList;\nimport java.util.Comparator;\nimport java.util.List;\nimport java.util.Map;\nimport java.util.Optional;\nimport java.util.concurrent.ConcurrentHashMap;\nimport java.util.concurrent.atomic.AtomicLong;\nimport org.springframework.stereotype.Repository;\n\n@Repository\npublic class NoteRepository {\n    private final AtomicLong ids = new AtomicLong();\n    private final Map<Long, Note> notes = new ConcurrentHashMap<>();\n\n    public Note save(String title, String body) {\n        Note n = new Note(ids.incrementAndGet(), title, body);\n        notes.put(n.id(), n);\n        return n;\n    }\n\n    public Optional<Note> findById(long id) {\n        return Optional.ofNullable(notes.get(id));\n    }\n\n    public List<Note> findAll() {\n        List<Note> all = new ArrayList<>(notes.values());\n        all.sort(Comparator.comparingLong(Note::id));\n        return all;\n    }\n}\n`;
const REPO_TEST = `package com.example.notes.domain;\n\nimport static org.junit.jupiter.api.Assertions.assertEquals;\nimport static org.junit.jupiter.api.Assertions.assertTrue;\n\nimport org.junit.jupiter.api.Test;\n\nclass NoteRepositoryTest {\n    @Test\n    void savesAndFinds() {\n        NoteRepository r = new NoteRepository();\n        Note n = r.save("t", "b");\n        assertEquals(n, r.findById(n.id()).orElseThrow());\n    }\n\n    @Test\n    void missingIsEmpty() {\n        assertTrue(new NoteRepository().findById(42).isEmpty());\n    }\n}\n`;
const controller = (o: { list: boolean; planted?: boolean }) => `package com.example.notes.web;\n\nimport com.example.notes.domain.Note;\nimport com.example.notes.domain.NoteRepository;\nimport java.util.List;\nimport org.springframework.http.HttpStatus;\nimport org.springframework.http.ResponseEntity;\nimport org.springframework.web.bind.annotation.GetMapping;\nimport org.springframework.web.bind.annotation.PathVariable;\nimport org.springframework.web.bind.annotation.PostMapping;\nimport org.springframework.web.bind.annotation.RequestBody;\nimport org.springframework.web.bind.annotation.RequestMapping;\nimport org.springframework.web.bind.annotation.RestController;\n\n@RestController\n@RequestMapping("/api/notes")\npublic class NotesController {\n    public record NewNote(String title, String body) {}\n\n    private final NoteRepository repository;\n\n    public NotesController(NoteRepository repository) {\n        this.repository = repository;\n    }\n\n    @PostMapping\n    public ResponseEntity<Note> create(@RequestBody NewNote n) {\n        return ResponseEntity.status(HttpStatus.CREATED).body(repository.save(n.title(), n.body()));\n    }\n\n    @GetMapping("/{id}")\n    public ResponseEntity<Note> get(@PathVariable long id) {\n${o.planted ? "        return ResponseEntity.ok(repository.findById(id).orElse(null));\n" : "        return repository.findById(id).map(ResponseEntity::ok).orElse(ResponseEntity.notFound().build());\n"}    }\n${o.list ? "\n    @GetMapping\n    public List<Note> list() {\n        return repository.findAll();\n    }\n" : ""}}\n`;
const mvcTest = (cls: string, method: string, body: string) => `package com.example.notes.web;\n\nimport static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;\nimport static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;\nimport static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;\nimport static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;\n\nimport org.junit.jupiter.api.Test;\nimport org.springframework.beans.factory.annotation.Autowired;\nimport org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;\nimport org.springframework.boot.test.context.SpringBootTest;\nimport org.springframework.http.MediaType;\nimport org.springframework.test.web.servlet.MockMvc;\n\n@SpringBootTest\n@AutoConfigureMockMvc\nclass ${cls} {\n    @Autowired\n    private MockMvc mvc;\n\n    @Test\n    void ${method}() throws Exception {\n${body}    }\n}\n`;
const CREATE = `        mvc.perform(post("/api/notes").contentType(MediaType.APPLICATION_JSON).content("{\\"title\\":\\"a\\",\\"body\\":\\"b\\"}")).andExpect(status().isCreated());\n`;
const CONTROLLER_TEST = mvcTest("NotesControllerTest", "createsAndReadsNote", `${CREATE}        mvc.perform(get("/api/notes/1")).andExpect(status().isOk()).andExpect(jsonPath("$.title").value("a"));\n`);
const LIST_TEST = mvcTest("NotesListTest", "listsNotes", `${CREATE}        mvc.perform(get("/api/notes")).andExpect(status().isOk()).andExpect(jsonPath("$[0].title").value("a"));\n`);
// The project-wide acceptance suite: never in the repository, never visible to workers.
const SUITES: { id: string; requirements: string[]; files: Record<string, string> }[] = [
  { id: "S-PR2", requirements: ["PR2"], files: { "src/test/java/com/example/notes/web/CreateReadAcceptanceTest.java": mvcTest("CreateReadAcceptanceTest", "unknownNotesAre404", `        mvc.perform(get("/api/notes/999")).andExpect(status().isNotFound());\n`) } },
  { id: "S-PR3", requirements: ["PR3"], files: { "src/test/java/com/example/notes/web/ListAcceptanceTest.java": mvcTest("ListAcceptanceTest", "createdNotesAreListed", `${CREATE}        mvc.perform(get("/api/notes")).andExpect(status().isOk()).andExpect(jsonPath("$[0].title").value("a"));\n`) } },
];
const CHANGES: Record<string, Record<string, string>> = {
  N1: { [`${PKG}/domain/Note.java`]: NOTE, [`${PKG}/domain/NoteRepository.java`]: REPO, [`${TPKG}/domain/NoteRepositoryTest.java`]: REPO_TEST },
  N2: { [`${PKG}/web/NotesController.java`]: controller({ list: false }), [`${TPKG}/web/NotesControllerTest.java`]: CONTROLLER_TEST },
  "N3a1": { [`${PKG}/web/NotesController.java`]: controller({ list: true, planted: true }), [`${TPKG}/web/NotesListTest.java`]: LIST_TEST },
  "N3a2": { [`${PKG}/web/NotesController.java`]: controller({ list: true }), [`${TPKG}/web/NotesListTest.java`]: LIST_TEST },
};
const BRANCH = "supervisor/integration/notes";
const SPEC: ProjectSpec = {
  version: 1, id: "notes", title: "Notes service", description: "A small notes HTTP service", language: "java",
  requirements: [{ id: "PR1", text: "Notes (id, title, body) are stored in memory and found by id." }, { id: "PR2", text: "POST /api/notes creates a note (201); GET /api/notes/{id} returns it, or 404 when it does not exist." }, { id: "PR3", text: "GET /api/notes lists all notes in id order." }],
  constraints: [{ id: "AC-1", text: "Layered: web controllers call the domain repository; the domain never depends on web." }, { id: "AC-2", text: "No new dependencies beyond spring-boot-starter-web and spring-boot-starter-test." }],
  nodes: [
    { id: "N1", title: "Domain", description: "Add the Note record and an in-memory NoteRepository with unit tests.", requirements: ["PR1"], dependsOn: [], paths: [`${PKG}/domain/**`, `${TPKG}/domain/**`] },
    { id: "N2", title: "Create and read", description: "Add NotesController with POST /api/notes and GET /api/notes/{id}.", requirements: ["PR2"], dependsOn: ["N1"], paths: [`${PKG}/web/**`, `${TPKG}/web/**`] },
    { id: "N3", title: "List", description: "Add GET /api/notes listing all notes.", requirements: ["PR3"], dependsOn: ["N2"], paths: [`${PKG}/web/**`, `${TPKG}/web/**`] },
  ],
  acceptance: { suites: SUITES, verify: [{ id: "acceptance", argv: [MVN, "-q", "-B", "-o", "test"], timeoutMs: 10 * 60_000, reportsDir: "target/surefire-reports", env: { JAVA_HOME: JAVA17 } }] },
  repository: { projectId: "notes-repo", integrationBranch: BRANCH },
  skeleton: SKELETON,
};

// Per node: what the scripted Reasoner plans and claims (tests named by id, as the gate requires).
const NODE_PLAN: Record<string, { criteria: { id: string; text: string; evidenceType: "test" | "diff"; regression?: boolean; ref: string }[]; changes: { path: string; action: "create" | "modify" }[]; coverage: Record<string, string> }> = {
  N1: { criteria: [{ id: "AC1", text: "NoteRepository saves notes and finds them by id", evidenceType: "test", ref: "com.example.notes.domain.NoteRepositoryTest.savesAndFinds" }, { id: "AC2", text: "Domain code added under the domain package", evidenceType: "diff", ref: `${PKG}/domain/NoteRepository.java` }], changes: [{ path: `${PKG}/domain/Note.java`, action: "create" }, { path: `${PKG}/domain/NoteRepository.java`, action: "create" }, { path: `${TPKG}/domain/NoteRepositoryTest.java`, action: "create" }], coverage: { AC1: "com.example.notes.domain.NoteRepositoryTest#savesAndFinds" } },
  N2: { criteria: [{ id: "AC1", text: "POST /api/notes creates a note that GET /api/notes/{id} returns", evidenceType: "test", ref: "com.example.notes.web.NotesControllerTest.createsAndReadsNote" }, { id: "AC2", text: "Existing domain behaviour still passes", evidenceType: "test", regression: true, ref: "com.example.notes.domain.NoteRepositoryTest.savesAndFinds" }, { id: "AC3", text: "Controller added in the web package", evidenceType: "diff", ref: `${PKG}/web/NotesController.java` }], changes: [{ path: `${PKG}/web/NotesController.java`, action: "create" }, { path: `${TPKG}/web/NotesControllerTest.java`, action: "create" }], coverage: { AC1: "com.example.notes.web.NotesControllerTest#createsAndReadsNote", AC2: "com.example.notes.domain.NoteRepositoryTest#savesAndFinds" } },
  N3: { criteria: [{ id: "AC1", text: "GET /api/notes lists created notes", evidenceType: "test", ref: "com.example.notes.web.NotesListTest.listsNotes" }, { id: "AC2", text: "Create and read still pass", evidenceType: "test", regression: true, ref: "com.example.notes.web.NotesControllerTest.createsAndReadsNote" }, { id: "AC3", text: "List endpoint added to the controller", evidenceType: "diff", ref: `${PKG}/web/NotesController.java` }], changes: [{ path: `${PKG}/web/NotesController.java`, action: "modify" }, { path: `${TPKG}/web/NotesListTest.java`, action: "create" }], coverage: { AC1: "com.example.notes.web.NotesListTest#listsNotes", AC2: "com.example.notes.web.NotesControllerTest#createsAndReadsNote" } },
};
const nodeOf = (pack: string) => /\[notes\/(N\d)\]/.exec(pack)?.[1] ?? "?";
const attemptOf = (pack: string) => Number(/Project node N\d of notes, attempt (\d)/.exec(pack)?.[1] ?? 1);

/** Prepared patches: built BEFORE the run from the change sets, against the exact head each attempt starts from. */
function preparePatches(dir: string): Record<string, string> {
  const scratch = mkdtempSync(join(tmpdir(), "sv-prep-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: scratch, encoding: "utf8" });
  for (const [p, c] of Object.entries(SKELETON)) { mkdirSync(join(scratch, p, ".."), { recursive: true }); writeFileSync(join(scratch, p), c); }
  g("init", "-q", "-b", "main"); g("add", "-A"); g("-c", "user.name=prep", "-c", "user.email=prep@example.invalid", "commit", "-qm", "skeleton");
  const out: Record<string, string> = {};
  const step = (key: string, keep: boolean) => {
    for (const [p, c] of Object.entries(CHANGES[key])) { mkdirSync(join(scratch, p, ".."), { recursive: true }); writeFileSync(join(scratch, p), c); }
    g("add", "-A");
    out[key] = join(dir, `${key}.patch`);
    writeFileSync(out[key], g("diff", "--cached", "--binary"));
    if (keep) g("-c", "user.name=prep", "-c", "user.email=prep@example.invalid", "commit", "-qm", key); else { g("reset", "-q", "--hard"); }
  };
  step("N1", true); step("N2", true); step("N3a1", false); step("N3a2", true);
  return out;
}

let as: AgentServerHandle;
beforeAll(async () => { if (IT) as = await startAgentServer(); }, 180_000);
afterAll(async () => { if (IT) await as?.stop(); });

describe.runIf(IT)("O3: greenfield project, replay worker, integration branch, learning at task completion", () => {
  it("builds a 3-node project with the existing Supervisor; refuses a regressed node at project acceptance; integrates the retry; recovers a crash; extracts candidates", async () => {
    freshHome();
    const patchDir = mkdtempSync("/tmp/sv-patches-"); // outside $HOME: readable inside the jail, like the fake agent itself
    const patches = preparePatches(patchDir);
    const repo = join(mkdtempSync(join(tmpdir(), "sv-greenfield-")), "notes");
    await initGreenfield(repo, { projectId: "notes", branch: BRANCH, skeleton: SKELETON });
    const project: ProjectConfig = {
      id: "notes-repo", path: execFileSync("realpath", [repo], { encoding: "utf8" }).trim(), kind: "fixture",
      verify: [{ id: "mvn-test", argv: MVN_TEST, timeoutMs: 10 * 60_000, reportsDir: "target/surefire-reports", env: { JAVA_HOME: JAVA17 } }],
      egress: ["repo.maven.apache.org"], forbiddenPaths: ["pom.xml", ".mvn/**"], testGlobs: ["src/test/**/*.java"], mavenReadOnlyTail: true, jvmAttach: false,
    };
    const cfg: SupervisorConfig = { ...defaultConfig(), agentServer: { url: as.url, apiKeyFile: as.keyFile }, projects: [project], learning: { environment: "disposable-evaluation", autoExtract: true } };
    saveConfig(cfg);
    const r = reasoner((pack) => {
      const node = nodeOf(pack), a = attemptOf(pack), np = NODE_PLAN[node];
      const last = lastObservation(pack);
      switch (mode(pack)) {
        case "Clarifying": return {
          type: "PROPOSE_PLAN", rationale: "The node is specified by the project.",
          plan: {
            approach: `Implement node ${node} exactly as specified.`, steps: np.changes.map((c) => `${c.action} ${c.path}`),
            criteria: np.criteria.map((c) => ({ id: c.id, text: c.text, evidenceType: c.evidenceType, requirementIds: c.regression ? ["R1"] : requirementIds(pack), ...(c.regression ? { regression: true } : {}) })),
            touchSet: SPEC.nodes.find((n) => n.id === node)!.paths, facts: [], assumptions: [],
            proposedChanges: np.changes.map((c) => ({ ...c, reason: "node scope" })), configReferences: [], unresolvedDecisions: [], risks: [], alternatives: [],
            memoryCited: bindingIds(pack), memoryNotApplied: [],
          },
        } as Action;
        case "Executing":
          if (!hasImplementer(pack)) return { type: "DELEGATE", rationale: "Plan approved.", engine: "fake", instruction: `REPLAY ${node}a${a}: apply the prepared change set for node ${node}.` };
          if (last?.kind === "worker") return { type: "RUN_VERIFICATION", rationale: "Verify the change." };
          if (last?.kind === "verification" && last.summary.includes("PASSED")) return { type: "COMPLETE", rationale: "Evidence shows the criteria are met.", criteria: np.criteria.map((c) => ({ id: c.id, status: "met", evidenceRefs: [c.ref] })) };
          return { type: "ESCALATE", rationale: "unexpected", escalation: { reason: `unexpected observation ${last?.kind}: ${last?.summary}`, options: [] } };
      }
      throw new Error(`unexpected mode ${mode(pack)}`);
    });
    // The replay worker: the existing fake ACP agent applying the prepared patch for this node attempt (N1, N2: one attempt).
    const replay = (key: string) => ({ match: `REPLAY ${key}:`, steps: [{ shell: `git apply --whitespace=nowarn ${patches[key.startsWith("N3") ? key : key.slice(0, 2)]}` }], reply: `Applied the prepared change set ${key}.` });
    const review = (node: string) => ({ match: `[notes/${node}]`, steps: [], reply: `Reviewed node ${node}.\nREVIEW_RESULT: ${JSON.stringify({ blocking: [], nonBlocking: [], coverage: Object.fromEntries(Object.entries(NODE_PLAN[node].coverage).map(([ac, t]) => [ac, { tests: [t], covers: true, why: "asserts the behaviour" }])) })}` });
    const sv = new Supervisor({
      cfg, reasoner: r, sandbox: new SeatbeltSandbox(), adapter: new AgentServerWorker(cfg.agentServer.url, cfg.agentServer.apiKeyFile), memory: new MemoryStore(paths.memory()),
      engines: { fake: { name: "fake", acpServer: "custom", inner: [process.execPath, FAKE_AGENT], egress: [], extraReadable: [dirname(FAKE_AGENT)], envFor: (role) => ({ FAKE_ACP_SCRIPT: JSON.stringify({ turns: role === "implementer" ? ["N1a1", "N2a1", "N3a1", "N3a2"].map(replay) : ["N1", "N2", "N3"].map(review) }) }) } },
      defaultEngine: "fake", pollMs: 400, requireReview: true,
    });
    const orchestrator = (faults?: ConstructorParameters<typeof ProjectOrchestrator>[0]["faults"]) => new ProjectOrchestrator({ engine: supervisorEngine(sv), acceptance: jailedAcceptanceRunner(new SeatbeltSandbox(), "notes"), memory: new MemoryStore(paths.memory()), faults });
    await orchestrator().create(SPEC, project.path);

    const decisions: string[] = [];
    let crashed = false;
    let last: StepResult | undefined;
    for (let i = 0; i < 30; i++) {
      // A fresh orchestrator every step: everything it needs is in the durable project journal.
      const o = orchestrator(!crashed ? { crashAfter: "integration-started" } : undefined);
      try { last = await o.step("notes"); } catch (e) { if (e instanceof SimulatedProjectCrash) { crashed = true; decisions.push("CRASH"); continue; } throw e; }
      if (last.status === "completed") break;
      if (last.status === "blocked") {
        decisions.push(`blocked:${last.nodeId}`);
        expect(last.nodeId).toBe("N3");
        expect(last.reason).toContain("project acceptance failed");
        o.retry("notes", "N3", "the prepared patch dropped the 404; retry with the corrected change");
        continue;
      }
      const t = taskState(last.taskId);
      if (last.mode === "AwaitingApproval") {
        // The engineer rejects the first plan of N2 and of the N3 retry with nearly the same correction: learning should consolidate it.
        const node = nodeOf(t.title);
        if (((node === "N2" && !t.retryOf) || (node === "N3" && t.retryOf)) && t.plan!.version === 1) {
          await sv.reject(last.taskId, "Unknown note ids must return 404, never 200 with an empty body", undefined, { expect: { planVersion: 1 } });
          decisions.push(`reject:${node}`);
        } else { await sv.approve(last.taskId, { expect: { planVersion: t.plan!.version } }); decisions.push(`approve:${node}`); }
      } else if (last.mode === "ReadyForReview") {
        await sv.accept(last.taskId, { artifact: t.verifications.at(-1)!.candidate!.artifactSha }); decisions.push(`accept:${nodeOf(t.title)}`);
      } else throw new Error(`unexpected wait: ${JSON.stringify(last)} ${t.modeReason}`);
    }
    expect(last).toMatchObject({ status: "completed", acceptance: true });
    expect(decisions).toEqual(["approve:N1", "accept:N1", "CRASH", "reject:N2", "approve:N2", "accept:N2", "approve:N3", "accept:N3", "blocked:N3", "reject:N3", "approve:N3", "accept:N3"]);

    const git = (...a: string[]) => execFileSync("git", a, { cwd: project.path, encoding: "utf8" }).trim();
    // Integration: one commit per integrated node on the dedicated branch; main never moved; the checkout is clean.
    expect(git("log", "--format=%an|%s", BRANCH).split("\n").map((s) => s.split("]")[0])).toEqual(["Supervisor integration|[notes/N3", "Supervisor integration|[notes/N2", "Supervisor integration|[notes/N1", "Supervisor integration|Greenfield skeleton for notes"]);
    expect(git("branch", "--format=%(refname:short)")).toBe(BRANCH); // no main, no other branch: nothing else was ever committed to
    expect(git("status", "--porcelain")).toBe("");
    expect(git("show", `${BRANCH}:${PKG}/web/NotesController.java`)).toContain("ResponseEntity.notFound()");
    // The acceptance suite never entered the repository.
    expect(git("ls-tree", "-r", "--name-only", BRANCH)).not.toMatch(/AcceptanceTest/);
    // Each node task started from the previous integration commit; the regressed attempt's task is final and untouched.
    const st = orchestrator().status("notes");
    expect(st.nodes.map((n) => [n.id, n.status, n.attempt])).toEqual([["N1", "integrated", 1], ["N2", "integrated", 1], ["N3", "integrated", 2]]);
    expect(taskState(st.nodes[1].taskId!).workspace!.baseHead).toBe(st.nodes[0].commit);
    const n3 = taskState(st.nodes[2].taskId!);
    expect(n3.retryOf).toBeTruthy();
    expect(taskState(n3.retryOf!).mode).toBe("Done"); // accepted by the engineer, then refused by PROJECT acceptance: node done ≠ project done
    const store = new MemoryStore(paths.memory());
    expect(store.list().find((x) => x.key === `episode:${n3.retryOf}`)).toMatchObject({ status: "invalidated" }); // not a precedent: its code is not in the project
    expect(store.list({ status: ["active"] }).filter((x) => x.kind === "episode")).toHaveLength(3);
    // Learning: candidates were extracted at task completion, and the repeated correction was consolidated.
    const pending = pendingCandidates(new MemoryStore(paths.memory()));
    expect(pending.filter((c) => c.learning?.signal === "plan-rejection").length).toBeGreaterThanOrEqual(1);
    expect(pending.some((c) => c.learning?.signal === "consolidated" && c.learning.independentTasks === 2)).toBe(true);
    expect(pending.every((c) => c.status === "candidate")).toBe(true);
  }, 1_800_000);
});
