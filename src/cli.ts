#!/usr/bin/env node
// Supervisor CLI. Usage: node supervisor/src/cli.ts <command> ... (see `help`).
import { taskMetrics } from "./metrics.ts";
import { resultsLedger } from "./ledger.ts";
import { fetchAgentServerInfo } from "./core/provenance.ts";
import { confirm, isBinding, propose, readClassifications, statusBySubject, type SubjectKind } from "./evidence/classification.ts";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { API_PREFIX, createSupervisorApi, listenLoopback } from "./api/server.ts";
import { join, resolve } from "node:path";
import { checkPrerequisites, defaultConfig, isDefaultHome, findProject, loadConfig, normalizeRemote, paths, projectIdFor, saveConfig, supervisorHome, type Budgets, type ProjectConfig, type SupervisorConfig } from "./config.ts";
import { ensureDir } from "./util/fs.ts";
import { exec } from "./util/misc.ts";
import { MemoryStore, scopesFor, type Generality, type MemoryKind, type NewRecord } from "./memory.ts";
import { ClaudeCliReasoner } from "./reasoner.ts";
import { SeatbeltSandbox } from "./sandbox/sandbox.ts";
import { AgentServerWorker } from "./worker/agent-server.ts";
import { sandboxSelfTest } from "./worker/jail.ts";
import { adapterDir, CLAUDE_ADAPTER, installAdapter, verifyAdapter } from "./worker/adapter.ts";
import { Supervisor, type EngineSpec } from "./supervisor.ts";
import { SupervisorCommands } from "./commands/commands.ts";
import { detachedRunDriver, serveAcpStdio } from "./acp/agent.ts";
import { serveMcpStdio } from "./mcp/server.ts";
import { reduce, emptyTask, type TaskState } from "./state.ts";
import { Journal } from "./journal.ts";
import { acceptCandidate, learningEnvironment, pendingCandidates, rejectCandidate, rejectedAtIntegration, reviseRecord, usageSummary } from "./learning/learn.ts";
import { learnFromTask, sweep } from "./learning/run.ts";
import { reconsider } from "./learning/reconsider.ts";
import { ProjectOrchestrator } from "./project/orchestrator.ts";
import { ExperimentBroker, loadBundle, sweepExperiment } from "./experiment/broker.ts";
import { runLearnerSession } from "./experiment/session.ts";
import { cliReflector, runPrescribed } from "./experiment/prescribed.ts";
import { runJudge } from "./experiment/judge.ts";
import { loadComparator } from "./experiment/comparator.ts";
import { homedir } from "node:os";
import { initGreenfield } from "./project/integration.ts";
import { jailedAcceptanceRunner, supervisorEngine } from "./project/runtime.ts";
import { validateSpec, type ProjectSpec } from "./project/spec.ts";
import type { DismissalDisposition } from "./learning/extract.ts";

type Flags = Record<string, string[]>;
function parse(argv: string[]): { pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      const v = next === undefined || next.startsWith("--") ? "true" : (i++, next);
      (flags[k] ??= []).push(v);
    } else pos.push(a);
  }
  return { pos, flags };
}
const one = (f: Flags, k: string) => f[k]?.at(-1);
const out = (s: string) => process.stdout.write(s + "\n");

function engines(cfg: SupervisorConfig): Record<string, EngineSpec> {
  const e: Record<string, EngineSpec> = {};
  if (checkPrerequisites(cfg).find((p) => p.id === "P1")?.ok) {
    // L9: the pinned adapter is pre-provisioned once and launched directly (no per-worker npx, so no
    // registry egress for workers). The Supervisor and the launcher verify it before use (fail closed).
    const dir = adapterDir(supervisorHome(), CLAUDE_ADAPTER);
    e.claude = {
      name: "claude", acpServer: "claude-code", inner: [process.execPath, join(dir, CLAUDE_ADAPTER.entry)],
      egress: [...(cfg.providerEgress.claude ?? [])], tokenFile: cfg.claude.oauthTokenFile, adapter: { dir, spec: CLAUDE_ADAPTER },
    };
  }
  return e;
}

/** `claude --version` (a local query, no model call), recorded in run provenance; undefined when unavailable. */
let cliVersion: string | null | undefined;
function reasonerCliVersion(): string | undefined {
  if (cliVersion === undefined) {
    try { cliVersion = execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0] || null; } catch { cliVersion = null; }
  }
  return cliVersion ?? undefined;
}

function supervisor(cfg: SupervisorConfig): Supervisor {
  return new Supervisor({
    cfg,
    reasoner: new ClaudeCliReasoner({ model: cfg.claude.reasonerModel, effort: cfg.claude.reasonerEffort, cwd: join(paths.run(), "reasoner-cwd") }),
    sandbox: new SeatbeltSandbox(),
    adapter: new AgentServerWorker(cfg.agentServer.url, cfg.agentServer.apiKeyFile),
    memory: new MemoryStore(paths.memory()),
    engines: engines(cfg),
    defaultEngine: "claude",
    log: (m) => process.stderr.write(m + "\n"),
    reasonerCliVersion,
    agentServerInfo: () => fetchAgentServerInfo(cfg.agentServer.url),
  });
}

function taskState(id: string): TaskState {
  if (!existsSync(join(paths.task(id), "journal.jsonl"))) throw new Error(`unknown task ${id}`);
  return Journal.peek(paths.task(id), reduce, emptyTask); // the journal is authoritative
}

