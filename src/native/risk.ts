// Best-effort classifier of business-critical ("human-gated") actions, and the check for whether the user's
// current prompt explicitly instructed them. Heuristic by design: see the stance comment in autonomy.ts.
import { basename, posix, relative, resolve } from "node:path";
import { areaOf } from "./experience.ts";

/** `sig`: tokens that identify this exact action (any-of); `never`: no prompt can authorize it. */
export interface Risk {
  cls: string; area: string; sig: string[]; note?: string; never?: boolean;
  /** Project-relative path of a file or delete target; what a grant's `area` prefix is matched against. */
  path?: string;
  /** Only a grant naming this exact target covers it (a bare or area-only grant does not). */
  needsTarget?: boolean;
  /** grant-approval only: the grant the command would create. */
  grant?: { cls: string; area?: string; target?: string };
}

/** A standing approval, granted by the human (see autonomy.ts). */
export interface Grant { cls: string; area?: string; target?: string; grantedAt: string; expiresAt?: string; note?: string }
/** Classes no standing approval can ever cover. */
export const UNGRANTABLE: readonly string[] = ["opaque-risky", "grant-approval"];
/** Path prefixes that hold CI configuration. `ci` is the CLI alias for all of them. */
export const CI_AREAS: readonly string[] = [".github", ".gitlab", ".circleci", ".gitlab-ci.yml", ".travis.yml", "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml", "appveyor.yml"];
const isCiArea = (a?: string) => !!a && (a.toLowerCase() === "ci" || CI_AREAS.some(c => c.toLowerCase() === a.toLowerCase()));

/** Does this standing approval cover this risk right now? Never for opaque, grant-approval, or unnameable/broad targets. */
export function grantCovers(g: Grant, r: Risk, now = Date.now()): boolean {
  if (!g || typeof g.cls !== "string" || g.cls !== r.cls || UNGRANTABLE.includes(r.cls) || r.never || r.sig.includes(NEVER)) return false;
  if (g.expiresAt !== undefined && !(Date.parse(g.expiresAt) > now)) return false;
  if (g.target) { const tok = g.target.toLowerCase(); if (!r.sig.some(x => x.toLowerCase() === tok)) return false; }
  else if (r.needsTarget) return false;
  if (g.area) {
    if (!r.path) return false;
    const a = g.area.toLowerCase().replace(/^\.\//, "").replace(/\/+$/, ""), p = r.path.toLowerCase();
    if (p !== a && !p.startsWith(a + "/")) return false;
  }
  return true;
}

const SAFE_DIRS = new Set(["node_modules", "dist", "build", ".cache", "target", "coverage"]);
const SQL_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "mongosh", "mongo", "sqlcmd", "duckdb", "clickhouse-client", "cockroach", "usql", "redis-cli", "mysqlsh"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "{", "}", "!", "case", "esac"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "time", "command", "nohup", "nice", "exec", "builtin", "timeout", "xargs", "stdbuf", "setsid", "ionice"]);
const WRAP_ARGFLAGS: Record<string, string[]> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U"], nice: ["-n"], timeout: ["-k", "-s"], env: ["-u", "-C", "-S"], ionice: ["-c", "-n", "-p"],
  xargs: ["-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a"], stdbuf: ["-i", "-o", "-e"],
};
const NEVER = "\0never";
const DANGER = /\b(rm|rmdir|rmtree|rmSync|unlink|push|drop|delete|truncate|flush|publish|deploy|destroy|reset|clean|os\.system|subprocess|execSync|remove_dir_all|unlinkSync|os\.remove)\b|\brm_rf\b/i;

/* ---------------- parsing ---------------- */

interface Seg { text: string; op: string }

/** Quote-aware split on ; | & && || newlines and ( ). `op` is the operator before the segment. */
function splitSegments(cmd: string): Seg[] {
  const out: Seg[] = [];
  let cur = "", q = "", op = "";
  const push = (next: string) => { if (cur.trim()) out.push({ text: cur.trim(), op }); cur = ""; op = next; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], n = cmd[i + 1], p = cmd[i - 1];
    if (q) { cur += c; if (c === q) q = ""; else if (c === "\\" && q === '"') cur += cmd[++i] ?? ""; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === "\\") { cur += c + (cmd[++i] ?? ""); continue; }
    if (c === "&" && (p === ">" || p === "<" || n === ">")) { cur += c; continue; }
    if (c === "|" || c === "&") { const two = n === c || (c === "|" && n === "&"); if (two) i++; push(two ? c + cmd[i] : c); continue; }
    if (c === ";" || c === "\n" || c === "(" || c === ")") { push(c); continue; }
    cur += c;
  }
  push("");
  return out;
}

function words(seg: string): string[] {
  const out: string[] = [];
  // alternatives: "dq", 'sq', redirect/heredoc operator, plain word (never contains < or >)
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:&|\d+)?>>?\|?|<{1,3})|((?:[^\s"'\\<>]|\\.)+)/g;
  let cur = "", last = -1, m: RegExpExecArray | null;
  while ((m = re.exec(seg))) {
    if (m[3] !== undefined) { if (cur) out.push(cur); cur = ""; out.push(m[3]); last = -1; continue; }
    if (m.index !== last && cur) { out.push(cur); cur = ""; }
    cur += m[1] ?? m[2] ?? (m[4] ?? "").replace(/\\(.)/g, "$1");
    last = re.lastIndex;
  }
  if (cur) out.push(cur);
  return out;
}

const INTERPRETERS = /^(sh|bash|zsh|dash|python[0-9.]*|node|nodejs|perl|ruby|php|psql|mysql|sqlite3|deno|bun)$/;
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$|\))/g;

