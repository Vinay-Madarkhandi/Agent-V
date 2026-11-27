// Run provenance (Stage 0): which Supervisor code and configuration produced a task's evidence.
// Journaled with every `run.started`, so evaluations stay comparable after the Supervisor changes: two
// results are comparable only when they name the same source digest and configuration digest (or the
// difference is accounted for). Read-only; it never influences decisions.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { release } from "node:os";
import { canonical } from "../commands/bindings.ts";
import { redact, sha256 } from "../util/misc.ts";
import type { ProjectConfig, SupervisorConfig } from "../config.ts";

export interface RunEnvironment {
  /** sha256 over the Supervisor's `src/**\/*.ts`: lexicographically sorted relative path + NUL + content + NUL. */
  sourceDigest: string;
  /** sha256 of the canonical JSON of `config` below. */
  configDigest: string;
  /** The decision-relevant configuration: no credentials, no repository location (verify commands keep their tool paths, e.g. the JDK). */
  config: {
    budgets: SupervisorConfig["budgets"];
    reasoner: { model: string; effort: string };
    providerEgress: SupervisorConfig["providerEgress"];
    project?: Omit<ProjectConfig, "path">;
  };
  /** `claude --version` of the Reasoner CLI, when the caller could establish it. */
  reasonerCli?: string;
  /** Pinned worker adapter, `name@version`. */
  workerAdapter?: string;
  node: string;
  // Stage 2b: identities that are observed rather than configured. Anything that could not be observed is the
  // literal UNKNOWN, never a guess. Absent on runs recorded before Stage 2b.
  /** The Agent Server as it reported itself (`GET /server_info`, no model call), and the version this Supervisor is pinned to. */
  agentServer?: { version: string; sdkVersion: string; pinned: string };
  /**
   * Models. `requested` is what this Supervisor asked for (the Reasoner alias; the worker model is not configured, so
   * the adapter/account default applies). `resolved` is UNKNOWN at run start: the actual identifiers are only
   * observable from a call, and are journaled as `model.observed` when the CLI or the adapter reports them.
   */
  models?: { reasoner: { requested: string; resolved: string }; worker: { requested: string; resolved: string } };
  /** Runtime and dependency identity: platform, the Supervisor lockfile digest and the installed versions of its runtime dependencies. */
  runtime?: { platform: string; lockfile: string; dependencies: Record<string, string> };
}

export const UNKNOWN = "unknown";
/** The worker model is never chosen by the Supervisor (no model flag, no ANTHROPIC_MODEL in the worker environment). */
export const WORKER_MODEL_NOT_CONFIGURED = "not configured (adapter or account default)";
/** Runtime dependencies whose installed version is recorded with every run. */
export const RECORDED_DEPENDENCIES = ["@openhands/typescript-client", "@agentclientprotocol/sdk"] as const;

export interface ObservedEnvironment {
  reasonerCli?: string;
  workerAdapter?: string;
  /** From `GET /server_info`; undefined when the server could not be asked. */
  agentServer?: { version?: string; sdkVersion?: string };
}

const SRC = join(import.meta.dirname, "..");
let cachedDigest: string | undefined;

/** Digest of the Supervisor source tree (computed once per process; the same algorithm as the evaluation pack's baseline). */
export function sourceDigest(root = SRC): string {
  if (root === SRC && cachedDigest) return cachedDigest;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".ts")) files.push(relative(root, p));
    }
  };
  walk(root);
  const h = createHash("sha256");
  for (const rel of files.sort()) h.update(Buffer.concat([Buffer.from(rel), Buffer.from([0]), readFileSync(join(root, rel)), Buffer.from([0])]));
  const d = h.digest("hex");
  if (root === SRC) cachedDigest = d;
  return d;
}

const PACKAGE_ROOT = join(SRC, "..");
let cachedRuntime: RunEnvironment["runtime"] | undefined;
let cachedPin: string | undefined;

