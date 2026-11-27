// Deterministic, read-only repository fact discovery (Phase 3, ME-02).
//
// Facts are read from the git OBJECT DATABASE at the task's baseline commit (`git ls-tree`,
// `git cat-file --batch`), never from a checkout and never by running anything the repository
// contains: no build tool, wrapper, hook, script or plugin executes. Discovery is bounded (files read,
// bytes read) and task-relevant: the rendered section shows what matters for the task, while the full
// file list and configuration keys stay available to the deterministic plan policy.
//
// Every fact has an id, a source reference (path, line) and the baseline identity it was read at.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { exec, redact } from "../util/misc.ts";
import { parseJavaTests, type TestMethod } from "../evidence/tests.ts";
import { matchesAny } from "../util/misc.ts";

export type FactKind = "structure" | "build" | "dependency" | "config-file" | "config-key" | "source" | "test" | "convention" | "instructions";

export interface Fact {
  id: string;
  kind: FactKind;
  statement: string;
  source: { path: string; line?: number };
  /** Baseline commit the fact was read at (facts are VERIFIED only for this identity). */
  identity: string;
}

export interface RepoFacts {
  identity: { baseHead: string };
  /** Every tracked path at the baseline (capped; `filesTruncated` says if the cap was hit). */
  files: string[];
  filesTruncated: boolean;
  /** Configuration file -> keys (never values). */
  configKeys: Record<string, string[]>;
  tests: { id: string; path: string; line: number; assertions: number; disabled: boolean }[];
  facts: Fact[];
  /** Task-relevance terms the discovery used. */
  terms: string[];
  metrics: { durationMs: number; filesListed: number; filesRead: number; bytesRead: number };
}

const LIMITS = { maxListed: 20_000, maxRead: 80, maxBytes: 800_000, perFile: 96_000 };
const STOP = new Set(["the", "and", "that", "this", "with", "from", "into", "should", "must", "when", "returns", "return", "include", "appropriate", "automated", "tests", "test", "implement", "application", "response", "json", "endpoint", "add", "adds", "new", "file", "files", "using", "make", "sure"]);

const GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const GIT_ENV = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });

async function git(repo: string, args: string[]): Promise<string> {
  const r = await exec([...GIT, ...args], { cwd: repo, env: GIT_ENV(), timeoutMs: 30_000, maxBytes: 64 * 1024 * 1024 });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 200)}`);
  return r.stdout;
}

/** Byte-exact stdout of a git command fed `input` (the batch protocol counts bytes). */
function gitBytes(repo: string, args: string[], input: string, timeoutMs = 30_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const c = spawn(GIT[0], [...GIT.slice(1), ...args], { cwd: repo, env: GIT_ENV(), stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    let size = 0;
    const t = setTimeout(() => { c.kill("SIGKILL"); reject(new Error(`git ${args[0]} timed out`)); }, timeoutMs);
    c.stdout.on("data", (d: Buffer) => { size += d.length; if (size <= 64 * 1024 * 1024) out.push(d); });
    c.on("error", (e) => { clearTimeout(t); reject(e); });
    c.on("close", (code) => { clearTimeout(t); code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]} exited ${code}`)); });
    c.stdin.end(input);
  });
}

/** Read many blobs at `rev` in one `git cat-file --batch` (read-only; no checkout, no filters, no hooks). */
async function readBlobs(repo: string, rev: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length) return out;
  const buf = await gitBytes(repo, ["cat-file", "--batch"], paths.map((p) => `${rev}:${p}`).join("\n") + "\n");
  let off = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, off);
    if (nl < 0) break;
    const header = buf.subarray(off, nl).toString();
    off = nl + 1;
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!m) continue; // missing / not a blob
    const size = Number(m[1]);
    out.set(p, buf.subarray(off, off + size).toString("utf8"));
    off += size + 1;
  }
  return out;
}

/** Files matching `keep` at commit `rev`, read from the object database (no checkout). */
export async function readFilesAt(repo: string, rev: string, keep: (path: string) => boolean, max = 400): Promise<{ path: string; content: string }[]> {
  const paths = (await git(repo, ["ls-tree", "-r", "-z", "--name-only", rev])).split("\0").filter((p) => p && keep(p)).slice(0, max);
  const blobs = await readBlobs(repo, rev, paths);
  return [...blobs].map(([path, content]) => ({ path, content }));
}

/** Relevance terms from the task text (no model involved). */
export function taskTerms(text: string): string[] {
  const words = text.toLowerCase().replace(/[^a-z0-9/._-]+/g, " ").split(/\s+/).flatMap((w) => w.split(/[/._-]/));
  return [...new Set(words.filter((w) => w.length >= 4 && !STOP.has(w)))].slice(0, 20);
}

