// Shared setup for the M1 acceptance scenarios (real Agent Server, real jail,
// real Maven verification; fake ACP worker + scripted Reasoner = zero quota).
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { defaultConfig, saveConfig, paths, type ProjectConfig, type SupervisorConfig } from "../../src/config.ts";
import { MemoryStore } from "../../src/memory.ts";
import { FixtureReasoner, type ReasonerCall } from "../../src/reasoner.ts";
import { SeatbeltSandbox, type SandboxProvider } from "../../src/sandbox/sandbox.ts";
import { AgentServerWorker } from "../../src/worker/agent-server.ts";
import { Supervisor, type SupervisorDeps } from "../../src/supervisor.ts";
import type { Action } from "../../src/actions.ts";
import type { WorkerRole } from "../../src/state.ts";
import { FAKE_AGENT, type AgentServerHandle } from "./harness.ts";

export const FIXTURE = new URL("../../fixtures/spring-boot-version", import.meta.url).pathname;
/** JDK 17 and Maven for the integration tests: JAVA17_HOME / MVN, otherwise discovered (macOS java_home, PATH). */
const discover = (argv: string[]): string => { try { return execFileSync(argv[0], argv.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
export const JAVA17 = process.env.JAVA17_HOME ?? discover(["/usr/libexec/java_home", "-v", "17"]);
export const MVN = process.env.MVN ?? discover(["/bin/sh", "-c", "command -v mvn"]);

export function freshHome(): string {
  // Short path: macOS limits unix-socket paths (JVM attach sockets live in the worker dir) to 104 bytes.
  const h = mkdtempSync("/tmp/sv-");
  process.env.SUPERVISOR_HOME = h;
  return h;
}

export function fixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sv-fixture-"));
  cpSync(FIXTURE, dir, { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  return dir;
}

export function project(path: string, id: string, over: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    id, path, kind: "fixture",
    verify: [{ id: "mvn-test", argv: [MVN, "-q", "-B", "test"], timeoutMs: 10 * 60_000, reportsDir: "target/surefire-reports", env: { JAVA_HOME: JAVA17 } }],
    egress: ["repo.maven.apache.org"], forbiddenPaths: ["pom.xml", ".mvn/**"], testGlobs: ["src/test/**/*.java"], mavenReadOnlyTail: true, jvmAttach: false, ...over, // fixture uses Mockito's subclass mock maker: no JVM attach needed
  };
}

export function config(as: AgentServerHandle, projects: ProjectConfig[], budgets: Partial<SupervisorConfig["budgets"]> = {}): SupervisorConfig {
  const c = defaultConfig();
  const cfg: SupervisorConfig = { ...c, agentServer: { url: as.url, apiKeyFile: as.keyFile }, projects, budgets: { ...c.budgets, ...budgets } };
  saveConfig(cfg);
  return cfg;
}

export interface FakeTurn { match?: string; steps: object[]; reply: string }

export function makeSupervisor(o: {
  cfg: SupervisorConfig; reasoner: FixtureReasoner; scripts: Partial<Record<WorkerRole, FakeTurn[]>>; sandbox?: SandboxProvider; faults?: SupervisorDeps["faults"]; requireReview?: boolean; unreachableTimeoutMs?: number;
}): Supervisor {
  return new Supervisor({
    cfg: o.cfg, reasoner: o.reasoner, sandbox: o.sandbox ?? new SeatbeltSandbox(),
    adapter: new AgentServerWorker(o.cfg.agentServer.url, o.cfg.agentServer.apiKeyFile),
    memory: new MemoryStore(paths.memory()),
    engines: {
      fake: {
        name: "fake", acpServer: "custom", inner: [process.execPath, FAKE_AGENT], egress: [], extraReadable: [dirname(FAKE_AGENT)],
        envFor: (role) => ({ FAKE_ACP_SCRIPT: JSON.stringify({ turns: o.scripts[role] ?? [] }) }),
      },
    },
    defaultEngine: "fake", pollMs: 400, faults: o.faults, requireReview: o.requireReview ?? true, unreachableTimeoutMs: o.unreachableTimeoutMs,
  });
}

// ------------------------------------------------------------------ scripted Reasoner helpers

export const lastObservation = (pack: string): { kind: string; summary: string } | undefined => {
  const sec = pack.split("## RECENT OBSERVATIONS")[1]?.split("\n## ")[0] ?? "";
  const lines = sec.split("\n").filter((l) => l.startsWith("- #"));
  const m = /^- #\d+ ([\w-]+): (.*)$/.exec(lines.at(-1) ?? "");
  return m ? { kind: m[1], summary: m[2] } : undefined;
};
export const observations = (pack: string) => (pack.split("## RECENT OBSERVATIONS")[1]?.split("\n## ")[0] ?? "").split("\n").filter((l) => l.startsWith("- #"));
export const bindingIds = (pack: string): string[] => [...pack.matchAll(/- \[(mem-[a-z0-9-]+)\] (?:RULE|DEFAULT)/g)].map((m) => m[1]);
export const mode = (pack: string): string => /mode=(\w+)/.exec(pack)?.[1] ?? "";
export const hasImplementer = (pack: string) => !pack.includes("Implementer session: none yet");

/** Requirement ids shown to the Reasoner (R1 = the task; answers and change requests add more). */
export const requirementIds = (pack: string): string[] => { const ids = [...pack.matchAll(/^- (R\d+) \(/gm)].map((m) => m[1]); return ids.length ? ids : ["R1"]; };

export const VERSION_PLAN = (pack: string, extraSteps: string[] = []): Action => ({
  type: "PROPOSE_PLAN",
  rationale: "Requirements are clear enough; propose a minimal plan.",
  plan: {
    approach: "Add VersionService reading app.version and a VersionController exposing GET /api/version, with a MockMvc test.",
    steps: ["Create VersionService (reads app.version)", "Create VersionController delegating to the service", "Add VersionControllerTest", ...extraSteps],
    criteria: [
      // Phase 4: material clarification answers are requirements too; the plan covers every requirement shown.
      { id: "AC1", text: "GET /api/version returns 200 with JSON {\"version\":\"1.4.2\"} from app.version", evidenceType: "test", requirementIds: requirementIds(pack) },
      { id: "AC2", text: "Existing greeting behaviour still passes", evidenceType: "test", requirementIds: ["R1"], regression: true },
      { id: "AC3", text: "Implementation added in the main source tree", evidenceType: "diff", requirementIds: ["R1"] },
    ],
    touchSet: ["src/main/java/**", "src/test/java/**"],
    facts: [],
    assumptions: [],
    proposedChanges: [
      { path: "src/main/java/com/example/fixture/VersionService.java", action: "create", reason: "reads app.version" },
      { path: "src/main/java/com/example/fixture/VersionController.java", action: "create", reason: "GET /api/version" },
      { path: "src/test/java/com/example/fixture/VersionControllerTest.java", action: "create", reason: "MockMvc test" },
    ],
    configReferences: [{ file: "src/main/resources/application.properties", key: "app.version", status: "existing" }],
    unresolvedDecisions: [],
    risks: ["property missing at runtime"],
    alternatives: [{ option: "Read version from the jar manifest", rejectedBecause: "not available in tests" }],
    memoryCited: bindingIds(pack),
    memoryNotApplied: [],
  },
});

export const COMPLETE_VERSION: Action = {
  type: "COMPLETE",
  rationale: "Verification evidence shows the criteria are met.",
  criteria: [
    { id: "AC1", status: "met", evidenceRefs: ["com.example.fixture.VersionControllerTest.returnsConfiguredVersion"] },
    { id: "AC2", status: "met", evidenceRefs: ["com.example.fixture.GreetingControllerTest.greetingReturnsHello"] },
    { id: "AC3", status: "met", evidenceRefs: ["src/main/java/com/example/fixture/VersionController.java"] },
  ],
};

export function reasoner(fn: (pack: string, n: number, c: ReasonerCall) => Action): FixtureReasoner {
  return new FixtureReasoner((c, n) => fn(c.pack, n, c));
}

// ------------------------------------------------------------------ fake worker code

export const VERSION_SERVICE = `package com.example.fixture;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class VersionService {
    private final String version;

    public VersionService(@Value("\${app.version}") String version) {
        this.version = version;
    }

    public String version() {
        return version;
    }
}
`;
export const VERSION_CONTROLLER = `package com.example.fixture;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class VersionController {
    private final VersionService service;

    public VersionController(VersionService service) {
        this.service = service;
    }

    @GetMapping("/api/version")
    public Map<String, String> version() {
        return Map.of("version", service.version());
    }
}
`;
export const BUGGY_CONTROLLER = VERSION_CONTROLLER.replace("service.version()", "\"0.0.0\"");
export const VERSION_TEST = `package com.example.fixture;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.test.web.servlet.MockMvc;

@SpringBootTest
@AutoConfigureMockMvc
class VersionControllerTest {
    @Autowired
    private MockMvc mvc;

    @Test
    void returnsConfiguredVersion() throws Exception {
        mvc.perform(get("/api/version"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.version").value("1.4.2"));
    }
}
`;
const P = "src/main/java/com/example/fixture";
const T = "src/test/java/com/example/fixture";
export const write = (path: string, content: string) => ({ write: { path, content } });
export const IMPL_BUGGY = [write(`${P}/VersionService.java`, VERSION_SERVICE), write(`${P}/VersionController.java`, BUGGY_CONTROLLER), write(`${T}/VersionControllerTest.java`, VERSION_TEST)];
export const IMPL_FIX = [write(`${P}/VersionController.java`, VERSION_CONTROLLER)];
export const IMPL_GOOD = [write(`${P}/VersionService.java`, VERSION_SERVICE), write(`${P}/VersionController.java`, VERSION_CONTROLLER), write(`${T}/VersionControllerTest.java`, VERSION_TEST)];
export const REVIEW_OK: FakeTurn = { steps: [], reply: 'Reviewed the diff against AC1-AC3; the controller delegates to a service and the test covers the endpoint.\nREVIEW_RESULT: {"blocking": [], "nonBlocking": ["consider exposing build time too"], "coverage": {"AC1": {"tests": ["com.example.fixture.VersionControllerTest#returnsConfiguredVersion"], "covers": true, "why": "asserts status and the version field"}, "AC2": {"tests": ["com.example.fixture.GreetingControllerTest#greetingReturnsHello"], "covers": true, "why": "unchanged greeting test still asserts the message"}}}' };
export { paths };

import { Journal } from "../../src/journal.ts";
import { reduce, emptyTask, type TaskState } from "../../src/state.ts";
/** Authoritative, read-only view of a task (the journal), safe while a run is in progress. */
export const taskState = (id: string): TaskState => Journal.peek(paths.task(id), reduce, emptyTask);