function printStatus(s: TaskState): void {
  out(`${s.id}  ${s.title}\n  project: ${s.projectId}\n  mode: ${s.mode}${s.modeReason ? `  (${s.modeReason})` : ""}`);
  const q = s.questions.filter((x) => x.answer === undefined);
  if (q.length) out(`  questions:\n${q.map((x) => `    ${x.id}: ${x.text}${x.whyNeeded ? `\n      why: ${x.whyNeeded}` : ""}`).join("\n")}`);
  if ((s.requirements ?? []).length) out(`  requirements:\n${(s.requirements ?? []).map((r) => `    ${r.id} (${r.source}${r.inheritedFrom ? ` from ${r.inheritedFrom.taskId} ${r.inheritedFrom.ref}` : ""}) ${r.text.slice(0, 160)}`).join("\n")}`);
  if (s.facts) out(`  repository facts: ${s.facts.factCount} at baseline ${s.facts.identity.slice(0, 12)} (${s.facts.metrics.durationMs} ms)`);
  if (s.plan) {
    const p = s.plan;
    out(`  plan v${p.version} [${p.status}]: ${p.approach}\n${p.steps.map((x, i) => `    ${i + 1}. ${x}`).join("\n")}\n  criteria:\n${p.criteria.map((c) => `    ${c.id} r${c.revision ?? 1} [${c.evidenceType}${c.regression ? ", regression" : ""}] covers ${(c.requirementIds ?? []).join(", ") || "-"}: ${c.text}`).join("\n")}\n  touchSet: ${p.touchSet.join(", ")}\n  memory cited: ${p.memoryCited.join(", ") || "none"}`);
    if ((p.criteriaChanges ?? []).some((c) => c.change !== "unchanged")) out(`  criteria changes vs approved: ${(p.criteriaChanges ?? []).filter((c) => c.change !== "unchanged").map((c) => `${c.id} ${c.change}${c.toRevision ? ` → r${c.toRevision}` : ""}`).join(", ")}`);
    if ((p.proposedChanges ?? []).length) out(`  affected paths:\n${(p.proposedChanges ?? []).map((c) => `    ${c.action.padEnd(6)} ${c.path}  (${c.reason})`).join("\n")}`);
    if ((p.configReferences ?? []).length) out(`  configuration:\n${(p.configReferences ?? []).map((c) => `    ${c.status.padEnd(8)} ${c.file}: ${c.key}${c.valueSource ? ` (value from ${c.valueSource.kind}${c.valueSource.ref ? ` ${c.valueSource.ref}` : ""})` : ""}`).join("\n")}`);
    if ((p.assumptions ?? []).length) out(`  ASSUMPTIONS (you approve these with the plan):\n${(p.assumptions ?? []).map((a) => `    ${a.id}: ${a.text} [basis: ${a.basis}]`).join("\n")}`);
    if ((p.facts ?? []).length) out(`  facts relied on: ${(p.facts ?? []).join(", ")}`);
  }
  const open = (s.findings ?? []).filter((f) => f.status === "open");
  if (open.length) out(`  OPEN BLOCKING FINDINGS:\n${open.map((f) => `    ${f.id}: ${f.text.slice(0, 200)}`).join("\n")}`);
  if (s.pendingApproval) out(`  pending approval: ${s.pendingApproval.kind} ${s.pendingApproval.ref}${s.pendingApproval.detail ? ` (${s.pendingApproval.detail})` : ""}`);
  if (s.mode === "AwaitingApproval" && s.plan?.status === "draft") out(`  decide: agent-v approve ${s.id} --plan ${s.plan.version}   |   agent-v reject ${s.id} "<reason>" --plan ${s.plan.version}`);
  if (s.workers.length) out(`  workers:\n${s.workers.map((w) => `    ${w.role} ${w.engine} ${w.conversationId} [${w.status}]${w.readOnly ? " read-only" : ""}`).join("\n")}`);
  const ds = s.dispatchOrder.slice(-6).map((id) => s.dispatches[id]);
  if (ds.length) out(`  instructions:\n${ds.map((d) => `    ${d.id} ${d.kind}/${d.role} ${d.state}${d.note ? ` — ${d.note}` : ""}`).join("\n")}`);
  const u = s.used;
  out(`  budgets: turns ${u.workerTurns}/${s.budgets.maxWorkerTurns}, corrections ${u.consecutiveCorrections}/${s.budgets.maxConsecutiveCorrections}, reasoner ${u.reasonerCalls}/${s.budgets.maxReasonerCalls}, verifications ${u.verificationRuns}/${s.budgets.maxVerificationRuns}`);
  const v = s.verifications.at(-1);
  if (v) out(`  last verification: ${v.id} ${v.passed ? "PASSED" : "FAILED"} at ${v.stateId.slice(0, 12)}`);
  out(`  recent:\n${s.observations.slice(-6).map((o) => `    #${o.seq} ${o.kind}: ${o.summary.slice(0, 200)}`).join("\n")}`);
}

const HELP = `agent-v — Agent V engine commands (V1)

  Runtime (services, setup, autostart): run 'agent-v help runtime'. Everything below works the same through
  'agent-v <command>' or, from a checkout, 'node src/cli.ts <command>'.

  init                                   create ${"$"}AGENT_V_HOME (default ~/.agent-v; legacy SUPERVISOR_HOME is honoured) + config
  doctor                                 prerequisites, Agent Server reachability, sandbox self-test
  config agent-server <url> <keyFile>    point at a running Agent Server
  project add <path> --kind fixture|personal [--id ID] [--org ORG] --verify "<cmd>" [--reports DIR]
                     [--egress HOST]... [--forbid GLOB]... [--test-glob GLOB] [--maven-tail]
  project list
  org add <id> <remotePattern>...       explicit org scope mapping (D7)
  task new <project> "<title>" [--description TEXT] [--constraint TEXT]...
  task list
  run <task> [--max N]                   drive the task until it needs you
  status <task> | report <task>
  answer <task> <questionId> "<text>" [--remember case|default|rule] [--applies-when TEXT]
  approve <task> --plan N | reject <task> "<reason>" --plan N [--remember case|default|rule] [--applies-when TEXT]
                                         (N = the plan version you reviewed in \`status\`; a newer plan is never approved)
  patch <task>                           the delivery artifact (patch + manifest) to inspect before accepting
  accept <task> --artifact <sha> [--acknowledge-sensitive]   deliver the exact artifact into your checkout (working tree only)
  changes <task> "<text>" [--requirements]   every change request becomes a requirement (Rn) the plan must cover with criteria
  finding <task> <BF-n> --dismiss "<reason>"  close a blocking review finding by your decision (never automatic)
  metrics <task>                               discovery, context size, investigator use, gate rejections, evidence reuse
  ledger [--project ID]                        read-only results across all tasks: outcomes, interventions, calls, findings, provenance
  classify propose <task> <kind> <ref> <class> --by NAME --reason "<text>" --evidence "<text>"...
                                         an AGENT's proposed classification of an observation (never binding)
  classify confirm <proposalId> [--as <class>] --reason "<text>"
  classify confirm <task> <kind> <ref> <class> --reason "<text>"
                                         YOUR classification (agrees with or overrules a proposal); CLI only
  classify list [<task>]                 kinds: change-request|finding|verification|observation;
                                         classes: confirmed-defect|potential-defect|changed-requirement|changed-preference|inconclusive
  workspace remove <task>                remove a finished/cancelled task's isolated workspace (never your checkout)
  budget <task> <field> <value> "<reason>"   raise one budget of one task (engineer decision; never lowers)
  cancel|resume|release <task>
  handover <task>                        give the worker conversation to yourself (FINAL: Agent V never acts on the task again)
  task retry <task>                      new task with provenance for finished/cancelled work (the original is never revived)
  task migrate <task>                    explicitly migrate a task created before Phase 3 (records R1; legacy evidence is not reused)
  resolve <task> <instructionId> --rerun|--abandon
  remember <task> "<text>" --generality case|default|rule [--applies-when TEXT] [--kind KIND] [--supersedes ID] [--scope personal|profession:ID|org:ID]  (default: the task's project)
  memory list [--project ID] [--all] | memory show <id>
  memory add --scope user|project:ID|org:ID --title T --statement S --generality G [--kind K] [--rationale R]
             [--applies-when A] [--not-when N] [--supersedes ID]
  experiment session|prescribed|judge|bundles   X0 self-organised experimental learning (live commands use quota;
                                         never in the default home; see docs/LEARNING.md)
  orchestrate init --spec F --greenfield DIR   a NEW disposable repository whose only branch is the integration branch (no main)
  orchestrate create --spec F | status <id> | step <id> | retry <id> <node> "<reason>"
                                         whole-project orchestration: nodes run as ordinary tasks, sequentially; you approve
                                         each plan and accept each artifact; accepted artifacts are integrated into the
                                         dedicated branch of the disposable repository after project acceptance passes
  learn status|sweep|extract <task>       learning v1 (candidates only; only in an opted-in disposable evaluation home)
  learn queue | learn show <id>          pending candidates; usage (associations, not attribution) and evidence
  learn accept <id> --reason R [--generality G] [--supersedes ID] [--statement S] [--applies-when A] [--scope S]
  learn reject <id> "<reason>" | learn revise <id> --reason R [--statement S]   your decisions on learned knowledge
  learn reconsider --project ID          records that checkable evidence says to reconsider (never expiry by age)
  memory confirm <id> [--generality G]   promote a candidate to user-confirmed
  memory invalidate <id> "<reason>"
  selftest                               deterministic sandbox boundary test (no LLM)
  serve [--port N] [--key-file PATH]     read-only dashboard API on 127.0.0.1 (key from OH_SUPERVISOR_API_KEY or --key-file)
  mcp                                    MCP server (stdio) for an interactive Claude Code session: submit and follow tasks,
                                         read project memory; no protected decision (see integrations/claude-code)
  acp [--control-dir DIR] [--dashboard-url URL] [--decision-forms]
                                         Agent V as an ACP agent on stdio (for T3 Code and other ACP clients);
                                         acts only in conversations opened in DIR (default $AGENT_V_HOME/control).
                                         Decisions stay in the CLI unless --decision-forms (ONLY in a dedicated client
                                         environment where this is the only agent; see the operating guide)
  adapter install|verify                 provision the pinned Claude ACP adapter once (lockfile, integrity,
                                         7-day release age; sealed read-only) / verify it`;

/**
 * `--plan N` for approve/reject (shared command layer): the version the engineer reviewed. A newer plan can never
 * be approved or rejected by a decision about an older one. Without it the command shows the exact form to use.
 */
function planVersionFlag(flags: Flags, taskId: string, cmd: "approve" | "reject"): number {
  const v = one(flags, "plan");
  if (v === undefined || v === "true") {
    let cur = "";
    try { const s = taskState(taskId); if (s.plan) cur = ` The current plan is v${s.plan.version}: review it (\`agent-v status ${taskId}\`), then \`agent-v ${cmd} ${taskId}${cmd === "reject" ? ' "<reason>"' : ""} --plan ${s.plan.version}\`.`; } catch { /* unknown task: reported by the command */ }
    throw new Error(`${cmd} needs --plan <version>: the plan version you reviewed.${cur}`);
  }
  const n = Number(v.replace(/^v/i, ""));
  if (!Number.isInteger(n) || n < 1) throw new Error(`--plan must be a plan version number (got ${v})`);
  return n;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parse(rest);
  const cfg = loadConfig();
  const mem = () => new MemoryStore(paths.memory());
  switch (cmd) {
    case undefined: case "help": case "--help": out(HELP); return;
    case "acp": {
      // stdout carries the protocol only; nothing else may be printed here.
      const controlDir = one(flags, "control-dir") ?? join(supervisorHome(), "control");
      ensureDir(controlDir);
      const sv = supervisor(cfg);
      await serveAcpStdio({
        commands: new SupervisorCommands(sv, cfg, detachedRunDriver(new URL(import.meta.url).pathname)),
        controlDir,
        dashboardUrl: one(flags, "dashboard-url") ?? process.env.SUPERVISOR_DASHBOARD_URL ?? "http://127.0.0.1:8000/supervisor",
        // Opt-in only: safe solely in a dedicated client environment where this is the only agent.
        decisionForms: one(flags, "decision-forms") === "true",
      });
      return;
    }
    case "mcp": {
      // stdout carries the MCP protocol only. The boundary for an interactive Claude Code session (src/mcp/server.ts):
      // submit and follow work, read memory; never a protected decision. Refused inside Agent V's own processes.
      if (process.env.AGENT_V_INTERNAL === "1") throw new Error("agent-v mcp refuses to run inside Agent V's own processes (recursion guard)");
      await serveMcpStdio({ cfg, commands: new SupervisorCommands(supervisor(cfg), cfg, detachedRunDriver(new URL(import.meta.url).pathname)), cwd: process.cwd() });
      return;
    }
    case "serve": {
      // Read-only dashboard API (Slice 1). It never changes Supervisor state; the CLI stays fully independent of it.
      const keyFile = one(flags, "key-file");
      const readKey = (): string | undefined => {
        if (process.env.OH_SUPERVISOR_API_KEY) return process.env.OH_SUPERVISOR_API_KEY.trim() || undefined;
        if (!keyFile) return undefined;
        try { return readFileSync(keyFile, "utf8").trim() || undefined; } catch { return undefined; }
      };
      if (!readKey()) { process.stderr.write("serve needs the dashboard session key: set OH_SUPERVISOR_API_KEY or pass --key-file <path to the Canvas session key file>\n"); process.exitCode = 2; return; }
      const port = Number(one(flags, "port") ?? "18002");
      const server = createSupervisorApi({ key: readKey });
      const bound = await listenLoopback(server, port);
      out(`Agent V dashboard API (read-only) listening on http://127.0.0.1:${bound}${API_PREFIX} for ${supervisorHome()}`);
      const stop = () => server.close(() => process.exit(0));
      process.on("SIGTERM", stop); process.on("SIGINT", stop); process.on("SIGHUP", stop);
      await new Promise(() => undefined);
      return;
    }
    case "init": {
      ensureDir(supervisorHome());
      for (const d of [paths.tasks(), paths.memory(), paths.workers(), paths.run(), paths.secrets(), paths.locks()]) ensureDir(d);
      if (!existsSync(paths.config())) saveConfig(defaultConfig());
      out(`initialized ${supervisorHome()}`);
      for (const p of checkPrerequisites(loadConfig())) out(`  ${p.ok ? "ok  " : "MISSING"} ${p.id}: ${p.detail}`);
      return;
    }
    case "doctor": {
      for (const p of checkPrerequisites(cfg)) out(`${p.ok ? "ok     " : "MISSING"} ${p.id}: ${p.detail}`);
      const alive = await fetch(`${cfg.agentServer.url}/alive`).then((r) => r.ok).catch(() => false);
      out(`${alive ? "ok     " : "MISSING"} agent-server ${cfg.agentServer.url}`);
      const av = verifyAdapter(adapterDir(supervisorHome(), CLAUDE_ADAPTER), CLAUDE_ADAPTER);
      out(av.ok ? `ok      claude adapter ${CLAUDE_ADAPTER.name}@${CLAUDE_ADAPTER.version} (${av.files} files sealed)` : `FAILED  claude adapter: ${av.code}: ${av.detail}`);
      const st = await sandboxSelfTest(new SeatbeltSandbox(), { agentServerPort: Number(new URL(cfg.agentServer.url).port) });
      out(`${st.ok ? "ok     " : "FAILED "} sandbox self-test (${st.checks.filter((c) => c.pass).length}/${st.checks.length} probes)${st.error ? `: ${st.error}` : ""}`);
      for (const c of st.checks.filter((x) => !x.pass)) out(`   FAIL ${c.probe}: expected ${c.expected}, got ${c.outcome} (${c.detail})`);
      return;
    }
    case "adapter": {
      const dir = adapterDir(supervisorHome(), CLAUDE_ADAPTER);
      if (pos[0] === "install") {
        const r = await installAdapter(supervisorHome(), CLAUDE_ADAPTER, { log: (m) => process.stderr.write(`${m}\n`) });
        const oldest = r.age.checked.reduce((m, c) => Math.min(m, c.ageDays ?? Infinity), Infinity);
        out(`installed ${CLAUDE_ADAPTER.name}@${CLAUDE_ADAPTER.version}: ${r.packages} locked packages (youngest ${oldest} days old), ${r.files} files sealed read-only at ${r.dir}`);
        return;
      }
      if (pos[0] === "verify") {
        const v = verifyAdapter(dir, CLAUDE_ADAPTER);
        out(v.ok ? `ok: ${v.files} files match the sealed manifest (${v.treeDigest.slice(0, 16)}) at ${v.dir}` : `FAILED ${v.code}: ${v.detail}`);
        process.exitCode = v.ok ? 0 : 1;
        return;
      }
      throw new Error("usage: adapter install|verify");
    }
    case "selftest": {
      const st = await sandboxSelfTest(new SeatbeltSandbox(), { agentServerPort: Number(new URL(cfg.agentServer.url).port) });
      for (const c of st.checks) out(`${c.pass ? "PASS" : "FAIL"} expected=${c.expected} outcome=${c.outcome} ${c.probe} (${c.detail})`);
      out(st.ok ? "self-test PASSED" : `self-test FAILED${st.error ? `: ${st.error}` : ""}`);
      process.exitCode = st.ok ? 0 : 1;
      return;
    }
    case "config":
      if (pos[0] === "agent-server" && pos[1] && pos[2]) { saveConfig({ ...cfg, agentServer: { url: pos[1], apiKeyFile: pos[2] } }); out("saved"); return; }
      throw new Error("usage: config agent-server <url> <keyFile>");
    case "org":
      if (pos[0] === "add" && pos[1] && pos.length > 2) { saveConfig({ ...cfg, orgs: [...cfg.orgs.filter((o) => o.id !== pos[1]), { id: pos[1], remotePatterns: pos.slice(2) }] }); out(`org ${pos[1]} saved`); return; }
      throw new Error("usage: org add <id> <remotePattern>...");
    case "project": {
      if (pos[0] === "list") { for (const p of cfg.projects) out(`${p.id}  ${p.kind}  ${p.path}  org=${p.orgId ?? "-"}  verify=${p.verify.map((v) => v.argv.join(" ")).join(" && ")}`); return; }
      if (pos[0] !== "add" || !pos[1]) throw new Error("usage: project add <path> --kind fixture|personal --verify <cmd>");
      const kind = one(flags, "kind");
      if (kind !== "fixture" && kind !== "personal") throw new Error("--kind must be fixture or personal (company repositories are not allowed yet, D2)");
      const path = realpathSync(pos[1]);
      // A task starts from a clean baseline commit, so a repository needs at least one commit to be registered.
      if ((await exec(["git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: path })).code !== 0) {
        throw new Error(`${path} is not a git repository with at least one commit: tasks start from a baseline commit. Run \`git init\` and make an initial commit (e.g. \`git commit --allow-empty -m "initial commit"\`), then register it again`);
      }
      const remote = (await exec(["git", "remote", "get-url", "origin"], { cwd: path })).stdout.trim() || undefined;
      const id = one(flags, "id") ?? projectIdFor(path, normalizeRemote(remote));
      const verifyEnv = Object.fromEntries((flags["verify-env"] ?? []).map((kv) => [kv.split("=")[0], kv.split("=").slice(1).join("=")]));
      const verify = (flags.verify ?? []).map((v, i) => ({ id: `verify${i + 1}`, argv: v.split(" ").filter(Boolean), timeoutMs: 30 * 60_000, reportsDir: one(flags, "reports"), env: verifyEnv }));
      if (!verify.length) throw new Error("--verify is required: Agent V never trusts worker claims");
      const p: ProjectConfig = { id, path, kind, orgId: one(flags, "org"), verify, egress: flags.egress ?? [], forbiddenPaths: flags.forbid ?? [], testGlobs: flags["test-glob"] ?? ["src/test/**/*.java"], mavenReadOnlyTail: one(flags, "maven-tail") === "true", jvmAttach: one(flags, "jvm-attach") === "true" };
      saveConfig({ ...cfg, projects: [...cfg.projects.filter((x) => x.id !== id && x.path !== path), p] });
      out(`registered ${id} (${kind}) → ${path}`);
      return;
    }
    case "task": {
      if (pos[0] === "list") {
        if (!existsSync(paths.tasks())) return;
        for (const id of readdirSync(paths.tasks())) { try { const s = taskState(id); out(`${s.id}  ${s.mode.padEnd(16)} ${s.title}`); } catch { /* skip */ } }
        return;
      }
      if (pos[0] === "retry" && pos[1]) { out(await supervisor(cfg).retryTask(pos[1])); return; }
      if (pos[0] === "migrate" && pos[1]) { for (const c of await supervisor(cfg).migrate(pos[1])) out(`- ${c}`); return; }
      if (pos[0] !== "new" || !pos[1] || !pos[2]) throw new Error('usage: task new <project> "<title>" [--description TEXT] | task retry <finished task>');
      const project = findProject(cfg, pos[1]);
      if (!project) throw new Error(`project ${pos[1]} is not registered`);
      const id = await supervisor(cfg).createTask({ projectId: project.id, title: pos[2], description: one(flags, "description") ?? pos[2], constraints: flags.constraint ?? [] });
      out(id);
      return;
    }
    case "run": {
      // Everything this engine starts (the Reasoner and its environment) is Agent V itself: never an outer session.
      process.env.AGENT_V_INTERNAL = "1";
      const sv = supervisor(cfg);
      if (!Object.keys(engines(cfg)).length) out("note: no worker engine is enabled (prerequisite P1: Claude token file). Planning can proceed; delegation will be refused.");
      const s = await sv.run(pos[0], { maxIterations: Number(one(flags, "max") ?? 60) });
      printStatus(s);
      if (s.report && ["Waiting", "ReadyForReview", "Suspended"].includes(s.mode)) out(`\n${s.report}`);
      return;
    }
    case "status": printStatus(taskState(pos[0])); return;
    case "report": out(taskState(pos[0]).report ?? "(no report yet)"); return;
    case "approve": {
      const r = await new SupervisorCommands(supervisor(cfg), cfg).approvePlan({ taskId: pos[0], planVersion: planVersionFlag(flags, pos[0], "approve") });
      out(r === "applied" ? "approved" : "already approved");
      return;
    }
    case "accept": await supervisor(cfg).accept(pos[0], { artifact: one(flags, "artifact"), acknowledgeSensitive: one(flags, "acknowledge-sensitive") === "true" }); out("delivered (inspected) and accepted"); return;
    case "patch": {
      const v = taskState(pos[0]).verifications.at(-1);
      if (!v?.candidate) throw new Error("no delivery artifact yet");
      out(`artifact ${v.candidate.artifactSha}\npatch    ${v.candidate.patchFile}\nmanifest ${v.candidate.manifestFile}\nverified ${v.id} (${v.passed ? "passed" : "FAILED"})`);
      return;
    }
    case "workspace": {
      if (pos[0] !== "remove" || !pos[1]) throw new Error("usage: workspace remove <task>");
      out((await supervisor(cfg).removeWorkspace(pos[1])) ? "removed" : "nothing to remove (already removed)");
      return;
    }
    case "cancel": out((await supervisor(cfg).cancel(pos[0])) === "cancelled" ? "cancelled" : "cancel requested: the process driving the task stops at its next bounded wait"); return;
    case "resume": await supervisor(cfg).resume(pos[0]); out("resumed"); return;
    case "release": await supervisor(cfg).release(pos[0]); out("released"); return;
    case "handover": await supervisor(cfg).handover(pos[0]); out("handed over"); return;
    case "budget": await supervisor(cfg).raiseBudget(pos[0], pos[1] as keyof Budgets, Number(pos[2]), pos[3] ?? "engineer-authorized"); out("raised"); return;
    case "changes": await supervisor(cfg).requestChanges(pos[0], pos[1], one(flags, "requirements") === "true"); out("recorded"); return;
    case "finding": {
      const reason = one(flags, "dismiss");
      if (!reason || reason === "true") throw new Error('usage: agent-v finding <task> <BF-n> --dismiss "<reason>" [--as false-positive|changed-requirement|preference|accepted-trade-off|risk-accepted]');
      await supervisor(cfg).dismissFinding(pos[0], pos[1], reason, one(flags, "as") as DismissalDisposition | undefined); out(`finding ${pos[1]} dismissed (your decision is recorded)`); return;
    }
    case "metrics": out(JSON.stringify(taskMetrics(pos[0]), null, 2)); return;
    case "ledger": out(JSON.stringify(resultsLedger({ projectId: one(flags, "project") }), null, 2)); return;
    case "classify": {
      // Stage 2b: classifications are journaled separately from the task journal, which is never modified.
      const [sub, ...rest] = pos;
      const reason = one(flags, "reason");
      if (sub === "list") {
        const recs = readClassifications().filter((r) => !rest[0] || r.subject.taskId === rest[0]);
        out(JSON.stringify({ records: recs, subjects: [...statusBySubject(recs).values()].map((s) => ({ subject: s.subject, proposed: s.proposals.at(-1)?.class, confirmed: s.current?.class, binding: s.binding })) }, null, 2));
        return;
      }
      if (!reason || reason === "true") throw new Error('classify needs --reason "<text>"');
      if (sub === "propose") {
        const [taskId, kind, ref, cls] = rest;
        const by = one(flags, "by");
        if (!taskId || !kind || !ref || !cls || !by || by === "true") throw new Error('usage: agent-v classify propose <task> <kind> <ref> <class> --by NAME --reason "<text>" --evidence "<text>"...');
        const r = propose({ subject: { taskId, kind: kind as SubjectKind, ref }, class: cls, rationale: reason, evidence: flags.evidence ?? [], by });
        out(`proposed ${r.id}: ${r.subject.taskId} ${r.subject.kind} ${r.subject.ref} → ${r.class} (by ${r.by.name}; not binding until you confirm it)`);
        return;
      }
      if (sub === "confirm") {
        const as = one(flags, "as");
        const r = rest[0]?.startsWith("cls-")
          ? confirm({ proposalId: rest[0], class: as, rationale: reason })
          : confirm({ subject: { taskId: rest[0], kind: rest[1] as SubjectKind, ref: rest[2] }, class: rest[3], rationale: reason });
        out(`recorded your classification ${r.id}: ${r.subject.taskId} ${r.subject.kind} ${r.subject.ref} → ${r.class}${r.proposalId ? (r.agreesWithProposal ? " (agrees with the proposal)" : " (overrules the proposal)") : ""}${isBinding(r) ? "" : " — open: this class is never binding"}`);
        return;
      }
      throw new Error("usage: agent-v classify propose|confirm|list (see help)");
    }
    case "resolve": await supervisor(cfg).resolve(pos[0], pos[1], one(flags, "rerun") ? "rerun" : one(flags, "abandon") ? "abandon" : (() => { throw new Error("--rerun or --abandon"); })()); out("resolved"); return;
    case "reject":
    case "answer": {
      const rememberG = one(flags, "remember") as Generality | undefined;
      const remember = rememberG ? { generality: rememberG, appliesWhen: one(flags, "applies-when"), title: one(flags, "title") } : undefined;
      const commands = new SupervisorCommands(supervisor(cfg), cfg);
      const r = cmd === "reject"
        ? await commands.rejectPlan({ taskId: pos[0], planVersion: planVersionFlag(flags, pos[0], "reject"), reason: pos[1] ?? "", remember })
        : await commands.answerQuestion({ taskId: pos[0], questionId: pos[1], text: pos[2] ?? "", remember });
      out(r.status === "already-applied" ? "already recorded" : `recorded${r.memoryId ? `; memory ${r.memoryId}` : ""}`);
      return;
    }
    case "remember": {
      const g = one(flags, "generality") as Generality | undefined;
      if (!g) throw new Error("--generality case|default|rule is required (decide how general this is)");
      const id = await supervisor(cfg).remember(pos[0], pos[1], { generality: g, appliesWhen: one(flags, "applies-when"), kind: one(flags, "kind") as MemoryKind | undefined, supersedes: flags.supersedes, scope: one(flags, "scope") });
      out(`memory ${id}`);
      return;
    }
    case "experiment": {
      // X0: self-organised experimental learning (src/experiment/). Live commands use model quota: run them only with
      // an approved budget. Never in the default professional home (use a dedicated home with its own adapter install).
      if (isDefaultHome(supervisorHome())) throw new Error("experiments never run in the default professional home: set SUPERVISOR_HOME to a dedicated experiment-operator home");
      const num = (k: string, d: number) => { const v = one(flags, k); return v && v !== "true" ? Number(v) : d; };
      const req = (k: string) => { const v = one(flags, k); if (!v || v === "true") throw new Error(`--${k} is required`); return v; };
      const verify = { id: "mvn-test", argv: [process.env.SUPERVISOR_MVN ?? "mvn", "-q", "-B", "-o", "test"], timeoutMs: 5 * 60_000, reportsDir: "target/surefire-reports", env: { JAVA_HOME: one(flags, "java-home") ?? process.env.JAVA_HOME ?? "" } };
      const driver = new URL("./experiment/live-driver.ts", import.meta.url).pathname;
      const driverOptions = { adapterHome: supervisorHome(), tokenFile: cfg.claude.oauthTokenFile, reasonerModel: cfg.claude.reasonerModel, reasonerEffort: cfg.claude.reasonerEffort };
      // --config F: the frozen comparator (experiment/comparator.ts) supplies every budget and pin; flags cannot override it.
      const fc = one(flags, "config") ? loadComparator(one(flags, "config")!) : undefined;
      const taskBudgets = fc?.common.taskBudgets ?? { maxReasonerCalls: num("reasoner-calls", 40), maxWorkerTurns: num("worker-turns", 10) };
      const minutes = fc?.common.experimentMinutes ?? num("experiment-minutes", 45);
      const maxSteps = fc?.common.maxSteps ?? 6;
      if (pos[0] === "sweep") { out(JSON.stringify(await sweepExperiment(req("root"), req("experiment"), cfg.agentServer) ?? { quiescent: false, error: "the sweep itself failed" }, null, 2)); return; }
      if (pos[0] === "clear") { const b = new ExperimentBroker({ root: req("root"), workspace: req("workspace"), budgets: { experiments: 0, validations: 0, revisions: 0, wallClockMs: 0, perExperimentMs: 0 }, verify, agentServer: cfg.agentServer, driver, taskBudgets, maxSteps: 0 }); b.clear(req("reason")); out("cleared"); return; }
      if (pos[0] === "bundles") {
        const root = req("root");
        const dir = join(root, "bundles");
        for (const sha of existsSync(dir) ? readdirSync(dir) : []) { const b = JSON.parse(readFileSync(join(dir, sha, "bundle.json"), "utf8")); out(`${sha.slice(0, 16)}  ${b.status}${b.untested ? " (untested)" : ""}${b.arm ? ` arm=${b.arm}` : ""}  ${b.files.join(", ")}`); }
        return;
      }
      if (pos[0] === "session") {
        const eng = engines(cfg).claude;
        if (!eng) throw new Error("the learner needs the Claude worker engine (token file and provisioned adapter in this home)");
        const a2 = fc?.a2 ?? { turns: num("turns", 12), experiments: num("experiments", 16), validations: num("validations", 16), revisions: num("revisions", 8), hours: num("hours", 8), turnMinutes: num("turn-minutes", 120) };
        const broker = new ExperimentBroker({ root: req("root"), workspace: req("workspace"), budgets: { experiments: a2.experiments, validations: a2.validations, revisions: a2.revisions, wallClockMs: a2.hours * 3_600_000, perExperimentMs: minutes * 60_000 }, verify, agentServer: cfg.agentServer, driver, driverOptions, taskBudgets, maxSteps });
        const r = await runLearnerSession({ broker, adapter: new AgentServerWorker(cfg.agentServer.url, cfg.agentServer.apiKeyFile), sandbox: new SeatbeltSandbox(), engine: eng, turns: a2.turns, pollMs: 2000, turnTimeoutMs: a2.turnMinutes * 60_000, log: (m) => process.stderr.write(m + "\n") });
        out(JSON.stringify(r, null, 2)); return;
      }
      if (pos[0] === "prescribed") {
        const root = req("root");
        const r = await runPrescribed({ root, practice: fc?.a1.practice ?? req("practice").split(","), rounds: fc?.a1.rounds ?? num("rounds", 4), experiments: fc?.a1.experiments ?? num("experiments", 16), reflector: cliReflector({ model: cfg.claude.reasonerModel, cwd: join(paths.run(), "reasoner-cwd") }), job: { verify, budgets: taskBudgets, agentServer: cfg.agentServer, maxSteps, driver, driverOptions }, perExperimentMs: minutes * 60_000 });
        out(JSON.stringify({ sha: r.sha, experiments: r.experiments, revisions: r.revisions }, null, 2)); return;
      }
      if (pos[0] === "judge") {
        // --arm NAME=none | NAME=<broker-or-prescribed root>:<bundle sha>
        const arms = (flags.arm ?? []).map((a) => { const [name, src] = a.split("="); if (!src || src === "none") return { name }; const i = src.lastIndexOf(":"); return { name, bundle: loadBundle(src.slice(0, i), src.slice(i + 1)) }; });
        const r = await runJudge({ manifestPath: fc?.judge.manifest ?? req("manifest"), expectedDigest: fc?.judge.digest ?? req("digest"), root: req("root"), arms, driver, driverOptions, agentServer: cfg.agentServer });
        out(JSON.stringify(r, null, 2)); return;
      }
      throw new Error("usage: experiment session --root R --workspace W [--turns N --experiments N --revisions N --hours H] | prescribed --root R --practice D1,D2 [--rounds N --experiments N] | judge --manifest M --digest D --root R --arm A0=none --arm A1=<root>:<sha> --arm A2=<root>:<sha> | bundles --root R");
    }
    case "orchestrate": {
      // Stage 4a: whole-project orchestration over ordinary tasks (see src/project/). The engineer still approves every
      // node's plan and accepts every node's exact artifact; integration only ever targets a disposable repository.
      const o = new ProjectOrchestrator({ engine: supervisorEngine(supervisor(cfg)), acceptance: jailedAcceptanceRunner(new SeatbeltSandbox(), pos[1] ?? ""), memory: mem() });
      const readSpec = () => { const f = one(flags, "spec"); if (!f || f === "true") throw new Error("--spec FILE is required"); const sp = JSON.parse(readFileSync(f, "utf8")) as ProjectSpec; validateSpec(sp); return sp; };
      if (pos[0] === "init") {
        const sp = readSpec();
        const dir = one(flags, "greenfield");
        if (!dir || dir === "true") throw new Error("usage: orchestrate init --spec FILE --greenfield NEW_DIR");
        const { head } = await initGreenfield(dir, { projectId: sp.id, branch: sp.repository.integrationBranch, skeleton: sp.skeleton ?? {} });
        out(`created disposable repository ${realpathSync(dir)}: its only branch is ${sp.repository.integrationBranch} (skeleton ${head.slice(0, 12)}); there is no main.\nRegister it yourself, then bind the spec:\n  agent-v project add ${realpathSync(dir)} --kind fixture --id ${sp.repository.projectId} --verify "<command>" [--reports DIR] [--maven-tail true]\n  agent-v orchestrate create --spec <file>`);
        return;
      }
      if (pos[0] === "create") {
        const sp = readSpec();
        const p = cfg.projects.find((x) => x.id === sp.repository.projectId);
        if (!p) throw new Error(`project ${sp.repository.projectId} is not registered; run \`agent-v project add\` first`);
        const st = await o.create(sp, p.path);
        out(`project ${st.id} bound to ${p.path} (spec ${st.specDigest?.slice(0, 12)}, head ${st.head?.slice(0, 12)})`);
        return;
      }
      if (pos[0] === "status") { out(JSON.stringify(o.status(pos[1]), null, 2)); return; }
      if (pos[0] === "step") { out(JSON.stringify(await o.step(pos[1]), null, 2)); return; }
      if (pos[0] === "retry") { out(`node ${pos[2]} attempt ${o.retry(pos[1], pos[2], pos[3] ?? "")} will start on the next step`); return; }
      throw new Error('usage: orchestrate init --spec F --greenfield DIR | create --spec F | status <id> | step <id> | retry <id> <node> "<reason>"');
    }
    case "learn": {
      // Stage 3a: experiential learning v1. Extraction writes CANDIDATES only, and only in an opted-in disposable
      // evaluation home; accept/reject/revise are the engineer's decisions (never automatic).
      const m = mem();
      m.recover();
      const sub = pos[0];
      if (sub === "status" || sub === undefined) { out(JSON.stringify(learningEnvironment(cfg), null, 2)); return; }
      if (sub === "extract") { out(JSON.stringify(learnFromTask(m, cfg, pos[1]), null, 2)); return; }
      if (sub === "sweep") { out(JSON.stringify(sweep(m, cfg), null, 2)); return; }
      if (sub === "queue") {
        const rejected = rejectedAtIntegration(m);
        for (const r of pendingCandidates(m)) {
          const flag = (r.learning?.evidence ?? []).some((e) => rejected.has(e.taskId)) ? "; source task's artifact was REFUSED at project integration" : "";
          out(`${r.id}  ${r.kind.padEnd(10)} ${r.scope}  [${r.learning?.signal ?? r.authority}; uncertainty ${r.learning?.uncertainty ?? "unknown"}${r.learning?.contradicts?.length ? `; contradicts ${r.learning.contradicts.join(", ")}` : ""}${flag}]  ${r.title}`);
        }
        return;
      }
      if (sub === "show") { const r = m.get(pos[1]); out(r ? JSON.stringify({ record: r, usage: usageSummary(m, r.id), observations: m.observations(r.id) }, null, 2) : "not found"); return; }
      if (sub === "accept") {
        const reason = one(flags, "reason");
        if (!reason || reason === "true") throw new Error('usage: learn accept <id> --reason "<why>" [--generality case|default|rule] [--supersedes ID]... [--statement S] [--applies-when A] [--scope profession:ID|user]');
        const r = acceptCandidate(m, pos[1], { reason, generality: one(flags, "generality") as Generality | undefined, supersedes: flags.supersedes, statement: one(flags, "statement"), appliesWhen: one(flags, "applies-when"), scope: one(flags, "scope"), confidentialTerms: cfg.learning?.confidentialTerms, orgOf: (p) => cfg.projects.find((x) => x.id === p)?.orgId, shareableProjects: cfg.learning?.shareableProjects, shareableOrgs: cfg.learning?.shareableOrgs });
        out(`accepted as ${r.id} (${r.status}, ${r.authority}, ${r.generality})`); return;
      }
      if (sub === "reject") { rejectCandidate(m, pos[1], pos[2] ?? ""); out("rejected (it will not be proposed again)"); return; }
      if (sub === "revise") {
        const reason = one(flags, "reason");
        if (!reason || reason === "true") throw new Error('usage: learn revise <id> --reason "<why>" [--statement S] [--applies-when A] [--not-when N]');
        const r = reviseRecord(m, pos[1], { reason, statement: one(flags, "statement"), appliesWhen: one(flags, "applies-when"), notWhen: one(flags, "not-when") });
        out(`revised: ${r.id} supersedes ${pos[1]}`); return;
      }
      if (sub === "reconsider") {
        const p = cfg.projects.find((x) => x.id === one(flags, "project"));
        if (!p) throw new Error("usage: learn reconsider --project ID");
        out(JSON.stringify(reconsider(m, { projectId: p.id, orgId: p.orgId, repoPath: p.path }), null, 2)); return;
      }
      throw new Error("usage: learn status|extract <task>|sweep|queue|show <id>|accept <id>|reject <id> \"<reason>\"|revise <id>|reconsider --project ID");
    }
    case "memory": {
      const m = mem();
      m.recover();
      if (pos[0] === "list") {
        const project = one(flags, "project");
        const p = project ? cfg.projects.find((x) => x.id === project) : undefined;
        const recs = m.list(one(flags, "all") ? {} : p ? { scopes: scopesFor({ projectId: p.id, orgId: p.orgId }) } : {});
        for (const r of recs) out(`${r.id}  ${r.status.padEnd(10)} ${r.generality.padEnd(7)} ${r.authority.padEnd(14)} ${r.scope}  ${r.title}`);
        return;
      }
      if (pos[0] === "show") { const r = m.get(pos[1]); out(r ? JSON.stringify(r, null, 2) : "not found"); return; }
      if (pos[0] === "add") {
        const rec: NewRecord = {
          scope: one(flags, "scope") ?? "user", kind: (one(flags, "kind") ?? "preference") as MemoryKind, generality: (one(flags, "generality") ?? "default") as Generality,
          title: one(flags, "title") ?? "", statement: one(flags, "statement") ?? "", context: one(flags, "context") ?? "added via CLI", rationale: one(flags, "rationale") ?? "",
          alternatives: [], appliesWhen: one(flags, "applies-when") ?? "always in this scope", notWhen: one(flags, "not-when") ?? "", authority: "user-stated",
          provenance: [{ kind: "cli", at: new Date().toISOString() }], tags: flags.tag ?? [],
        };
        const r = flags.supersedes ? m.supersede(flags.supersedes, rec) : m.create(rec);
        out(`memory ${r.id} (${r.status})`);
        return;
      }
      if (pos[0] === "confirm" && m.get(pos[1])?.learning) throw new Error(`${pos[1]} is a learned candidate: use \`learn accept\`, which checks contradictions, transfer authorization and applicability`);
      if (pos[0] === "confirm") { m.setStatus(pos[1], "active", "confirmed by the engineer", { authority: "user-confirmed", generality: one(flags, "generality") as Generality | undefined }); out("confirmed"); return; }
      if (pos[0] === "invalidate") { m.setStatus(pos[1], "invalidated", pos[2] ?? "invalidated by the engineer"); out("invalidated"); return; }
      throw new Error("usage: memory list|show|add|confirm|invalidate");
    }
    default:
      throw new Error(`unknown command ${cmd}; see \`help\``);
  }
}

main().catch((e) => {
  process.stderr.write(`error: ${(e as Error).message}\n`);
  process.exitCode = 1;
});
