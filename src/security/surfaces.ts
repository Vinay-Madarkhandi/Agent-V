// Host-execution surfaces (SEC-01). Repository paths that tools running OUTSIDE the jail (git, build
// tools, IDEs, shells, other coding agents) interpret or execute automatically, with the engineer's
// full credentials. ONE classifier feeds:
//   - the Seatbelt profile: PROTECTED surfaces are never writable from the jail, at any depth;
//   - the filesystem scan before completion and acceptance (detection, independent of git ignore rules);
//   - plan validation: a touchSet may not target a protected surface;
//   - acceptance: SENSITIVE changes need the engineer's explicit acknowledgement.
//
// This is NOT a complete boundary: ordinary source and test code executes whenever the engineer
// builds or tests it, and unknown tools may interpret other files. See docs/SECURITY.md.
import { globToRegExp } from "../util/misc.ts";

/** Path components (directory or file names, any depth, case-insensitive) that host tools execute or trust. */
export const PROTECTED_NAMES = [
  // Git metadata and hooks (a nested `.git` makes git run its config/hooks/fsmonitor there).
  ".git", ".gitmodules", ".husky", ".githooks", ".pre-commit-config.yaml", "lefthook.yml", ".lefthook.yml", "lefthook-local.yml",
  // Environment activation and tool managers that run code on `cd` or on tool invocation.
  ".envrc", ".mise.toml", "mise.toml", ".mise",
  // Build-tool wrappers, extensions and configuration read before any build file.
  ".mvn", "mvnw", "mvnw.cmd", "gradlew", "gradlew.bat", ".yarnrc", ".yarnrc.yml", ".yarn", ".pnpmfile.cjs", ".npmrc", "bunfig.toml",
  // IDE and workspace automation (tasks on folder open, run configurations, container lifecycle hooks).
  ".vscode", ".idea", ".fleet", ".devcontainer", ".devcontainer.json", ".externalToolBuilders",
  // Coding-agent instructions and configuration (persistent prompt injection into the engineer's own agents).
  ".claude", "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENT.md", ".agents", ".gemini", "GEMINI.md", ".mcp.json",
  ".cursor", ".cursorrules", ".windsurf", ".windsurfrules", ".openhands", ".codex", ".continue", ".aider.conf.yml",
  // CI definitions (run with repository secrets once the engineer pushes).
  ".github", ".gitlab-ci.yml", ".circleci", ".buildkite", "azure-pipelines.yml", "Jenkinsfile",
] as const;

/** File-name suffixes that are protected at any depth. */
export const PROTECTED_SUFFIXES = [".code-workspace"] as const;

/** Multi-segment protected paths (any depth). */
export const PROTECTED_SEQUENCES = [["gradle", "wrapper"]] as const;

/** Files the worker may change only within an approved touchSet; acceptance needs your acknowledgement. */
const SENSITIVE_NAMES = new Set([
  "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties", "package.json", "package-lock.json",
  "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "pyproject.toml", "setup.py", "setup.cfg", "pipfile", "pipfile.lock", "poetry.lock",
  "makefile", "gnumakefile", "cmakelists.txt", "cargo.toml", "build.rs", "go.mod", "gemfile", "rakefile", "dockerfile", "docker-compose.yml",
  "docker-compose.yaml", "compose.yml", "compose.yaml", ".gitattributes", ".gitignore", ".dockerignore", ".env",
].map((n) => n.toLowerCase()));
const SENSITIVE_SUFFIXES = [".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd", ".command", ".gradle", ".gradle.kts"];
const SENSITIVE_PATTERNS = [/^requirements[^/]*\.txt$/i];

const lowerNames = new Set(PROTECTED_NAMES.map((n) => n.toLowerCase()));

/** Is this repo-relative POSIX path (or any of its ancestors) a protected host-execution surface? */
export function isProtectedPath(rel: string): boolean {
  const segs = rel.split("/").filter(Boolean).map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length; i++) {
    if (lowerNames.has(segs[i])) return true;
    if (PROTECTED_SUFFIXES.some((s) => segs[i].endsWith(s))) return true;
    for (const seq of PROTECTED_SEQUENCES) if (seq.every((p, k) => segs[i + k] === p)) return true;
  }
  return false;
}

