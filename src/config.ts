// Supervisor configuration and project registry (JSON; see docs/DEPLOYMENT.md and examples/config.example.json).
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ensureDir, readJson, writeJson } from "./util/fs.ts";
import { sha256 } from "./util/misc.ts";
import type { LearningConfig } from "./learning/learn.ts";

export interface VerifyCommand {
  id: string;
  argv: string[];
  timeoutMs: number;
  /** Surefire-style report directory (relative to repo) parsed for test evidence. */
  reportsDir?: string;
  /** Extra environment for the command (e.g. JAVA_HOME); never secrets. */
  env?: Record<string, string>;
}

export type ProjectKind = "fixture" | "personal";

export interface ProjectConfig {
  id: string;
  path: string;
  kind: ProjectKind;
  orgId?: string;
  verify: VerifyCommand[];
  /** Explicitly approved dependency hosts for this project (deny-by-default otherwise). */
  egress: string[];
  /** Paths a worker must never change. */
  forbiddenPaths: string[];
  testGlobs: string[];
  /** Use ~/.m2/repository as a READ-ONLY Maven tail repository. */
  mavenReadOnlyTail: boolean;
  /** Allow JVM dynamic attach inside the jail (needed by Mockito inline mocks). Off by default. */
  jvmAttach?: boolean;
}

export interface Budgets {
  maxWorkerTurns: number;
  maxConsecutiveCorrections: number;
  turnDeadlineMs: number;
  /** Legacy (tasks created before Phase 4): wall clock since start. Superseded by maxActiveMs + maxLifetimeMs. */
  taskWallClockMs?: number;
  /** L14: active Supervisor execution time. Exhaustion escalates (the engineer may raise it); waiting is not counted. */
  maxActiveMs?: number;
  /** L14: absolute task lifetime, an independent safety boundary. Exceeding it ends the task as Failed (final). */
  maxLifetimeMs?: number;
  /** Worker sessions launched (implementers, reviewers, investigators); never reset by replacing a session. */
  maxWorkerLaunches?: number;
  maxReasonerCalls: number;
  maxVerificationRuns: number;
  /** Read-only worker launches (investigators + reviewers). Optional: tasks created before it existed use the default. */
  maxReadOnlyWorkerRuns?: number;
}

export interface SupervisorConfig {
  version: 1;
  agentServer: { url: string; apiKeyFile: string };
  claude: {
    oauthTokenFile: string;
    reasonerModel: string;
    reasonerEffort: string;
  };
  providerEgress: Record<string, string[]>;
  orgs: { id: string; remotePatterns: string[] }[];
  projects: ProjectConfig[];
  budgets: Budgets;
  /** D2: company repositories are refused until authorization is confirmed. */
  allowCompanyRepos: false;
  /** Stage 3a: learning is OFF unless this home is an opted-in disposable evaluation environment (learning/learn.ts). */
  learning?: LearningConfig;
}

export const DEFAULT_BUDGETS: Budgets = {
  maxWorkerTurns: 10,
  maxConsecutiveCorrections: 3,
  turnDeadlineMs: 45 * 60_000,
  maxActiveMs: 4 * 3600_000,
  maxLifetimeMs: 14 * 24 * 3600_000,
  maxWorkerLaunches: 24,
  maxReasonerCalls: 40,
  maxVerificationRuns: 12,
  maxReadOnlyWorkerRuns: 8,
};

/** The default data location of a new Agent V installation. */
export const defaultHome = (): string => resolve(join(homedir(), ".agent-v"));
/** The default home of installations created before the Agent V name (kept working; never moved automatically). */
export const legacyDefaultHome = (): string => resolve(join(homedir(), ".openhands", "supervisor"));
/** A default (professional) home: experiments, harness approvals and learning validation never run in one. */
export const isDefaultHome = (home: string): boolean => [defaultHome(), legacyDefaultHome()].includes(resolve(home));

/**
 * The Agent V home: AGENT_V_HOME, or the legacy SUPERVISOR_HOME, or ~/.agent-v. Fails closed when both variables are
 * set to different homes (e.g. a child process whose inherited AGENT_V_HOME would otherwise override the home its
 * parent selected), so no command ever runs against an ambiguous home.
 */
export function supervisorHome(): string {
  const a = process.env.AGENT_V_HOME || undefined;
  const s = process.env.SUPERVISOR_HOME || undefined;
  if (a && s && resolve(a) !== resolve(s)) {
    throw new Error(`AGENT_V_HOME (${a}) and SUPERVISOR_HOME (${s}) name different homes; set only one of them`);
  }
  return resolve(a ?? s ?? defaultHome());
}

