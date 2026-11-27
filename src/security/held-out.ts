// Held-out evaluation material: evaluation packs, hidden tests, mutant catalogues, reviewer-benchmark cases, judge
// sets and the documents that describe them. They must be UNREADABLE to workers and learners and never an input to
// learning, not merely kept out of version control.
//
// Where held-out material lives is machine configuration, never source code:
//   - SUPERVISOR_HELD_OUT                 colon-separated absolute paths, each a held-out root;
//   - the held-out configuration file     $AGENT_V_HELD_OUT_CONFIG (or the legacy $SUPERVISOR_HELD_OUT_CONFIG); by default
//       ~/.config/agent-v/held-out.json AND, when present, the legacy ~/.config/engineering-supervisor/held-out.json
//       (both are read and combined, so renaming can never drop a protected root):
//       { "roots": ["/abs/path", ...],
//         "bases": [{ "path": "/abs/dir", "workingRepositories": ["name", ...] }] }
//     A BASE holds held-out material as its entries: every entry is a held-out root EXCEPT the named working
//     repositories evaluation tasks run in (which contain no hidden test or answer). A new entry is held out by
//     default.
//
// Fail closed, everywhere:
//   - a base that cannot be listed is held out as a whole;
//   - a configuration file that exists but cannot be read or parsed makes every check THROW (nothing proceeds on a
//     guess); a missing file simply means "nothing configured";
//   - roots are denied whether or not they exist yet.
//
// Defence in depth, three layers:
//   1. location   held-out material lives outside the Supervisor tree, under configured roots or bases;
//   2. jail       every held-out root is an ALWAYS-denied read in the worker sandbox, even inside a readable path
//                 (sandbox.ts standardReadDenials; later seatbelt rules take precedence);
//   3. refusal    a project repository, a worker repository or a Supervisor home that is inside a held-out root or
//                 contains one is refused, so a held-out file can never become "the repository" a worker reads, or
//                 journal/memory input that learning reads.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export class HeldOutRefused extends Error {}
export class HeldOutConfigInvalid extends Error {}

/**
 * Canonical form of a path that may not exist yet: the longest existing ancestor is resolved (symlinks such as macOS
 * /tmp → /private/tmp), then the missing tail is appended. Comparing an unresolved path against a resolved root would
 * miss an overlap, which must never happen (fail closed).
 */
const real = (p: string): string => {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync(cur), ...tail.reverse()); } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(basename(cur));
      cur = parent;
    }
  }
};

const explicitConfig = () => process.env.AGENT_V_HELD_OUT_CONFIG || process.env.SUPERVISOR_HELD_OUT_CONFIG || undefined;
/** Every held-out configuration file that applies (an explicit one, or the current and the legacy default). */
export const heldOutConfigFiles = (): string[] => {
  const e = explicitConfig();
  return e ? [e] : [join(homedir(), ".config", "agent-v", "held-out.json"), join(homedir(), ".config", "engineering-supervisor", "held-out.json")];
};
export const heldOutConfigFile = (): string => heldOutConfigFiles()[0];

interface HeldOutConfig { roots?: string[]; bases?: { path: string; workingRepositories?: string[] }[] }

function readConfig(): HeldOutConfig {
  const all = heldOutConfigFiles().filter((f) => existsSync(f)).map(readConfigFile);
  return { roots: all.flatMap((c) => c.roots ?? []), bases: all.flatMap((c) => c.bases ?? []) };
}

function readConfigFile(f: string): HeldOutConfig {
  let c: HeldOutConfig;
  try { c = JSON.parse(readFileSync(f, "utf8")) as HeldOutConfig; } catch (e) { throw new HeldOutConfigInvalid(`held-out configuration ${f} is unreadable (${(e as Error).message}); refusing to proceed (fail closed)`); }
  const bad = [...(c.roots ?? []), ...(c.bases ?? []).map((b) => b?.path)].filter((p) => typeof p !== "string" || !isAbsolute(p));
  if (bad.length || (c.roots !== undefined && !Array.isArray(c.roots)) || (c.bases !== undefined && !Array.isArray(c.bases))) throw new HeldOutConfigInvalid(`held-out configuration ${f} is malformed (paths must be absolute); refusing to proceed (fail closed)`);
  return c;
}

export function heldOutRoots(): string[] {
  const env = [process.env.AGENT_V_HELD_OUT ?? "", process.env.SUPERVISOR_HELD_OUT ?? ""].join(":").split(":").map((s) => s.trim()).filter(Boolean);
  const c = readConfig();
  const fromBases = (c.bases ?? []).flatMap((b) => {
    const keep = b.workingRepositories ?? [];
    try { return readdirSync(b.path).filter((n) => !keep.includes(n)).map((n) => join(b.path, n)); } catch { return [b.path]; }
  });
  return [...env, ...(c.roots ?? []), ...fromBases].map(real).filter((p, i, a) => a.indexOf(p) === i);
}

const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** The held-out root `path` overlaps (is inside, or contains), if any. */
export function heldOutOverlap(path: string): string | undefined {
  const p = real(path);
  return heldOutRoots().find((r) => inside(p, r) || inside(r, p));
}

export function assertNotHeldOut(path: string, what: string): void {
  const r = heldOutOverlap(path);
  if (r) throw new HeldOutRefused(`${what} ${path} overlaps held-out evaluation material (${r}); refused: held-out material is never a repository, a worker input or a learning input`);
}
