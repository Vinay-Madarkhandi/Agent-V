// Agent V as an MCP server for the interactive Claude Code CLI (stdio, newline-delimited JSON-RPC 2.0).
//
// The narrow boundary between a conversational Claude Code session and Agent V. Through it the session can:
//   - find the registered project for its working directory and see what Agent V knows that applies to it;
//   - search Agent V's memory (explained retrieval, project-scoped, index first, details on request);
//   - SUBMIT an engineering request (an ordinary Agent V task; idempotent) and let the engine drive it;
//   - follow tasks: status, open questions, the plan, and the exact CLI command for every decision that waits.
// It deliberately offers NO protected operation: approving or rejecting plans, answering questions, accepting
// artifacts, requesting changes, cancelling, dismissing findings, classifying, promoting or writing memory, and
// whole-project orchestration stay in the engineer's terminal (the `agent-v` CLI), bound to exact content.
// It holds no credentials, calls no model, and writes nothing except through the shared command layer.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { sep } from "node:path";
import { createInterface } from "node:readline";
import type { SupervisorCommands } from "../commands/commands.ts";
import { pendingDecisions, type PendingDecision } from "../commands/bindings.ts";
import { paths, type ProjectConfig, type SupervisorConfig } from "../config.ts";
import { MemoryStore, scopesFor, type MemoryRecord } from "../memory.ts";
import { retrieve } from "../memory/retrieval.ts";
import { validateSpec, type ProjectSpec } from "../project/spec.ts";
import { TERMINAL_MODES, type TaskState } from "../state.ts";
import { redact } from "../util/misc.ts";
import { WAIT_GUIDANCE } from "../lifecycle.ts";

export const MCP_SERVER_NAME = "agent-v";
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: Json; run: (args: Json) => Promise<string> | string }