export const paths = {
  config: () => join(supervisorHome(), "config.json"),
  tasks: () => join(supervisorHome(), "tasks"),
  task: (id: string) => join(supervisorHome(), "tasks", id),
  locks: () => join(supervisorHome(), "locks"),
  instanceLock: () => join(supervisorHome(), "instance.lock"),
  memory: () => join(supervisorHome(), "memory"),
  workers: () => join(supervisorHome(), "workers"),
  worker: (id: string) => join(supervisorHome(), "workers", id),
  run: () => join(supervisorHome(), "run"),
  secrets: () => join(supervisorHome(), "secrets"),
};

export function defaultConfig(): SupervisorConfig {
  return {
    version: 1,
    // The pinned Agent Server managed by `agent-v start` (a launchd user agent; its state lives in the
    // home and is jail-denied); `agent-v config agent-server` points elsewhere, e.g. at an Agent Canvas stack.
    agentServer: { url: "http://127.0.0.1:18630", apiKeyFile: join(supervisorHome(), "agent-server", "session_api_key") },
    claude: {
      oauthTokenFile: join(paths.secrets(), "claude-oauth-token"),
      reasonerModel: "sonnet",
      reasonerEffort: "medium",
    },
    providerEgress: {
      // Verified in M0 (S3d). Telemetry hosts (datadog, mcp-proxy) are deliberately absent.
      claude: ["api.anthropic.com"],
      npm: ["registry.npmjs.org"],
    },
    orgs: [],
    projects: [],
    budgets: { ...DEFAULT_BUDGETS },
    allowCompanyRepos: false,
  };
}

export function loadConfig(): SupervisorConfig {
  const cfg = readJson<SupervisorConfig>(paths.config());
  if (!cfg) return defaultConfig();
  const d = defaultConfig();
  // `claude.adapterCommand` (per-worker npx) is obsolete: workers run the pre-provisioned adapter (L9).
  const { adapterCommand: _obsolete, ...claude } = { ...d.claude, ...cfg.claude } as SupervisorConfig["claude"] & { adapterCommand?: unknown };
  return { ...d, ...cfg, claude, budgets: { ...d.budgets, ...cfg.budgets }, allowCompanyRepos: false };
}

export function saveConfig(cfg: SupervisorConfig): void {
  ensureDir(supervisorHome());
  writeJson(paths.config(), { ...cfg, allowCompanyRepos: false });
}

export function findProject(cfg: SupervisorConfig, idOrPath: string): ProjectConfig | undefined {
  const real = existsSync(idOrPath) ? realpathSync(idOrPath) : undefined;
  return cfg.projects.find((p) => p.id === idOrPath || (real !== undefined && p.path === real));
}

/** D7: org only via explicit mapping of the normalized remote; otherwise project-only scope. */
export function resolveOrg(cfg: SupervisorConfig, normalizedRemote: string | undefined): string | undefined {
  if (!normalizedRemote) return undefined;
  for (const org of cfg.orgs) {
    if (org.remotePatterns.some((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(normalizedRemote))) return org.id;
  }
  return undefined;
}

export function normalizeRemote(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = url.trim().match(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
}

export function projectIdFor(path: string, normalizedRemote: string | undefined): string {
  const base = normalizedRemote ?? `local/${path.split("/").pop()}`;
  return `${base.replace(/[^a-z0-9._/-]/gi, "-")}#${sha256(realpathSync(path)).slice(0, 8)}`;
}

export interface Prerequisite { id: string; ok: boolean; detail: string }

/** Checks the presence and permissions of the token file WITHOUT reading its contents. */
export function checkPrerequisites(cfg: SupervisorConfig): Prerequisite[] {
  const out: Prerequisite[] = [];
  const tok = cfg.claude.oauthTokenFile;
  if (!existsSync(tok)) out.push({ id: "P1", ok: false, detail: `Claude OAuth token file missing at ${tok}. Run \`claude setup-token\` yourself and store the token there with mode 0600. Live Claude workers are disabled until then.` });
  else {
    const st = statSync(tok);
    const mode = st.mode & 0o777;
    out.push(mode & 0o077 ? { id: "P1", ok: false, detail: `Token file ${tok} has mode ${mode.toString(8)}; it must not be group/world accessible (chmod 600).` } : { id: "P1", ok: true, detail: "token file present with mode 0600" });
  }
  const key = cfg.agentServer.apiKeyFile;
  out.push(existsSync(key) ? { id: "agent-server-key", ok: true, detail: "present" } : { id: "agent-server-key", ok: false, detail: `Agent Server session key file not found at ${key}` });
  return out;
}
