import { tokens } from "./model.ts";

const CONCEPT_GROUPS: Record<string, string[]> = {
  db: ["db", "database", "sql", "sqlite", "postgres", "postgresql", "mysql", "mariadb", "schema", "migration", "migrations", "query", "fts5", "index", "table", "wal"],
  auth: ["auth", "authentication", "authorization", "oauth", "jwt", "token", "login", "credential", "credentials", "apikey", "password", "session"],
  test: ["test", "tests", "testing", "vitest", "jest", "pytest", "junit", "spec", "specs", "assert", "assertions", "verify", "verification", "check", "checks"],
  config: ["config", "configuration", "configure", "setting", "settings", "env", "toml", "yaml", "json", "option", "options", "flag", "flags"],
  perf: ["perf", "performance", "latency", "speed", "fast", "slow", "cache", "caching", "optimize", "optimization", "benchmark", "timeout"],
  error: ["error", "errors", "bug", "bugs", "crash", "exception", "fail", "failed", "failure", "debug", "fix", "fixed", "issue", "incident"],
  build: ["build", "compile", "tsc", "typecheck", "typescript", "bundle", "vite", "lint", "esbuild", "package"],
  deploy: ["deploy", "deployment", "release", "ci", "cd", "pipeline", "docker", "container", "production", "prod", "staging"],
  security: ["security", "secret", "secrets", "sandbox", "permission", "permissions", "guardrail", "guardrails", "redact", "safe", "unsafe", "isolation"],
  memory: ["memory", "memories", "recall", "remember", "learn", "learning", "context", "knowledge", "dream", "dreaming", "handoff", "episodic", "semantic", "procedural"],
  storage: ["file", "files", "path", "paths", "folder", "folders", "directory", "directories", "storage", "disk", "atomic", "lock", "flock"],
  git: ["git", "branch", "worktree", "commit", "commits", "merge", "rebase", "diff", "repo", "repository", "pr"],
  api: ["api", "http", "https", "rest", "endpoint", "server", "port", "rpc", "jsonrpc", "mcp", "stdio", "acp"],
  cli: ["cli", "command", "commands", "shell", "bash", "terminal", "script", "scripts", "launcher", "setup", "install"],
  ui: ["ui", "browser", "frontend", "dom", "css", "html", "component", "page", "render", "website"],
  plan: ["plan", "planning", "roadmap", "task", "tasks", "goal", "goals", "milestone", "summary", "review", "approval"],
};

const TOKEN_TO_CONCEPTS = new Map<string, string[]>();
for (const [concept, words] of Object.entries(CONCEPT_GROUPS)) {
  for (const word of words) {
    TOKEN_TO_CONCEPTS.set(word, [...(TOKEN_TO_CONCEPTS.get(word) ?? []), concept]);
  }
}

export type SparseVector = Record<string, number>;

function normalizePrefix(raw: Map<string, number>, out: SparseVector, prefix: string): void {
  let normSq = 0;
  for (const [dim, val] of raw) {
    if (dim.startsWith(prefix)) normSq += val * val;
  }
  const norm = Math.sqrt(normSq);
  if (!norm) return;
  for (const [dim, val] of raw) {
    if (dim.startsWith(prefix)) out[dim] = Number((val / norm).toFixed(5));
  }
}

export function buildSemanticVector(input: string): SparseVector {
  const toks = tokens(input);
  if (!toks.length) return {};
  const raw = new Map<string, number>();
  const add = (dim: string, weight: number) => raw.set(dim, (raw.get(dim) ?? 0) + weight);

  for (const tok of toks) {
    add(`l:t:${tok}`, 1.0);
    if (tok.length >= 6) add(`l:s:${tok.slice(0, 5)}`, 0.55);
    const concepts = TOKEN_TO_CONCEPTS.get(tok);
    if (concepts) {
      for (const c of concepts) add(`c:${c}`, 1.0);
    }
    if (tok.length >= 5) {
      for (let i = 0; i <= tok.length - 3 && i < 8; i++) {
        add(`l:g:${tok.slice(i, i + 3)}`, 0.14);
      }
    }
  }

  const out: SparseVector = {};
  normalizePrefix(raw, out, "l:");
  normalizePrefix(raw, out, "c:");
  return out;
}

export function cosineSimilarity(a: SparseVector, b: SparseVector): number {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (!keysA.length || !keysB.length) return 0;
  const [small, large] = keysA.length <= keysB.length ? [a, b] : [b, a];
  let lexDot = 0;
  let conceptDot = 0;
  for (const k of Object.keys(small)) {
    const v = large[k];
    if (v === undefined) continue;
    if (k.startsWith("c:")) conceptDot += small[k] * v;
    else lexDot += small[k] * v;
  }
  return Math.min(1, 0.7 * lexDot + 0.55 * conceptDot);
}

export function expandConceptTerms(query: string, limit = 16): string[] {
  const toks = [...new Set(tokens(query))];
  const expanded = new Set<string>(toks);
  for (const tok of toks) {
    const concepts = TOKEN_TO_CONCEPTS.get(tok);
    if (!concepts) continue;
    for (const c of concepts) {
      for (const sibling of CONCEPT_GROUPS[c]) {
        expanded.add(sibling);
        if (expanded.size >= limit) return [...expanded];
      }
    }
  }
  return [...expanded].slice(0, limit);
}