/**
 * A heredoc body is data when consumed by cat/tee/read/git commit, so quoted bodies are dropped from the text
 * (commit messages must not look dangerous). When the same line feeds an interpreter (`bash <<EOF`,
 * `python - <<EOF`, `cat <<EOF | bash`), the body is opaque-risky if it holds a danger token, and is also
 * classified as shell or SQL.
 */
function extractHeredocs(cmd: string, folder: string, depth: number): { text: string; extra: Risk[] } {
  const extra: Risk[] = [];
  const text = cmd.replace(HEREDOC, (full, quote: string, _delim: string, body: string, offset: number) => {
    const lineStart = cmd.lastIndexOf("\n", offset) + 1;
    const nl = cmd.indexOf("\n", offset);
    const line = cmd.slice(lineStart, nl < 0 ? cmd.length : nl);
    const cmds = splitSegments(line).map(sg => unwrap(words(sg.text)).t).filter(t => t.length).map(t => basename(t[0]));
    const consumers = cmds.filter(c => INTERPRETERS.test(c));
    if (consumers.length) {
      if (DANGER.test(body)) extra.push({ cls: "opaque-risky", area: "*", sig: [NEVER], never: true });
      if (consumers.some(c => SHELLS.has(c)) && depth < 3) extra.push(...commandRisks(body, folder, depth + 1));
      if (consumers.some(c => /^(psql|mysql|sqlite3)$/.test(c))) for (const g of sqlRisk(body) ?? []) extra.push({ cls: "db-destructive", area: "*", sig: g });
    }
    return quote ? full.slice(0, full.indexOf("\n")) : full;
  });
  return { text, extra };
}
const blankSingles = (s: string) => s.replace(/'[^']*'/g, "''");

const REDIRECT = /^((&|\d+)?>>?\|?|<{1,3})$/;
/** Drop redirect operators and their operand so they never count as command arguments. */
function stripRedirects(t: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < t.length; i++) { if (REDIRECT.test(t[i])) i++; else out.push(t[i]); }
  return out;
}

const isEnvAssign = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);

/** Strip env prefixes, keywords, wrappers and launchers; reports sudo -s/-i and su -c (opaque shells). */
function unwrap(t0: string[]): { t: string[]; shellEscape: boolean } {
  let t = t0, shellEscape = false;
  for (let guard = 0; guard < 20 && t.length; guard++) {
    const before = t.length;
    while (t.length && (isEnvAssign(t[0]) || KEYWORDS.has(t[0]))) t = t.slice(1);
    if (!t.length) break;
    const base = basename(t[0]);
    if (WRAPPERS.has(base)) {
      const argf = WRAP_ARGFLAGS[base] ?? [];
      t = t.slice(1);
      while (t.length && (t[0].startsWith("-") || (base === "env" && isEnvAssign(t[0])))) {
        if (base === "sudo" && /^-[a-zA-Z]*[si][a-zA-Z]*$/.test(t[0]) && !/^-[a-zA-Z]*u/.test(t[0])) shellEscape = true;
        t = t.slice(argf.includes(t[0]) ? 2 : 1);
      }
      if (base === "timeout" && t.length && /^\d/.test(t[0])) t = t.slice(1);
    } else if (/^(npx|pnpx|bunx)$/.test(base)) {
      t = t.slice(1);
      while (t.length && t[0].startsWith("-")) t = t.slice(/^(-p|--package)$/.test(t[0]) ? 2 : 1);
    } else if (/^(npm|pnpm|yarn|bun)$/.test(base) && /^(exec|dlx|x)$/.test(t[1] ?? "")) {
      t = t.slice(2); while (t.length && t[0].startsWith("-")) t = t.slice(1);
    } else if ((base === "bundle" && t[1] === "exec") || (/^(poetry|uv)$/.test(base) && t[1] === "run")) {
      t = t.slice(2);
    }
    if (t.length === before) break;
  }
  return { t, shellEscape };
}

function pathArea(folder: string, p: string): string {
  if (!p || /[$`*?{~]/.test(p)) return "*";
  const rel = relative(folder, resolve(folder, p));
  if (!rel || rel.startsWith("..")) return "*";
  return areaOf(rel) ?? "*";
}

/** macOS: /tmp is a symlink to /private/tmp, so both spellings name the same scratch area. */
const canonTmp = (p: string) => p === "/private/tmp" || p.startsWith("/private/tmp/") ? p.slice("/private".length) : p;

function isSafeDelete(folder: string, p: string): boolean {
  if (/[$`]/.test(p)) return false;
  const abs = canonTmp(posix.normalize(resolve(folder, p)));
  return (abs.startsWith("/tmp/") && !canonTmp(folder).startsWith("/tmp/")) || abs.split("/").some(s => SAFE_DIRS.has(s));
}