export interface McpDeps {
  cfg: SupervisorConfig;
  commands: SupervisorCommands;
  cwd: string;
  /** Task ids known to the engine (defaults to the tasks directory). */
  listTaskIds?: () => string[];
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

/** The registered project whose repository contains `dir` (the innermost one), if any. */
export function projectForDir(cfg: SupervisorConfig, dir: string): ProjectConfig | undefined {
  const d = real(dir) + sep;
  return cfg.projects
    .filter((p) => d.startsWith(real(p.path) + sep))
    .sort((a, b) => real(b.path).length - real(a.path).length)[0];
}

const DECISION_CLI = (d: PendingDecision, taskId: string): string => {
  if (d.kind === "plan-approval") return `agent-v approve ${taskId} --plan ${d.binding.planVersion}   (or: agent-v reject ${taskId} "<correction>" --plan ${d.binding.planVersion})`;
  if (d.kind === "question") return `agent-v answer ${taskId} ${d.binding.questionId} "<answer>"`;
  return `agent-v patch ${taskId}   then   agent-v accept ${taskId} --artifact ${d.binding.artifactSha}`;
};

export function statusText(s: TaskState): string {
  const lines: string[] = [`Task ${s.id} — ${s.title}`, `project: ${s.projectId} · mode: ${s.mode}${s.wait ? ` (${s.wait})` : ""}`];
  if (s.modeReason && !TERMINAL_MODES.includes(s.mode)) lines.push(`why: ${s.modeReason.slice(0, 500)}`);
  if (s.mode === "Waiting" && s.wait && s.wait !== "questions") lines.push(`next (the engineer, in their terminal): ${WAIT_GUIDANCE[s.wait].replace(/\`agent-v (\w+)\`/, `\`agent-v $1 ${s.id}\``)}`);
  if (s.requirements?.length) lines.push("requirements:", ...s.requirements.map((r) => `  ${r.id}: ${r.text.slice(0, 300)}`));
  if (s.plan) {
    lines.push(`plan v${s.plan.version} (${s.plan.status}): ${String(s.plan.approach ?? "").slice(0, 600)}`);
    for (const c of (s.plan.criteria ?? []).slice(0, 12)) lines.push(`  criterion ${c.id} [${(c.requirementIds ?? []).join(",")}]: ${String(c.text ?? "").slice(0, 200)}`);
  }
  const open = s.questions.filter((q) => q.answer === undefined);
  if (open.length) lines.push("open questions:", ...open.map((q) => `  ${q.id}: ${q.text}${q.whyNeeded ? ` (why: ${q.whyNeeded})` : ""}`));
  const decisions = pendingDecisions(s);
  if (decisions.length) {
    lines.push("WAITING FOR THE ENGINEER — decided only in the engineer's terminal (never by this session):");
    for (const d of decisions) lines.push(`  ${DECISION_CLI(d, s.id)}`);
    lines.push("After deciding, the engineer (or this session, via agent_v_continue) lets the engine continue.");
  } else if (TERMINAL_MODES.includes(s.mode)) lines.push(`This task is ${s.mode} and final; new work needs a new task.`);
  const v = s.verifications.at(-1);
  if (v) lines.push(`last verification: ${v.passed ? "PASSED" : "FAILED"}`);
  lines.push(`full record: agent-v report ${s.id}`);
  return redact(lines.join("\n"));
}

const recordLine = (r: MemoryRecord, why?: string) => `${r.id} · ${r.kind}/${r.generality} · ${r.authority} · ${r.scope} — ${r.title}${why ? ` (${why})` : ""}`;

export function agentVTools(d: McpDeps): Tool[] {
  const store = () => new MemoryStore(paths.memory());
  const projectOf = (args: Json): ProjectConfig => {
    const id = typeof args.project === "string" && args.project ? args.project : undefined;
    const p = id ? d.cfg.projects.find((x) => x.id === id) : projectForDir(d.cfg, d.cwd);
    if (!p) throw new Error(id ? `project ${id} is not registered with Agent V` : `the working directory ${d.cwd} is not inside a project registered with Agent V. The engineer registers it in a terminal: agent-v project add <path> --kind personal --verify "<command>"`);
    return p;
  };
  const taskIds = () => d.listTaskIds?.() ?? (existsSync(paths.tasks()) ? readdirSync(paths.tasks()).filter((x) => x.startsWith("t-")) : []);
  const projectTasks = (projectId: string) => taskIds().map((id) => { try { return d.commands.state(id); } catch { return undefined; } }).filter((s): s is TaskState => !!s && s.projectId === projectId);

  return [
    {
      name: "agent_v_context",
      description: "Agent V context for this working directory: the registered project, its verification commands, the engineer-approved rules and defaults that bind engineering work here (with why they apply), and the project's open Agent V tasks. Call this first in a session about engineering work.",
      inputSchema: { type: "object", properties: { project: { type: "string", description: "Registered project id (default: the project containing the working directory)" } } },
      run: (args) => {
        const p = projectOf(args);
        const r = retrieve(store(), { projectId: p.id, orgId: p.orgId }, "", { repoPath: p.path });
        const open = projectTasks(p.id).filter((s) => !TERMINAL_MODES.includes(s.mode));
        return [
          `Registered project: ${p.id} (${p.kind}) at ${p.path}`,
          `verification: ${p.verify.map((v) => v.argv.join(" ")).join(" && ") || "(none)"}`,
          `binding engineer-approved records (${r.binding.length}) — plans must apply or justify each:`,
          ...(r.binding.length ? r.binding.map((m) => `  ${recordLine(m)}: ${m.statement}`) : ["  (none)"]),
          ...(r.conflicts?.length ? [`conflicts between rules (the engineer resolves): ${r.conflicts.length}`] : []),
          `open Agent V tasks (${open.length}):`, ...open.map((s) => `  ${s.id} · ${s.mode} · ${s.title}`),
          "How work happens: submit a task with agent_v_submit_task; Agent V plans, asks, and executes through jailed workers with verification and independent review. Plan approval, answers to its questions and acceptance of the exact artifact are the engineer's decisions, made in their terminal with the agent-v CLI.",
        ].join("\n");
      },
    },
    {
      name: "agent_v_memory_search",
      description: "Search Agent V's professional and project memory (explained, project-scoped retrieval). Returns an index of matching records with their role (binding / knowledge / precedent), authority and scope; use agent_v_memory_get for full records. Records are never created or changed through this session.",
      inputSchema: { type: "object", properties: { query: { type: "string" }, project: { type: "string" } }, required: ["query"] },
      run: (args) => {
        const p = projectOf(args);
        const r = retrieve(store(), { projectId: p.id, orgId: p.orgId }, String(args.query ?? ""), { repoPath: p.path, budgetChars: 4000 });
        const sec = (name: string, xs: MemoryRecord[]) => [`${name} (${xs.length}):`, ...(xs.length ? xs.map((m) => `  ${recordLine(m)}`) : ["  (none)"])];
        const excluded = r.explanations.filter((e) => !e.included && e.excludedBecause).slice(0, 8).map((e) => `  ${e.id} — ${e.title}: not shown because ${e.excludedBecause}`);
        return [...sec("binding", r.binding), ...sec("knowledge", r.knowledge), ...sec("precedents", r.precedents), ...(r.stale.length ? sec("stale (not binding)", r.stale) : []), ...(excluded.length ? ["excluded:", ...excluded] : [])].join("\n");
      },
    },
    {
      name: "agent_v_memory_get",
      description: "Full Agent V memory records by id (statement, rationale, applicability, authority, provenance), limited to records visible to the current project.",
      inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, maxItems: 10 }, project: { type: "string" } }, required: ["ids"] },
      run: (args) => {
        const p = projectOf(args);
        const visible = new Set(scopesFor({ projectId: p.id, orgId: p.orgId }));
        const s = store();
        return (Array.isArray(args.ids) ? args.ids : []).slice(0, 10).map(String).map((id) => {
          const m = s.get(id);
          // Scope isolation: only records of this project's scopes (personal, profession, its organization, the project).
          if (!m || m.status !== "active" || !visible.has(m.scope)) return `${id}: not visible to project ${p.id}`;
          return [recordLine(m), `statement: ${m.statement}`, m.rationale && `rationale: ${m.rationale}`, m.appliesWhen && `applies when: ${m.appliesWhen}`, m.notWhen && `not when: ${m.notWhen}`, `provenance: ${m.provenance.map((x) => `${x.kind}${x.taskId ? ` ${x.taskId}` : ""} ${x.at}`).join("; ")}`].filter(Boolean).join("\n");
        }).join("\n\n");
      },
    },
    {
      name: "agent_v_submit_task",
      description: "Submit an engineering request to Agent V for the registered project (default: the one containing the working directory). Agent V turns it into a supervised task: it analyses requirements, may ask questions, proposes a plan with acceptance criteria, and — only after the engineer approves the plan in their terminal — executes it through isolated workers with verification and review. Idempotent: submitting the same request again returns the same task. Use one task per coherent change; whole-project specifications are orchestrated by the engineer with the agent-v CLI.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 100 },
          description: { type: "string", description: "The full request: what, why, constraints, acceptance expectations, in the engineer's words" },
          constraints: { type: "array", items: { type: "string" } },
          project: { type: "string" },
        },
        required: ["title", "description"],
      },
      run: async (args) => {
        const p = projectOf(args);
        const title = String(args.title ?? "").trim().slice(0, 100), description = String(args.description ?? "").trim();
        if (!title || !description) throw new Error("title and description are required");
        const constraints = Array.isArray(args.constraints) ? args.constraints.map(String) : [];
        const requestId = `mcp:${createHash("sha256").update(JSON.stringify([p.id, title, description, constraints])).digest("hex").slice(0, 24)}`;
        const r = await d.commands.createTask({ requestId, projectId: p.id, title, description, constraints });
        // A repeated submission reports the existing task; it never starts the engine again (agent_v_continue does).
        if (r.status !== "applied") return `Already submitted: task ${r.taskId} in project ${p.id}.\n${statusText(d.commands.state(r.taskId))}`;
        const driven = await d.commands.drive(r.taskId).catch((e: Error) => `not started: ${e.message}`);
        return [
          `${r.status === "applied" ? "Created" : "Already submitted:"} task ${r.taskId} in project ${p.id}. Engine: ${driven}.`,
          "Agent V now analyses the request and will stop for the engineer: questions, the plan for approval, and later the exact artifact. Check progress with agent_v_task_status.",
        ].join("\n");
      },
    },
    {
      name: "agent_v_task_status",
      description: "Status of an Agent V task: mode, requirements, plan and criteria, open questions, verification, and — when it waits for the engineer — the exact agent-v CLI command for each decision.",
      inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
      run: (args) => statusText(d.commands.state(String(args.task))),
    },
    {
      name: "agent_v_list_tasks",
      description: "Agent V tasks of a registered project (default: the one containing the working directory), newest last, with their mode.",
      inputSchema: { type: "object", properties: { project: { type: "string" }, includeFinished: { type: "boolean" } } },
      run: (args) => {
        const p = projectOf(args);
        const ts = projectTasks(p.id).filter((s) => args.includeFinished === true || !TERMINAL_MODES.includes(s.mode));
        return ts.length ? ts.map((s) => `${s.id} · ${s.mode}${pendingDecisions(s).length ? " · waits for the engineer" : ""} · ${s.title}`).join("\n") : `no ${args.includeFinished ? "" : "open "}Agent V tasks in ${p.id}`;
      },
    },
    {
      name: "agent_v_validate_spec",
      description: "Validate a whole-project specification JSON file (requirements, constraints, nodes with dependencies and boundaries, acceptance suites) against Agent V's rules and return its execution order or the problems. Read-only: drafts live in the engineer's specs folder (AGENT_V_SPECS_DIR); creating and running the project is the engineer's CLI step (agent-v orchestrate init/create/step).",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      run: (args) => {
        const f = String(args.path ?? "");
        let spec: ProjectSpec;
        try { spec = JSON.parse(readFileSync(f, "utf8")) as ProjectSpec; } catch (e) { throw new Error(`cannot read ${f} as JSON: ${(e as Error).message}`); }
        const { order } = validateSpec(spec);
        return [
          `Valid project specification ${spec.id}: ${spec.requirements.length} requirements, ${spec.nodes.length} nodes, execution order ${order.join(" → ")}.`,
          "The engineer runs it in their terminal:",
          `  agent-v orchestrate init --spec ${f} --greenfield <new empty directory>`,
          `  agent-v project add <that directory> --kind personal --id ${spec.repository?.projectId ?? "<repository.projectId>"} --verify "<command>"`,
          `  agent-v orchestrate create --spec ${f}`,
          "  agent-v orchestrate step <projectId>   (each node is an ordinary Agent V task: plan approval and artifact acceptance in the terminal)",
        ].join("\n");
      },
    },
    {
      name: "agent_v_continue",
      description: "Let Agent V's engine continue a task that is not waiting for the engineer (for example after the engineer decided in the terminal). Never starts a second engine for the same task; does nothing while a decision is pending.",
      inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
      run: async (args) => {
        const id = String(args.task);
        const r = await d.commands.drive(id);
        return r === "not-driveable" ? `Task ${id} cannot continue now:\n${statusText(d.commands.state(id))}` : `Task ${id}: engine ${r}.`;
      },
    },
  ];
}

/** Serve the tools over stdio until stdin closes. stdout carries the protocol only. */
export async function serveMcpStdio(d: McpDeps, io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = { input: process.stdin, output: process.stdout }): Promise<void> {
  const tools = agentVTools(d);
  const send = (m: Json) => io.output.write(JSON.stringify(m) + "\n");
  const rl = createInterface({ input: io.input });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: { id?: number | string; method?: string; params?: Json };
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
    if (msg.id === undefined) continue; // notifications (initialized, cancelled, …)
    const reply = (result: Json) => send({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "");
        reply({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: MCP_SERVER_NAME, title: "Agent V", version: "1.0.0" },
          instructions: "Agent V is the engineer's supervised engineering system. Submit engineering work to it (agent_v_submit_task) instead of editing the managed repository yourself, and follow it with agent_v_task_status. Decisions (plan approval, answers, artifact acceptance) are made only by the engineer in their terminal." });
        break;
      }
      case "ping": reply({}); break;
      case "tools/list": reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }); break;
      case "tools/call": {
        const t = tools.find((x) => x.name === msg.params?.name);
        if (!t) { fail(-32602, `unknown tool ${String(msg.params?.name)}`); break; }
        try { reply({ content: [{ type: "text", text: await t.run((msg.params?.arguments as Json) ?? {}) }] }); }
        catch (e) { reply({ content: [{ type: "text", text: redact((e as Error).message) }], isError: true }); }
        break;
      }
      default: fail(-32601, `method not found: ${msg.method}`);
    }
  }
}

