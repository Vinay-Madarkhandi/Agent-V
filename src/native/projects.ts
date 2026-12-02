import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWrite } from "../util/fs.ts";
import { findSecret } from "../util/misc.ts";

export interface WorkspaceProject { name: string; path: string; vcs: "git" | "none"; remote?: string; kind?: string }

const MANIFESTS: Array<[RegExp, string]> = [
  [/^package\.json$/, "node"], [/^pyproject\.toml$/, "python"], [/^go\.mod$/, "go"], [/^Cargo\.toml$/, "rust"],
  [/^pom\.xml$/, "java"], [/^build\.gradle(\.kts)?$/, "java"], [/^composer\.json$/, "php"], [/^Gemfile$/, "ruby"],
];
const SKIP = new Set(["node_modules", "vendor", "dist", "build", "target", ".venv"]);
const MAX_PROJECTS = 20, MAX_DEPTH = 2;

const read = (file: string): string | undefined => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };

/** Reduce a git remote URL to host/path with no credentials, query or fragment; undefined when anything looks secret. */
function cleanRemote(url: string): string | undefined {
  const raw = url.trim();
  if (!raw) return undefined;
  let u: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try { const p = new URL(raw); u = p.host + p.pathname; }
    catch { u = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^.*@/, "").replace(/[?#].*$/, ""); } // unparsable: userinfo ends at the LAST @
  } else {
    const slash = raw.indexOf("/");
    const head = slash < 0 ? raw : raw.slice(0, slash);
    const at = head.lastIndexOf("@");
    u = (at >= 0 ? raw.slice(at + 1) : raw).replace(/[?#].*$/, "").replace(/^([^:/]+):(?!\d+\/)/, "$1/");
  }
  u = u.replace(/\.git\/?$/, "").replace(/\/+$/, "");
  if (!u || findSecret(u) || /[\s]/.test(u)) return undefined;
  return u.slice(0, 120);
}

function gitConfigPath(dir: string): string | undefined {
  const g = join(dir, ".git");
  try {
    const st = statSync(g);
    if (st.isDirectory()) return join(g, "config");
    const m = /^gitdir:\s*(.+)$/m.exec(read(g) ?? "");
    if (!m) return undefined;
    const gitdir = resolve(dir, m[1].trim());
    const common = read(join(gitdir, "commondir"))?.trim();
    return join(common ? resolve(gitdir, common) : gitdir, "config");
  } catch { return undefined; }
}

function originOf(dir: string): string | undefined {
  const cfg = gitConfigPath(dir);
  const text = cfg && read(cfg);
  if (!text) return undefined;
  let inOrigin = false;
  for (const line of text.split(/\r?\n/)) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) { inOrigin = /^remote\s+"origin"$/.test(sec[1].trim()); continue; }
    const m = inOrigin && /^\s*url\s*=\s*(.+)$/.exec(line);
    if (m) return cleanRemote(m[1]);
  }
  return undefined;
}

function describe(dir: string, rel: string): { project: WorkspaceProject; manifest: boolean } {
  let kind: string | undefined, manifest = false, entries: string[] = [];
  try { entries = readdirSync(dir); } catch { /* unreadable */ }
  for (const e of entries) {
    const hit = MANIFESTS.find(([re]) => re.test(e));
    if (hit) { manifest = true; kind ??= hit[1]; }
  }
  // Prefer the node manifest name when present.
  let name = rel === "." ? dir.split("/").filter(Boolean).pop() ?? "." : rel.split("/").pop()!;
  if (entries.includes("package.json")) {
    try {
      const n = JSON.parse(read(join(dir, "package.json")) ?? "{}")?.name;
      if (typeof n === "string" && n.trim() && !findSecret(n)) name = n.trim().slice(0, 80);
    } catch { /* ignore */ }
  }
  const git = existsSync(join(dir, ".git"));
  const remote = git ? originOf(dir) : undefined;
  return { manifest, project: { name, path: rel, vcs: git ? "git" : "none", ...(remote ? { remote } : {}), ...(kind ? { kind } : {}) } };
}

export function detectProjects(folder: string): WorkspaceProject[] {
  const out: WorkspaceProject[] = [];
  try {
    out.push(describe(folder, ".").project);
    const walk = (dir: string, rel: string, depth: number) => {
      let entries: import("node:fs").Dirent[];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (out.length >= MAX_PROJECTS) return;
        if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name)) continue;
        const abs = join(dir, e.name), r = rel === "." ? e.name : `${rel}/${e.name}`;
        const { project, manifest } = describe(abs, r);
        const isProject = project.vcs === "git" || manifest;
        if (isProject) out.push(project);
        if (depth < MAX_DEPTH) walk(abs, r, depth + 1);
      }
    };
    walk(folder, ".", 1);
  } catch { /* never throw */ }
  return out.slice(0, MAX_PROJECTS);
}

/** Cached detection in <storeDir>/workspace.json; refreshed when older than maxAgeMs. */
export function loadWorkspace(folder: string, storeDir: string, maxAgeMs = 3600_000): WorkspaceProject[] {
  const file = join(storeDir, "workspace.json");
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c && typeof c.at === "number" && Array.isArray(c.projects) && Date.now() - c.at < maxAgeMs && Date.now() >= c.at) return c.projects;
  } catch { /* stale or missing */ }
  const projects = detectProjects(folder);
  try {
    if (existsSync(storeDir)) atomicWrite(file, JSON.stringify({ at: Date.now(), projects }) + "\n");
  } catch { /* cache is optional */ }
  return projects;
}

/** Longest path-prefix match; the root project only when no nested project matches. */
export function projectOf(projects: WorkspaceProject[], relPath: string): WorkspaceProject | undefined {
  const rel = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  let best: WorkspaceProject | undefined;
  for (const p of projects) {
    if (p.path === ".") continue;
    if ((rel === p.path || rel.startsWith(p.path + "/")) && (!best || p.path.length > best.path.length)) best = p;
  }
  return best ?? projects.find(p => p.path === ".");
}

const describeOne = (p: WorkspaceProject) => {
  const bits = [p.kind, p.vcs === "git" ? (p.remote ? `git: ${p.remote}` : "git") : undefined].filter(Boolean);
  return `${p.name}${bits.length ? ` (${bits.join(", ")})` : ""} at ${p.path === "." ? "./" : p.path + "/"}`;
};

export function formatWorkspace(projects: WorkspaceProject[]): string {
  const nested = projects.filter(p => p.path !== ".");
  const root = projects.find(p => p.path === ".");
  if (!nested.length && !(root && (root.vcs === "git" || root.remote))) return "";
  const list = nested.length ? projects : [root!];
  return `Workspace: ${list.length} project${list.length === 1 ? "" : "s"} — ${list.map(describeOne).join(", ")}`;
}
