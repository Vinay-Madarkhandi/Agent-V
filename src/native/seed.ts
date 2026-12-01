import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findSecret } from "../util/misc.ts";
import type { FolderMemory } from "./memory.ts";
import type { Entry, ProposalOptions } from "./model.ts";

export interface SeedResult {
  seeded: Entry[];
  skipped: number;
}

function safeRead(path: string, maxBytes = 16384): string | undefined {
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  return readFileSync(path, "utf8").slice(0, maxBytes);
}

function firstSummaryLine(markdown: string): string | undefined {
  const lines = markdown.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#") && !l.startsWith("<!--") && !l.startsWith("<"));
  return lines[0]?.slice(0, 300);
}

/**
 * Build an initial memory seed from existing folder precedent (manifests, docs, agent guides, recent git history).
 * Strictly filters credential-like strings and stays idempotent via stable seed keys.
 */
export function seedFolder(memory: FolderMemory): SeedResult {
  const items: { text: string; evidence: string; options: ProposalOptions }[] = [];
  let skipped = 0;

  const tryAdd = (text: string, evidence: string, options: ProposalOptions) => {
    const clean = text.trim();
    if (!clean) return;
    if (findSecret(clean) || findSecret(evidence)) { skipped++; return; }
    items.push({ text: clean.slice(0, 3500), evidence, options });
  };

  const pkgRaw = safeRead(join(memory.folder, "package.json"));
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { name?: string; description?: string; scripts?: Record<string, string> };
      const desc = [pkg.name ? `Node/JS project "${pkg.name}"` : "Node/JS project", pkg.description].filter(Boolean).join(": ");
      tryAdd(desc, "seed:package.json", { kind: "semantic", key: "seed:project", tags: ["seed", "stack"] });
      if (pkg.scripts && Object.keys(pkg.scripts).length) {
        const scriptNames = Object.keys(pkg.scripts).slice(0, 10).map(k => `${k}: ${pkg.scripts![k]}`).join(" | ");
        tryAdd(`Project npm scripts: ${scriptNames}`, "seed:package.json", { kind: "procedural", key: "seed:commands", tags: ["seed", "commands"] });
      }
    } catch { /* ignore invalid package.json */ }
  }

  for (const [file, label] of [["pyproject.toml", "Python"], ["Cargo.toml", "Rust"], ["go.mod", "Go"], ["pom.xml", "Java/Maven"]] as const) {
    const content = safeRead(join(memory.folder, file), 2048);
    if (content) tryAdd(`Detected ${label} project configuration (${file}).`, `seed:${file}`, { kind: "semantic", key: `seed:stack:${file}`, tags: ["seed", "stack"] });
  }

  const tsRaw = safeRead(join(memory.folder, "tsconfig.json"), 4096);
  if (tsRaw) {
    try {
      const ts = JSON.parse(tsRaw) as { compilerOptions?: Record<string, unknown> };
      const flags = ["strict", "erasableSyntaxOnly", "noEmit", "verbatimModuleSyntax"].filter(k => ts.compilerOptions?.[k] === true);
      if (flags.length) tryAdd(`TypeScript compiler flags enabled: ${flags.join(", ")}.`, "seed:tsconfig.json", { kind: "procedural", key: "seed:typescript", tags: ["seed", "typescript"] });
    } catch { /* ignore JSONC/comments */ }
  }

  for (const guide of ["AGENTS.md", "CLAUDE.md", ".cursorrules"]) {
    const raw = safeRead(join(memory.folder, guide), 8192);
    if (!raw) continue;
    const summary = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 8).join(" ").slice(0, 500);
    if (summary) tryAdd(`Workspace guide (${guide}): ${summary}`, `seed:${guide}`, { kind: "procedural", key: `seed:guide:${guide.toLowerCase()}`, tags: ["seed", "conventions"], priority: "important" });
  }

  const readme = safeRead(join(memory.folder, "README.md"), 6144);
  if (readme) {
    const summary = firstSummaryLine(readme);
    if (summary) tryAdd(`Project overview: ${summary}`, "seed:README.md", { kind: "semantic", key: "seed:readme", tags: ["seed", "overview"] });
  }

  if (existsSync(join(memory.folder, ".git"))) {
    const git = spawnSync("git", ["-C", memory.folder, "log", "-n", "5", "--oneline"], { encoding: "utf8", timeout: 3000 });
    if (git.status === 0 && git.stdout.trim()) {
      const commits = git.stdout.trim().split(/\r?\n/).slice(0, 5).join("; ");
      tryAdd(`Recent repository history: ${commits}`, "seed:git-log", { kind: "episodic", key: "seed:recent-commits", tags: ["seed", "history"] });
    }
  }

  const seeded: Entry[] = [];
  for (const item of items) {
    try { seeded.push(memory.propose(item.text, item.evidence, item.options)); }
    catch { skipped++; }
  }
  return { seeded, skipped };
}