/** The Agent Server version in this Supervisor's `pins.json`, or UNKNOWN. */
export function pinnedAgentServer(root = PACKAGE_ROOT): string {
  if (root === PACKAGE_ROOT && cachedPin) return cachedPin;
  let v = UNKNOWN;
  try { v = String((JSON.parse(readFileSync(join(root, "pins.json"), "utf8")) as { agentServer?: { version?: string } }).agentServer?.version ?? UNKNOWN) || UNKNOWN; } catch { /* no pins file */ }
  if (root === PACKAGE_ROOT) cachedPin = v;
  return v;
}

/** Platform, lockfile digest and installed dependency versions (computed once per process; UNKNOWN where unreadable). */
export function runtimeIdentity(root = PACKAGE_ROOT): NonNullable<RunEnvironment["runtime"]> {
  if (root === PACKAGE_ROOT && cachedRuntime) return cachedRuntime;
  let lockfile = UNKNOWN;
  try { lockfile = sha256(readFileSync(join(root, "package-lock.json"), "utf8")); } catch { /* no lockfile */ }
  const req = createRequire(join(root, "package.json"));
  const dependencies: Record<string, string> = {};
  for (const name of RECORDED_DEPENDENCIES) {
    let v = UNKNOWN;
    // The package's own manifest, found by walking up from its resolved entry (exports maps may hide package.json).
    try {
      let dir = dirname(req.resolve(name));
      for (let i = 0; i < 8 && v === UNKNOWN; i++, dir = join(dir, "..")) {
        try { const m = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string }; if (m.name === name && m.version) v = m.version; } catch { /* keep walking */ }
      }
    } catch { /* not installed */ }
    dependencies[name] = v;
  }
  const r = { platform: `${process.platform} ${release()} ${process.arch}`, lockfile, dependencies };
  if (root === PACKAGE_ROOT) cachedRuntime = r;
  return r;
}

export function runEnvironment(cfg: SupervisorConfig, project: ProjectConfig | undefined, extra: ObservedEnvironment = {}): RunEnvironment {
  const config: RunEnvironment["config"] = {
    budgets: cfg.budgets,
    reasoner: { model: cfg.claude.reasonerModel, effort: cfg.claude.reasonerEffort },
    providerEgress: cfg.providerEgress,
    ...(project ? {
      project: {
        id: project.id, kind: project.kind, ...(project.orgId ? { orgId: project.orgId } : {}),
        // Verify commands include their environment (e.g. JAVA_HOME names the JDK version); "never secrets" by contract, redacted anyway.
        verify: project.verify.map((v) => ({ ...v, ...(v.env ? { env: Object.fromEntries(Object.entries(v.env).map(([k, x]) => [k, redact(x)])) } : {}) })),
        egress: project.egress, forbiddenPaths: project.forbiddenPaths, testGlobs: project.testGlobs,
        mavenReadOnlyTail: project.mavenReadOnlyTail, ...(project.jvmAttach !== undefined ? { jvmAttach: project.jvmAttach } : {}),
      },
    } : {}),
  };
  return {
    sourceDigest: sourceDigest(), configDigest: sha256(canonical(config)), config,
    ...(extra.reasonerCli ? { reasonerCli: extra.reasonerCli } : {}),
    ...(extra.workerAdapter ? { workerAdapter: extra.workerAdapter } : {}),
    node: process.version,
    agentServer: { version: extra.agentServer?.version || UNKNOWN, sdkVersion: extra.agentServer?.sdkVersion || UNKNOWN, pinned: pinnedAgentServer() },
    models: {
      reasoner: { requested: cfg.claude.reasonerModel || UNKNOWN, resolved: UNKNOWN },
      worker: { requested: WORKER_MODEL_NOT_CONFIGURED, resolved: UNKNOWN },
    },
    runtime: runtimeIdentity(),
  };
}

/** `GET <agentServer>/server_info` (unauthenticated, no model call). Undefined when the server cannot be asked. */
export async function fetchAgentServerInfo(url: string, timeoutMs = 2500): Promise<{ version?: string; sdkVersion?: string } | undefined> {
  try {
    const r = await fetch(`${url.replace(/\/+$/, "")}/server_info`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { version?: unknown; sdk_version?: unknown };
    return { ...(typeof j.version === "string" ? { version: j.version } : {}), ...(typeof j.sdk_version === "string" ? { sdkVersion: j.sdk_version } : {}) };
  } catch { return undefined; }
}
