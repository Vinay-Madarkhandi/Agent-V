import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Sortable unique id (time-prefixed). */
export function newId(prefix: string): string {
  const t = Date.now().toString(36).padStart(9, "0");
  return `${prefix}-${t}${randomBytes(5).toString("hex")}`;
}

export const nowIso = (): string => new Date().toISOString();

/** Canonical text comparison key: lower case, runs of non-alphanumerics collapsed to one space, trimmed. */
export const normalizeText = (t: string): string => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Jaccard similarity of two token sets (callers choose the tokenizer and threshold for their purpose). */
export function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / Math.max(1, a.size + b.size - inter);
}

/** Minimal glob → RegExp: `**` any path, `*` within a segment, `?` one char. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export const matchesAny = (path: string, globs: string[]): boolean => globs.some((g) => globToRegExp(g).test(path));

// Patterns that look like credentials. A match REJECTS the write rather than masking it.
const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{10,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["']?[^\s"']{8,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/i, // credentials in URLs
];

export function findSecret(text: string): string | undefined {
  for (const p of SECRET_PATTERNS) {
    const m = text.match(p);
    if (m) return p.source;
  }
  return undefined;
}

/** Mask secret-looking substrings for logs/evidence (retention policy). */
export function redact(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) out = out.replace(new RegExp(p.source, p.flags.includes("g") ? p.flags : p.flags + "g"), "[REDACTED]");
  return out;
}

export interface ExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/** Run a command (argv form, no shell) with a hard timeout and bounded output capture. */
export function exec(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number; input?: string; cancel?: () => boolean } = {}): Promise<ExecResult> {
  const { cwd, env, timeoutMs = 120_000, maxBytes = 4 * 1024 * 1024 } = opts;
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (acc: string, chunk: Buffer) => (acc.length >= maxBytes ? acc : acc + chunk.toString("utf8").slice(0, maxBytes - acc.length));
    child.stdout.on("data", (c: Buffer) => { stdout = cap(stdout, c); });
    child.stderr.on("data", (c: Buffer) => { stderr = cap(stderr, c); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
    }, timeoutMs);
    // Cancellation (REL-02): the whole process group is stopped as soon as `cancel()` turns true.
    const poll = opts.cancel ? setInterval(() => { if (opts.cancel!()) { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } } }, 200) : undefined;
    child.on("error", (e) => {
      clearTimeout(timer);
      clearInterval(poll);
      resolve({ code: 127, signal: null, stdout, stderr: stderr + String(e), durationMs: Date.now() - start, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearInterval(poll);
      resolve({ code, signal, stdout, stderr, durationMs: Date.now() - start, timedOut });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