/** Keys of a .properties file (values are never kept). */
export function propertiesKeys(src: string): string[] {
  const keys: string[] = [];
  for (const raw of src.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#") || l.startsWith("!")) continue;
    const m = /^([^=:\s]+)\s*[=:\s]/.exec(l + " ");
    if (m) keys.push(m[1]);
  }
  return [...new Set(keys)];
}

/** Flattened keys of a (simple, block-style) YAML file; values are never kept. Documents/lists are tolerated. */
export function yamlKeys(src: string): string[] {
  const keys: string[] = [];
  const stack: { indent: number; key: string }[] = [];
  for (const raw of src.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#") || raw.trim() === "---") continue;
    const m = /^(\s*)(-\s+)?([A-Za-z0-9_.\-[\]"']+)\s*:(.*)$/.exec(raw);
    if (!m) continue;
    const indent = m[1].length + (m[2]?.length ?? 0);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = m[3].replace(/^["']|["']$/g, "");
    const full = [...stack.map((s) => s.key), key].join(".");
    if (m[4].trim() && !m[4].trim().startsWith("#")) keys.push(full);
    stack.push({ indent, key });
  }
  return [...new Set(keys)];
}

const tag = (xml: string, t: string) => new RegExp(`<${t}>\\s*([^<]+?)\\s*</${t}>`).exec(xml)?.[1];

/**
 * Discover facts at the baseline commit `baseHead` of `repo` (the task's isolated workspace).
 * `query` is the task text (title + description + answers); it only decides relevance.
 */
export async function discoverFacts(repo: string, baseHead: string, o: { query: string; testGlobs: string[] }): Promise<RepoFacts> {
  const t0 = Date.now();
  const listed = (await git(repo, ["ls-tree", "-r", "-z", "--name-only", baseHead])).split("\0").filter(Boolean);
  const files = listed.slice(0, LIMITS.maxListed).sort();
  const terms = taskTerms(o.query);
  const facts: Omit<Fact, "id" | "identity">[] = [];
  // D9: facts are persisted and shown to the Reasoner: secrets in repository text are redacted at the source.
  const add = (kind: FactKind, statement: string, path: string, line?: number) => facts.push({ kind, statement: redact(statement), source: { path, ...(line ? { line } : {}) } });

  // ---- structure
  const top = new Map<string, number>();
  for (const f of files) { const d = f.includes("/") ? f.split("/")[0] + "/" : f; top.set(d, (top.get(d) ?? 0) + 1); }
  add("structure", `top level: ${[...top].map(([d, n]) => (d.endsWith("/") ? `${d} (${n} files)` : d)).join(", ")}`, ".");
  for (const root of ["src/main/java", "src/test/java", "src/main/resources", "src/test/resources", "src/main/kotlin", "src", "test", "tests"]) {
    if (files.some((f) => f.startsWith(root + "/"))) add("structure", `directory ${root}/ exists`, root);
  }

  // ---- what to read (bounded): manifests, config, instructions, relevant sources, tests
  const isConfig = (f: string) => /(^|\/)(application|bootstrap)[^/]*\.(properties|ya?ml)$/.test(f) && !f.includes("/test/");
  const manifests = files.filter((f) => /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|package\.json|gradle\.properties|pyproject\.toml|requirements(-dev)?\.txt)$/.test(f) && f.split("/").length <= 3);
  const configs = files.filter(isConfig);
  const instructions = files.filter((f) => /^(AGENTS\.md|CLAUDE\.md|CONTRIBUTING\.md|README\.md|\.github\/copilot-instructions\.md)$/i.test(f));
  const testFiles = files.filter((f) => (o.testGlobs.length ? matchesAny(f, o.testGlobs) : /(^|\/)src\/test\/.*\.java$/.test(f)) && f.endsWith(".java"));
  const mainJava = files.filter((f) => /src\/main\/.*\.(java|kt)$/.test(f));
  const relevant = (f: string) => terms.some((t) => f.toLowerCase().includes(t));
  const sources = [...mainJava.filter(relevant), ...mainJava.filter((f) => /Controller|Application|Config/.test(f) && !relevant(f)), ...mainJava.filter((f) => !relevant(f) && !/Controller|Application|Config/.test(f))];
  const wanted = [...new Set([...manifests, ...configs, ...instructions, ...testFiles, ...sources])];
  const toRead: string[] = [];
  for (const f of wanted) { if (toRead.length >= LIMITS.maxRead) break; toRead.push(f); }
  const blobs = await readBlobs(repo, baseHead, toRead);
  let bytesRead = 0;
  const content = new Map<string, string>();
  for (const [p, c] of blobs) {
    if (bytesRead >= LIMITS.maxBytes) break;
    const clipped = c.slice(0, LIMITS.perFile);
    bytesRead += Buffer.byteLength(clipped);
    content.set(p, clipped);
  }

  // ---- build tools, frameworks, dependencies
  for (const m of manifests) {
    const c = content.get(m);
    if (!c) continue;
    if (m.endsWith("pom.xml")) {
      const parent = /<parent>([\s\S]*?)<\/parent>/.exec(c)?.[1];
      add("build", `Maven project (${m})${parent ? `; parent ${tag(parent, "groupId")}:${tag(parent, "artifactId")}:${tag(parent, "version")}` : ""}`, m);
      const java = tag(c, "java.version") ?? tag(c, "maven.compiler.release") ?? tag(c, "maven.compiler.source");
      if (java) add("build", `Java version ${java}`, m);
      const deps = [...c.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].map((d) => `${tag(d[1], "artifactId")}${tag(d[1], "version") ? `:${tag(d[1], "version")}` : ""}${tag(d[1], "scope") ? ` (${tag(d[1], "scope")})` : ""}`);
      if (deps.length) add("dependency", `dependencies: ${deps.slice(0, 25).join(", ")}`, m);
    } else if (m.endsWith("package.json")) {
      try {
        const pj = JSON.parse(c) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        add("build", `npm project (${m})`, m);
        const deps = Object.entries({ ...pj.dependencies, ...pj.devDependencies }).map(([k, v]) => `${k}@${v}`);
        if (deps.length) add("dependency", `dependencies: ${deps.slice(0, 25).join(", ")}`, m);
      } catch { add("build", `npm project (${m}; package.json not parseable)`, m); }
    } else if (m.endsWith("pyproject.toml") || /requirements(-dev)?\.txt$/.test(m)) {
      // Python (Applied AI) projects: dependency NAMES only, read as text (nothing is installed or executed).
      const names = m.endsWith(".toml")
        ? [...c.matchAll(/^\s*["']([A-Za-z0-9_.\-]+)\s*(?:[<>=~!\[;][^"']*)?["']\s*,?\s*$/gm), ...c.matchAll(/^([A-Za-z0-9_.\-]+)\s*=\s*["{]/gm)].map((x) => x[1]).filter((n) => !["python", "name", "version", "description", "readme", "requires-python", "build-backend", "authors", "license"].includes(n))
        : c.split(/\r?\n/).map((l) => /^([A-Za-z0-9_.\-]+)/.exec(l.trim())?.[1]).filter((n): n is string => !!n);
      add("build", `Python project (${m})`, m);
      if (names.length) add("dependency", `dependencies: ${[...new Set(names)].slice(0, 30).join(", ")}`, m);
    } else {
      add("build", `Gradle build file ${m}`, m);
    }
  }
  for (const w of ["mvnw", "gradlew"]) if (files.includes(w)) add("build", `${w} wrapper present (never executed by the Supervisor)`, w);

  // ---- configuration files and keys (keys only)
  const configKeys: Record<string, string[]> = {};
  for (const f of configs) {
    const c = content.get(f);
    if (c === undefined) continue;
    configKeys[f] = f.endsWith(".properties") ? propertiesKeys(c) : yamlKeys(c);
    add("config-file", `configuration file ${f} exists with keys: ${configKeys[f].slice(0, 40).join(", ") || "(none)"}`, f);
  }
  const resourceDirs = [...new Set(configs.map((f) => f.slice(0, f.lastIndexOf("/") + 1)))];
  for (const d of resourceDirs) {
    for (const ext of ["application.properties", "application.yml", "application.yaml"]) {
      if (!files.includes(d + ext)) add("config-file", `${d}${ext} does NOT exist`, d.replace(/\/$/, "") || ".");
    }
  }

  // ---- relevant source facts (symbols by regex; no execution)
  for (const f of sources) {
    const c = content.get(f);
    if (!c) continue;
    const lines = c.split("\n");
    const cls = /\b(?:public\s+)?(?:final\s+)?(class|record|interface|enum)\s+(\w+)/.exec(c);
    const ann = [...new Set([...c.matchAll(/@(RestController|Controller|Service|Component|Repository|Configuration|SpringBootApplication|ConfigurationProperties)\b/g)].map((m) => m[1]))];
    const maps = lines.flatMap((l, i) => { const m = /@(Get|Post|Put|Delete|Patch|Request)Mapping\(\s*(?:value\s*=\s*)?"([^"]+)"/.exec(l); return m ? [`${m[1].toUpperCase()} ${m[2]} (line ${i + 1})`] : []; });
    const values = [...c.matchAll(/@Value\("\$\{([^}:]+)/g)].map((m) => m[1]);
    if (cls) add("source", `${f}: ${cls[1]} ${cls[2]}${ann.length ? ` @${ann.join(" @")}` : ""}${maps.length ? `; mappings ${maps.join(", ")}` : ""}${values.length ? `; reads config ${values.join(", ")}` : ""}`, f, lines.findIndex((l) => l.includes(cls[0])) + 1 || undefined);
  }

  // ---- tests and conventions
  const tests: RepoFacts["tests"] = [];
  const conventions = new Set<string>();
  for (const f of testFiles) {
    const c = content.get(f);
    if (!c) continue;
    const methods: TestMethod[] = parseJavaTests(f, c);
    for (const m of methods) tests.push({ id: m.id, path: f, line: m.line, assertions: m.assertions, disabled: m.disabled });
    for (const a of ["SpringBootTest", "WebMvcTest", "AutoConfigureMockMvc", "DataJpaTest", "ExtendWith", "ParameterizedTest"]) if (new RegExp(`@${a}\\b`).test(c)) conventions.add(`@${a}`);
    if (/MockMvc\b/.test(c)) conventions.add("MockMvc");
    if (/assertThat\(/.test(c)) conventions.add("AssertJ assertThat");
    if (methods.length) add("test", `${f}: ${methods.map((m) => `${m.method}()${m.disabled ? " [disabled]" : ""}`).join(", ")}`, f, methods[0].line);
  }
  if (conventions.size) add("convention", `test conventions in use: ${[...conventions].join(", ")}`, testFiles[0] ?? ".");

  // ---- repository-specific engineering instructions (untrusted text; summarized, never executed)
  for (const f of instructions) {
    const c = content.get(f);
    if (c !== undefined) add("instructions", `${f} (${c.split("\n").length} lines): ${c.replace(/\s+/g, " ").slice(0, 240)}`, f);
  }

  const identity = baseHead;
  return {
    identity: { baseHead }, files, filesTruncated: listed.length > files.length, configKeys, tests, terms,
    facts: facts.map((f, i) => ({ id: `F${i + 1}`, identity, ...f })),
    metrics: { durationMs: Date.now() - t0, filesListed: listed.length, filesRead: content.size, bytesRead },
  };
}

export const factsDigest = (f: RepoFacts): string => createHash("sha256").update(JSON.stringify({ i: f.identity, files: f.files, facts: f.facts, keys: f.configKeys })).digest("hex");

/** Bounded rendering for the Reasoner: verified facts with ids, the most task-relevant first. */
export function renderFacts(f: RepoFacts, max = 3500): string {
  const order: FactKind[] = ["build", "structure", "config-file", "source", "test", "convention", "dependency", "instructions"];
  const lines = order.flatMap((k) => f.facts.filter((x) => x.kind === k)).map((x) => `- [${x.id}] ${x.statement}`);
  let out = `Verified at baseline ${f.identity.baseHead.slice(0, 12)} (${f.metrics.filesListed} tracked files${f.filesTruncated ? ", list truncated" : ""}). Cite these ids in plan.facts. A path not listed here or in the tracked-file list does NOT exist: propose it under proposedChanges with action "create".\n`;
  for (const l of lines) { if (out.length + l.length > max) { out += `- … ${lines.length} facts total (truncated)\n`; break; } out += l + "\n"; }
  return out.trimEnd();
}

/**
 * Historical memory is never proof of the current repository. Flag file references in memory that the
 * current baseline does not contain, so a plan cannot silently follow them.
 */
export function memoryContradictions(memoryText: string, f: RepoFacts): string[] {
  const tokens = [...new Set([...memoryText.matchAll(/[\w./-]+\.(?:ya?ml|properties|java|kt|xml|gradle|json|md|ts|js)\b/g)].map((m) => m[0]))];
  const base = new Set(f.files.map((p) => p.split("/").pop()!));
  return tokens.filter((t) => !f.files.includes(t) && !f.files.some((p) => p.endsWith("/" + t)) && !base.has(t.split("/").pop()!))
    .map((t) => `memory mentions ${t}, which does not exist in the current repository (baseline ${f.identity.baseHead.slice(0, 12)})`);
}