/** Signature tokens of a delete target; NEVER for anything too broad or unresolvable to name (/, ., .., ~, $HOME, globs, absolute paths outside the project). */
const sigFor = (p: string, folder: string): string[] => {
  if (!p || /[$`*?{~]/.test(p) || /^(\.\/?|\.\.\/?|\/)$/.test(p)) return [NEVER];
  const abs = resolve(folder, p), rel = relative(folder, abs);
  if (!rel || rel.startsWith("..") || (p.startsWith("/") && !(abs + "/").startsWith(folder + "/"))) return [NEVER];
  const clean = p.replace(/\/+$/, "").replace(/^\.\//, "");
  return [...new Set([basename(clean).toLowerCase(), clean.toLowerCase()])].filter(Boolean);
};
const deleteRisk = (folder: string, p: string): Risk => {
  const sig = sigFor(p, folder);
  return { cls: "recursive-delete", area: pathArea(folder, p), sig, ...(sig[0] === NEVER ? { never: true } : { path: relative(folder, resolve(folder, p)) }) };
};

function deleteRisks(folder: string, targets: string[]): Risk[] {
  if (!targets.length) return [{ cls: "recursive-delete", area: "*", sig: [NEVER], never: true }];
  return targets.filter(p => !isSafeDelete(folder, p)).map(p => deleteRisk(folder, p));
}

/* ---------------- sensitive paths ---------------- */

const SECRETISH = new Set(["secrets", "secret", "credentials", "credential"]);
const CI_FILES = new Set([".gitlab-ci.yml", ".travis.yml", "jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml", "appveyor.yml"]);
const DIR_RULES = new Set([".github", ".gitlab", ".circleci", "migrations", "migrate"]);

/**
 * Shared by the edit tools and Bash writes. `p` is relative to the project (or just a basename for paths
 * outside it). Returns the matching names (used as signature tokens) or null. "secret" must be a whole path
 * segment or the whole file stem, so src/secretSanta.ts and docs/credentials-guide.md stay quiet.
 */
export function isSensitivePath(p: string): string[] | null {
  const segs = p.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter(Boolean);
  if (!segs.length) return null;
  const file = segs[segs.length - 1].toLowerCase(), dirs = segs.slice(0, -1).map(s => s.toLowerCase());
  const stem = file.replace(/\.[^.]*$/, "");
  const hits: string[] = [];
  if (/^\.env(\..*)?$/.test(file) && !/^\.env\.(example|sample|template|dist)$/.test(file)) hits.push(file, "env");
  if (SECRETISH.has(stem) || SECRETISH.has(file)) hits.push(file, stem);
  hits.push(...dirs.filter(d => SECRETISH.has(d)));
  if (/\.(pem|key|p12|pfx|keystore)$/.test(file) || /^id_(rsa|ed25519|ecdsa)/.test(file) || [".npmrc", ".pypirc", ".netrc", ".git-credentials"].includes(file) || file.includes(".tfstate")) hits.push(file, stem);
  if (CI_FILES.has(file)) hits.push(file, stem, "ci");
  for (const d of dirs) if (DIR_RULES.has(d)) hits.push(d);
  const ai = dirs.indexOf("alembic");
  if (ai >= 0 && dirs[ai + 1] === "versions") hits.push("alembic", "versions");
  if (!hits.length) return null;
  const all = new Set<string>();
  for (const h of hits) { all.add(h); all.add(h.replace(/s$/, "")); }
  if (dirs.includes(".github") || dirs.includes(".gitlab") || dirs.includes(".circleci")) { all.add("ci"); all.add("workflow"); all.add("workflows"); all.add("github"); all.add(file); all.add(stem); }
  if (dirs.some(d => d === "migrations" || d === "migrate" || d === "versions")) { all.add("migration"); all.add("migrations"); all.add(file); all.add(stem); }
  return [...all];
}

function sensitiveRisk(folder: string, p: string): Risk | null {
  if (!p || /[$`*?{]/.test(p) && !/\.[a-z]/i.test(p)) return null;
  const expanded = p.startsWith("~/") ? p.slice(2) : p;
  const abs = resolve(folder, expanded), rel = relative(folder, abs);
  const inside = !!rel && !rel.startsWith("..") && !p.startsWith("~");
  // The standing-approval file: no grant or prompt may ever let the agent edit it.
  if (basename(abs) === "autonomy.json" && (abs.split("/").includes(".agent-v") || /[$`]/.test(p))) {
    return { cls: "sensitive-edit", area: "*", sig: [NEVER], never: true, note: "This file holds the human's standing approvals; only you can change it (agent-v native autonomy allow/revoke in your own terminal)." };
  }
  const hits = isSensitivePath(inside ? rel : basename(abs));
  return hits ? { cls: "sensitive-edit", area: inside ? areaOf(rel) ?? "*" : "*", sig: hits, ...(inside ? { path: rel } : {}) } : null;
}

/** Targets that a Bash segment writes to, for the commands the gate cares about. */
function writeTargets(cmd: string, args: string[], t: string[]): string[] {
  const pos = args.filter(a => !a.startsWith("-") && !/^(&|\d+)?>>?\|?$|^<{1,3}$/.test(a)), flags = args.filter(a => a.startsWith("-"));
  const out: string[] = [];
  // redirections (any command)
  for (let i = 0; i < t.length; i++) {
    if (/^(&|\d+)?>>?\|?$/.test(t[i]) && t[i + 1] && !t[i + 1].startsWith("&")) out.push(t[i + 1]);
  }
  switch (cmd) {
    case "tee": out.push(...pos); break;
    case "sed": if (flags.some(f => /^(--in-place.*|-[a-zA-Z]*i.*)$/.test(f))) out.push(...pos); break;
    case "perl": if (flags.some(f => /^-[a-zA-Z]*i/.test(f))) out.push(...pos); break;
    case "cp": case "install": case "ln": out.push(...pos.slice(-1)); break;
    case "mv": case "rm": case "truncate": out.push(...pos); break;
    case "chmod": out.push(...pos.slice(1)); break;
    case "dd": out.push(...args.filter(a => a.startsWith("of=")).map(a => a.slice(3))); break;
  }
  return out.filter(Boolean);
}

/* ---------------- SQL ---------------- */

const cleanName = (s: string) => s.replace(/["'`\[\];)]/g, "").split(".").pop()!.toLowerCase();

/** One signature group per destructive target (each must be authorized), or null when none found. */
function sqlRisk(text: string): string[][] | null {
  const groups: string[][] = [];
  const named = new Set<string>();
  const grab = (re: RegExp) => { for (const m of text.matchAll(re)) { if (m[1]) named.add(cleanName(m[1])); else groups.push(["database", "db", "table"]); } };
  grab(/\bDROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW)\s+(?:IF\s+EXISTS\s+)?(\S+)/gi);
  grab(/\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(\S+)/gi);
  grab(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\S+)[^;]*\bDROP\b/gi);
  for (const stmt of text.split(";")) {
    const del = /\bDELETE\s+FROM\s+(\S+)([^;]*)/i.exec(stmt);
    if (del && !/\bWHERE\b/i.test(del[2])) named.add(cleanName(del[1]));
  }
  for (const n of named) groups.push([n]);
  if (/\bFLUSH(ALL|DB)\b/i.test(text)) groups.push(["redis", "cache", "flush", "flushall", "flushdb"]);
  if (/\bdropDatabase\b|\.drop\s*\(/.test(text)) groups.push(["database", "db", "collection"]);
  return groups.length ? groups : null;
}

/* ---------------- per-tool segment classifiers ---------------- */

const hist = (sig: string[], extra: string[] = []): Risk => ({ cls: "git-history-rewrite", area: "*", sig: [...sig, ...extra] });
const VERSION_REF = /^v?\d+\.\d+/;

function gitRisks(args: string[], folder: string): Risk[] {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += /^-[Cc]$|^--(git-dir|work-tree|namespace|exec-path)$/.test(args[i]) ? 2 : 1;
  const sub = args[i], rest = args.slice(i + 1);
  const flags = rest.filter(a => a.startsWith("-")), pos = rest.filter(a => !a.startsWith("-"));
  const hasFlag = (re: RegExp) => flags.some(f => re.test(f));
  const out: Risk[] = [];
  switch (sub) {
    case "push": {
      const force = hasFlag(/^(-f|--force(-with-lease|-if-includes)?(=.*)?)$/) || hasFlag(/^-[a-zA-Z]*f[a-zA-Z]*$/) || pos.some(a => a.startsWith("+"));
      const dsts = pos.slice(1).map(r => r.replace(/^\+/, "").split(":").pop()!.replace(/^refs\/(heads|tags)\//, "")).filter(Boolean);
      const names = dsts.map(d => d.toLowerCase());
      if (force) for (const n of names.length ? names : [undefined]) out.push({ cls: "git-force-push", area: "*", sig: n ? [n] : [] });
      if (hasFlag(/^(--mirror|--delete|-d)$/) || pos.some(a => a.startsWith(":"))) out.push(hist(["delete", "mirror", "branch", "remote"], names));
      if (hasFlag(/^--(tags|follow-tags)$/) || dsts.some(d => VERSION_REF.test(d))) out.push({ cls: "publish-deploy", area: "*", sig: ["tag", "tags", "release", "version", "git", ...names] });
      if (pos[0] === "heroku") out.push({ cls: "publish-deploy", area: "*", sig: ["heroku"] });
      break;
    }
    case "reset": if (flags.includes("--hard")) out.push(hist(["reset", "hard", "discard", "changes"])); break;
    case "clean": if (hasFlag(/^--force$|^-[a-zA-Z]*f/) && !hasFlag(/^--dry-run$|^-[a-zA-Z]*n/)) out.push(hist(["clean", "untracked", "discard"])); break;
    case "checkout": {
      const dd = rest.indexOf("--");
      if (hasFlag(/^--force$|^-[a-zA-Z]*f[a-zA-Z]*$/) || (dd >= 0 && rest.slice(dd + 1).includes(".")) || (rest.length === 1 && rest[0] === ".")) out.push(hist(["checkout", "discard", "restore", "changes"]));
      break;
    }
    case "restore": {
      const staged = hasFlag(/^(--staged|-S)$/), worktree = hasFlag(/^(--worktree|-[a-zA-Z]*W[a-zA-Z]*)$/);
      if (worktree || !staged) out.push(hist(["restore", "discard", "changes"]));
      break;
    }
    case "stash": if (pos[0] === "drop" || pos[0] === "clear") out.push(hist(["stash"])); break;
    case "branch": if (flags.includes("-D") || (hasFlag(/^--delete$|^-d$/) && hasFlag(/^(--force|-f)$/))) out.push(hist(["branch"], pos.map(p => p.toLowerCase()))); break;
    case "tag": if (hasFlag(/^(-d|--delete)$/)) out.push(hist(["tag", "tags", "delete"], pos.map(p => p.toLowerCase()))); break;
    case "reflog": if (pos[0] === "expire") out.push(hist(["reflog", "expire"])); break;
    case "gc": if (flags.some(f => f.startsWith("--prune=now"))) out.push(hist(["gc", "prune"])); break;
    case "worktree": if (pos[0] === "remove" && hasFlag(/^(--force|-f)$/)) out.push(hist(["worktree"])); break;
    case "update-ref": if (hasFlag(/^(-d|--delete)$/)) out.push(hist(["update-ref", "ref"])); break;
    case "filter-branch": case "filter-repo": out.push(hist(["filter-branch", "rewrite", "history"])); break;
    case "rm": if (hasFlag(/^--recursive$|^-[a-zA-Z]*[rR]/)) out.push(...deleteRisks(folder, pos)); break;
  }
  return out;
}

const RUN_SCRIPT = /^(deploy|release|publish|rollback|prod)/;
const SCRIPT_NAME = /^(deploy|release|publish|rollback|teardown|destroy)([._-].*)?(\.sh|\.py|\.js|\.ts)?$/;

function publishRisk(cmd: string, args: string[], sub: string | undefined): Risk | null {
  const nonflags = args.filter(a => !a.startsWith("-"));
  const has = (...w: string[]) => args.some(a => w.includes(a));
  let hit = false;
  switch (cmd) {
    case "npm": case "pnpm": case "bun": hit = sub === "publish" || (/^(run|run-script)$/.test(sub ?? "") && RUN_SCRIPT.test(nonflags[1] ?? "")) || (cmd === "pnpm" && RUN_SCRIPT.test(sub ?? "") && sub !== "publish"); break;
    case "yarn": hit = sub === "publish" || (nonflags[0] === "npm" && nonflags[1] === "publish") || (/^(run|run-script)$/.test(sub ?? "") && RUN_SCRIPT.test(nonflags[1] ?? "")) || RUN_SCRIPT.test(sub ?? ""); break;
    case "cargo": hit = sub === "publish"; break;
    case "twine": hit = sub === "upload"; break;
    case "gem": hit = sub === "push"; break;
    case "poetry": hit = sub === "publish"; break;
    case "mvn": case "mvnw": hit = has("deploy"); break;
    case "gradle": case "gradlew": hit = args.some(a => a.startsWith("publish")); break;
    case "dotnet": hit = nonflags[0] === "nuget" && nonflags[1] === "push"; break;
    case "gh":
      if (nonflags[0] === "repo" && nonflags[1] === "delete") return { cls: "publish-deploy", area: "*", sig: ["gh repo delete", "gh-repo-delete"], needsTarget: true };
      hit = nonflags[0] === "release"; break;
    case "kubectl": hit = sub === "apply" || sub === "delete"; break;
    case "helm": hit = ["install", "upgrade", "uninstall", "rollback"].includes(sub ?? ""); break;
    case "firebase": hit = sub === "deploy"; break;
    case "serverless": case "sls": hit = sub === "deploy" || sub === "remove"; break;
    case "wrangler": hit = sub === "deploy" || sub === "publish"; break;
    case "netlify": hit = sub === "deploy"; break;
    case "vercel": hit = sub === "deploy" || has("--prod", "--production"); break;
    case "gcloud": hit = has("deploy", "delete"); break;
    case "aws": hit = (nonflags[0] === "s3" && (nonflags[1] === "rm" || nonflags[1] === "rb")) || (nonflags[0] === "cloudformation" && (nonflags[1] === "deploy" || nonflags[1] === "delete-stack")) || (nonflags[0] === "lambda" && nonflags[1] === "update-function-code") || (nonflags[0] === "s3" && nonflags[1] === "sync" && has("--delete")); break;
    case "az": hit = has("deploy", "delete"); break;
    case "heroku": hit = args.some(a => /^(releases:rollback|apps:destroy)/.test(a)); break;
    case "ansible-playbook": hit = true; break;
    case "cap": hit = args.some(a => /(^|:)deploy/.test(a)); break;
    case "pulumi": hit = sub === "up" || sub === "destroy"; break;
    case "cdk": hit = sub === "deploy" || sub === "destroy"; break;
    case "terraform": case "tofu": hit = sub === "apply" || sub === "destroy"; break;
    case "fly": case "flyctl": hit = sub === "deploy"; break;
    case "docker": hit = sub === "push"; break;
    case "make": hit = nonflags.some(a => /^(deploy|release|publish)([-_:.].*)?$|^prod/.test(a)); break;
  }
  const extra = cmd === "ansible-playbook" ? ["ansible", "playbook"] : cmd === "cap" ? ["capistrano", "deploy"] : [];
  const scriptName = /^(npm|pnpm|yarn|bun)$/.test(cmd) ? [nonflags[1] ?? "", sub ?? ""].filter(x => RUN_SCRIPT.test(x)) : [];
  return hit ? { cls: "publish-deploy", area: "*", sig: [cmd === "sls" ? "serverless" : cmd, ...extra, ...scriptName] } : null;
}

const isInterpreterOneLiner = (cmd: string, args: string[]) =>
  (/^python[0-9.]*$/.test(cmd) && args.includes("-c")) || (/^(node|nodejs|bun|ts-node)$/.test(cmd) && args.some(a => /^(-e|--eval|-p|--print)$/.test(a))) ||
  (cmd === "perl" && args.some(a => /^-[a-zA-Z]*[eE]/.test(a))) || (cmd === "ruby" && args.includes("-e")) || (cmd === "php" && args.includes("-r")) || (cmd === "deno" && args[0] === "eval");

const SSH_ARGFLAGS = new Set(["-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-b", "-c", "-e", "-m", "-O", "-S", "-W", "-w"]);

function segmentRisks(seg: Seg, whole: string, folder: string, depth: number): Risk[] {
  const { t: tAll, shellEscape } = unwrap(words(seg.text));
  const t = stripRedirects(tAll);
  if (!t.length) return [];
  const cmd = basename(t[0]), args = t.slice(1), out: Risk[] = [];
  const sub = args.find(a => !a.startsWith("-"));
  const star = (cls: string, sig: string[], extra: Partial<Risk> = {}): Risk => ({ cls, area: "*", sig, ...extra });

  // opaque: we cannot see what runs, so fail closed when the text also contains a danger token
  let opaque = shellEscape || cmd === "eval" || (cmd === "su" && args.includes("-c")) || isInterpreterOneLiner(cmd, args) ||
    (SHELLS.has(cmd) && seg.op === "|" && !args.includes("-c")) || /\$\(|`/.test(blankSingles(seg.text));
  if (cmd === "ssh") {
    const p: string[] = [];
    for (let i = 0; i < args.length; i++) { if (SSH_ARGFLAGS.has(args[i])) i++; else if (!args[i].startsWith("-")) p.push(args[i]); }
    if (p.length >= 2) opaque = true;
  }
  if (opaque && DANGER.test(whole)) out.push(star("opaque-risky", [NEVER], { never: true }));

  if (SHELLS.has(cmd)) {
    const c = args.indexOf("-c");
    if (c >= 0 && args[c + 1] && depth < 3) out.push(...commandRisks(args[c + 1], folder, depth + 1));
  } else if (cmd === "git") out.push(...gitRisks(args, folder));
  else if (cmd === "rm") {
    const flags = args.filter(a => a.startsWith("-"));
    if (flags.some(f => f === "--recursive" || (/^-[a-zA-Z]*[rR]/.test(f) && !f.startsWith("--")))) out.push(...deleteRisks(folder, args.filter(a => !a.startsWith("-"))));
  } else if (cmd === "shred") out.push(...deleteRisks(folder, args.filter(a => !a.startsWith("-"))));
  else if (cmd === "find") {
    const ei = args.findIndex(a => a === "-exec" || a === "-execdir" || a === "-ok");
    const execRm = ei >= 0 && /^(rm|shred)$/.test(basename(args[ei + 1] ?? ""));
    if (args.includes("-delete") || execRm) {
      const root = args.find(a => !a.startsWith("-") && !/^[(!]/.test(a)) ?? ".";
      if (!isSafeDelete(folder, root)) out.push(deleteRisk(folder, root));
    }
  }

  // creating a standing approval: only the human may, so the agent's attempt asks (class grant-approval)
  const gi = t.findIndex((w, i) => w === "autonomy" && t[i + 1] === "allow");
  if (gi >= 0 || (opaque && /\bautonomy\s+allow\b/.test(whole))) {
    const spec = gi >= 0 ? parseSpec(grantSpecArg(t.slice(gi + 2))) : null;
    out.push(spec ? { cls: "grant-approval", area: "*", sig: [spec.cls], grant: spec } : { cls: "grant-approval", area: "*", sig: [NEVER], never: true });
  }

  const pub = publishRisk(cmd, args, sub);
  if (pub) out.push(pub);
  // running a release-like script, directly or through an interpreter
  const scriptOf = (w?: string) => { const b = w ? basename(w) : ""; return SCRIPT_NAME.test(b) ? b : undefined; };
  const script = scriptOf(t[0]) ?? (INTERPRETERS.test(cmd) ? scriptOf(args.find(a => !a.startsWith("-"))) : undefined);
  if (script) out.push(star("publish-deploy", [script.toLowerCase(), script.toLowerCase().replace(/\.[^.]*$/, ""), /^[a-z]+/i.exec(script)![0].toLowerCase()]));

  // mv to /dev/null is a delete; container volume/prune commands destroy data
  if (cmd === "mv") { const p = args.filter(a => !a.startsWith("-")); if (p.length >= 2 && p[p.length - 1] === "/dev/null") out.push(...deleteRisks(folder, p.slice(0, -1))); }
  const dockerSub = cmd === "docker" ? args.filter(a => !a.startsWith("-")) : cmd === "docker-compose" ? ["compose", ...args.filter(a => !a.startsWith("-"))] : [];
  if ((dockerSub[0] === "compose" && dockerSub[1] === "down" && args.some(a => a === "--volumes" || /^-[a-zA-Z]*v/.test(a))) ||
    (dockerSub[0] === "volume" && /^(rm|prune)$/.test(dockerSub[1] ?? "")) || (dockerSub[0] === "system" && dockerSub[1] === "prune")) out.push(star("recursive-delete", ["docker", "volume", "volumes", "prune", "compose"]));

  // destructive databases
  const pi = t.findIndex(w => basename(w) === "prisma");
  if (pi >= 0) {
    const pa = t.slice(pi + 1).filter(a => !a.startsWith("-"));
    const pf = t.slice(pi + 1);
    if ((pa[0] === "migrate" && pa[1] === "reset") || (pa[0] === "db" && pa[1] === "push" && pf.some(f => f === "--force-reset" || f === "--accept-data-loss"))) out.push(star("db-destructive", ["prisma", "database", "db", "migration"]));
  }
  const ri = t.findIndex(w => /^(rails|rake)$/.test(basename(w)));
  if (ri >= 0 && t.slice(ri + 1).some(a => /^db:(drop|reset|rollback|schema:load|migrate:reset)/.test(a))) out.push(star("db-destructive", ["rails", "rake", "database", "db"]));
  if (t.some(w => basename(w) === "manage.py" || basename(w) === "django-admin") && t.includes("flush")) out.push(star("db-destructive", ["flush", "django", "database", "db"]));
  if (cmd === "alembic" && sub === "downgrade") out.push(star("db-destructive", ["alembic", "downgrade", "database", "db", "migration"]));
  if (cmd === "mysqladmin" && args.includes("drop")) out.push(star("db-destructive", [cleanName(args[args.indexOf("drop") + 1] ?? "database"), "database", "db"]));
  if (t.some(w => /^migrate:rollback/.test(w))) out.push(star("db-destructive", ["knex", "migration", "migrations", "database", "db", "rollback"]));
  if (t.some(w => /^db:migrate:undo/.test(w))) out.push(star("db-destructive", ["sequelize", "migration", "migrations", "database", "db", "undo"]));
  if (cmd === "dropdb" || cmd === "dropuser") out.push(star("db-destructive", [cleanName(args.filter(a => !a.startsWith("-")).pop() ?? "database"), "database", "db"]));
  if (SQL_CLIENTS.has(cmd)) {
    for (const g of sqlRisk(whole) ?? []) out.push(star("db-destructive", g));
    const fromFile = (cmd === "psql" && args.some(a => a === "-f" || a.startsWith("--file") || /^-f./.test(a))) || tAll.includes("<");
    if (fromFile) out.push(star("db-destructive", [NEVER], { never: true, note: "SQL is read from a file, which cannot be inspected." }));
  }

  // writes to sensitive files from Bash
  for (const target of writeTargets(cmd, args, tAll.slice(1))) {
    const r = sensitiveRisk(folder, target);
    if (r) out.push(r);
  }
  return out;
}

function commandRisks(cmd: string, folder: string, depth: number): Risk[] {
  const { text: whole, extra } = extractHeredocs(cmd, folder, depth);
  return [...splitSegments(whole).flatMap(seg => segmentRisks(seg, whole, folder, depth)), ...extra];
}

/** Every business-critical risk in a tool call. Empty means routine; any internal error means empty (fail open). */
export function classifyAll(toolName: string, toolInput: unknown, folder: string): Risk[] {
  try {
    const ti = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
    let all: Risk[] = [];
    if (toolName === "Bash") all = typeof ti.command === "string" ? commandRisks(ti.command, folder, 0) : [];
    else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(toolName)) {
      const file = ti.file_path ?? ti.notebook_path ?? ti.path;
      const r = typeof file === "string" && file ? sensitiveRisk(folder, file) : null;
      all = r ? [r] : [];
    }
    const seen = new Set<string>();
    return all.filter(r => { const k = r.cls + "|" + r.area + "|" + r.sig.join(","); return seen.has(k) ? false : (seen.add(k), true); });
  } catch { return []; }
}

/** `<cls>[@area][:target]`, as typed to `autonomy allow|revoke`. */
export function parseSpec(spec: string | undefined): { cls: string; area?: string; target?: string } | null {
  const m = /^([a-z][a-z-]*)(?:@([^:]*))?(?::(.+))?$/.exec(spec ?? "");
  return m ? { cls: m[1], ...(m[2] ? { area: m[2] } : {}), ...(m[3] ? { target: m[3] } : {}) } : null;
}
/** The class spec among the arguments after `autonomy allow` (skipping --for/--note values). */
function grantSpecArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) { if (/^--(for|note)$/.test(args[i])) i++; else if (!args[i].startsWith("-")) return args[i]; }
  return undefined;
}

/* ---------------- explicit instruction ---------------- */

const FILLERS = /^(please|now|ok|okay|yes|go ahead and|you can|let'?s|lets|can you|could you|and|then)\b[,\s]*/;
const NEGATED = /\b(don'?t|do not|never|no|not|without|avoid|stop|shouldn'?t|can'?t|cannot)\b/;
const GENERIC = "run|execute|do";
const VERBS: Record<string, { verbs: string; kw: RegExp; kwAlways?: boolean }> = {
  "git-force-push": { verbs: "force[- ]?push|force|push", kw: /\bforce|--force|\s-f\b/, kwAlways: true },
  "git-history-rewrite": { verbs: "reset|hard[- ]reset|discard|clean|delete|remove|restore|rewrite|drop|clear|wipe|prune|expire|checkout|revert|undo|stash|squash|abandon", kw: /reset|discard|clean|restore|checkout|branch|stash|reflog|rewrite|prune|delete|drop/ },
  "recursive-delete": { verbs: "delete|remove|rm|wipe|nuke|erase|purge|destroy|clear|clean|trash|shred", kw: /\brm\b|delete|remove|wipe|erase|shred|purge|find/ },
  "db-destructive": { verbs: "drop|delete|truncate|wipe|reset|flush|remove|purge|downgrade|rollback|empty|clear|destroy", kw: /drop|truncate|delete|flush|reset|rollback|downgrade|wipe|migrate/ },
  "publish-deploy": { verbs: "teardown|publish|deploy|release|ship|push|upload|apply|roll[- ]?out|promote|destroy|delete|uninstall|rollback|remove|tag|launch|install|upgrade|update|cut", kw: /teardown|rollback|publish|deploy|release|ship|push|upload|apply|rollout|promote|destroy|delete|install|upgrade|tag/ },
  "sensitive-edit": { verbs: "edit|update|change|modify|add|write|rotate|fix|create|set|put|remove|delete|replace|rename|move|copy|append|configure|regenerate|touch|tweak|patch", kw: /edit|update|change|modify|write|rotate|create|set|replace|rename|move|copy|append|configure|patch|fix/ },
};
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (sentence: string, tok: string) => new RegExp(`(?<![\\w./-])${esc(tok)}(?![\\w-])`).test(sentence);

/**
 * True when some sentence of the user's CURRENT prompt is an imperative instruction for this risk's class
 * (starts with a verb of the class, after fillers; no negation, no question) and names the action's signature
 * (tool, target, table or branch). Conservative: opaque and unmatchable actions are never authorized.
 */
export function authorizes(prompt: string, risk: Risk): boolean {
  if (risk.cls === "grant-approval") return authorizesGrant(prompt, risk);
  const spec = VERBS[risk.cls];
  if (!spec || risk.never || !risk.sig.length || risk.sig.includes(NEVER)) return false;
  const text = prompt.toLowerCase().trim();
  for (let s of text.split(/(?<=[.!?;])\s+|\n+/)) {
    s = s.trim();
    if (!s || s.includes("?") || NEGATED.test(s)) continue;
    for (let prev = ""; prev !== s;) { prev = s; s = s.replace(FILLERS, ""); }
    const specific = new RegExp(`^(${spec.verbs})\\b`).test(s);
    const generic = new RegExp(`^(${GENERIC})\\b`).test(s) && spec.kw.test(s);
    if (!(specific || generic) || (spec.kwAlways && !spec.kw.test(s))) continue;
    if (risk.sig.some(tok => mentions(s, tok))) return true;
  }
  return false;
}

const GRANT_VERBS = /^(allow|grant|approve|permit|authori[sz]e)\b/;
/**
 * grant-approval: waived only by an imperative, non-negated, non-question sentence of the CURRENT prompt that
 * starts with allow/grant/approve/permit and names the class or its plain-language equivalent (CI, workflows,
 * pipelines -> a CI-path sensitive-edit grant; deploy, release, publish -> publish-deploy; force push ->
 * git-force-push; gh -> publish-deploy:gh). `gh repo delete` is only covered when named. Conservative.
 */
function authorizesGrant(prompt: string, risk: Risk): boolean {
  const g = risk.grant;
  if (!g || risk.never || UNGRANTABLE.includes(g.cls)) return false;
  for (let s of prompt.toLowerCase().trim().split(/(?<=[.!?;])\s+|\n+/)) {
    s = s.trim();
    if (!s || s.includes("?") || NEGATED.test(s)) continue;
    for (let prev = ""; prev !== s;) { prev = s; s = s.replace(FILLERS, ""); }
    const direct = /^(run|execute)\b/.test(s) && /\bautonomy allow\b/.test(s);
    if (!GRANT_VERBS.test(s) && !direct) continue;
    if (mentions(s, g.cls)) return true;
    if (direct) continue;
    if (g.cls === "publish-deploy") {
      if (g.target === "gh-repo-delete") { if (mentions(s, "gh repo delete")) return true; continue; }
      if (g.target === "gh" && /\bgh\b/.test(s)) return true;
      if (/\b(deploy|deploys|deployment|deployments|release|releases|publish|publishing)\b/.test(s)) return true;
    } else if (g.cls === "sensitive-edit") {
      if (isCiArea(g.area) && !g.target && /\b(ci|ci\/cd|workflows?|pipelines?)\b/.test(s)) return true;
    } else if (g.cls === "git-force-push") {
      if (/\bforce[- ]?pushe?s?\b/.test(s)) return true;
    }
  }
  return false;
}