/** The path up to and including its first protected component (e.g. `vendor/dep/.git/HEAD` → `vendor/dep/.git`). */
export function protectedRoot(rel: string): string {
  const segs = rel.split("/").filter(Boolean);
  for (let i = 0; i < segs.length; i++) if (isProtectedPath(segs.slice(0, i + 1).join("/"))) return segs.slice(0, i + 1).join("/");
  return rel;
}

/** Writable, but a change needs the engineer's explicit acknowledgement at acceptance (build/exec definitions). */
export function isSensitivePath(rel: string): boolean {
  const name = (rel.split("/").pop() ?? "").toLowerCase();
  return SENSITIVE_NAMES.has(name) || SENSITIVE_SUFFIXES.some((s) => name.endsWith(s)) || SENSITIVE_PATTERNS.some((r) => r.test(name));
}

/**
 * touchSet entries that EXPLICITLY target a protected surface. The jail denies those paths whatever
 * the touchSet says, so a generic wildcard (`*.md`, `src/**`) is not a target; flagged are literal
 * protected names, dot-prefixed wildcards that match one (`.git*`), wildcards whose literal prefix
 * (≥ 3 characters) names one (`CLAUDE*`), protected suffixes, and protected sequences.
 */
export function protectedTouchTargets(touchSet: string[]): string[] {
  const out: string[] = [];
  for (const glob of touchSet) {
    const segs = glob.split("/").filter(Boolean);
    const hit = segs.some((s, i) => {
      if (s === "*" || s === "**") return false;
      const lower = s.toLowerCase();
      const wild = /[*?[\]{}]/.test(s);
      if (!wild) {
        if (isProtectedPath(segs.slice(0, i + 1).join("/").split("/").pop()!)) return true;
      } else {
        const re = globToRegExp(s);
        const literalPrefix = lower.split(/[*?[{]/)[0];
        const targets = (name: string) => re.test(name) || re.test(name.toLowerCase());
        if (lower.startsWith(".") && PROTECTED_NAMES.some(targets)) return true;
        if (literalPrefix.length >= 3 && PROTECTED_NAMES.some((n) => n.toLowerCase().startsWith(literalPrefix) && targets(n))) return true;
        if (PROTECTED_SUFFIXES.some((suf) => lower.endsWith(suf))) return true;
      }
      return PROTECTED_SEQUENCES.some((seq) => seq.every((p, k) => (segs[i + k] ?? "").toLowerCase() === p));
    });
    if (hit) out.push(glob);
  }
  return out;
}

// ------------------------------------------------------------------ Seatbelt rendering

/** Case-insensitive SBPL regex for a literal name (APFS is case-insensitive: `.GIT` is `.git`). */
function ciRegex(s: string): string {
  return [...s].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : /[.*+?^${}()|[\]\\]/.test(c) ? `\\${c}` : c)).join("");
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Seatbelt write denials for every protected surface below `repoReal`, at any depth (plus extra absolute paths). */
export function seatbeltSurfaceRules(repoReal: string, extraProtected: string[] = []): string[] {
  const root = `^${esc(repoReal)}/(.*/)?`;
  const q = (s: string) => JSON.stringify(s);
  // One rule per surface: SBPL rejects very long regex strings ("Error reading string"), so no big alternation.
  return [
    ";; Host-executed surfaces (git metadata/hooks, env activation, build wrappers/extensions, IDE automation,",
    ";; agent instructions, CI): never writable from the jail, at ANY depth, case-insensitively. Covers create,",
    ";; write, rename-into, symlink and hardlink (all are file-write operations on the protected path).",
    ...PROTECTED_NAMES.map((n) => `(deny file-write* (regex #"${root}${ciRegex(n)}(/|$)"))`),
    ...PROTECTED_SUFFIXES.map((x) => `(deny file-write* (regex #"${root}[^/]*${ciRegex(x)}$"))`),
    ...PROTECTED_SEQUENCES.map((seq) => `(deny file-write* (regex #"${root}${seq.map(ciRegex).join("/")}(/|$)"))`),
    ...extraProtected.map((p) => `(deny file-write* (subpath ${q(p)}))`),
  ];
}
