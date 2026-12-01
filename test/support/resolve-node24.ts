// The suite spawns TypeScript entry points (Node 24 type stripping) and the `agent-v native` launcher.
// vitest itself may run on an older default Node, where `process.execPath` cannot load .ts files and every
// launcher call would cold-resolve Node 24 through `npm exec` (~15s each). Tests therefore use one resolved
// Node 24 and one pre-warmed XDG_CACHE_HOME, both prepared once by test/support/global-setup.ts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const PINNED_NODE = "24.16.0";

const majorOf = (bin: string) => {
  const r = spawnSync(bin, ["-v"], { encoding: "utf8" });
  return Number((r.stdout ?? "").trim().replace(/^v/, "").split(".")[0]);
};
const usable = (bin: string | undefined): bin is string => !!bin && existsSync(bin) && majorOf(bin) >= 24;

export function resolveNode24(): string {
  const cacheFile = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agent-v", `node-${PINNED_NODE}.path`);
  const candidates = [
    process.env.AGENT_V_TEST_NODE24,
    process.execPath,
    process.env.AGENT_V_NODE24,
    existsSync(cacheFile) ? readFileSync(cacheFile, "utf8").split("\n")[0] : undefined,
  ];
  for (const candidate of candidates) if (usable(candidate)) return candidate;
  const npm = spawnSync("npm", ["exec", "--quiet", "--yes", `--package=node@${PINNED_NODE}`, "--", "node", "-e", "process.stdout.write(process.execPath)"], { encoding: "utf8" });
  if (usable(npm.stdout.trim())) return npm.stdout.trim();
  throw new Error(`These tests need Node.js 24+ (found ${process.version}); set AGENT_V_NODE24 or make npm able to fetch node@${PINNED_NODE}`);
}

/** A cache directory whose agent-v/node-<pinned>.path already points at `node`, so launcher calls never cold-resolve. */
export function warmCacheHome(node: string): string {
  const home = mkdtempSync(join(tmpdir(), "av-test-cache-"));
  mkdirSync(join(home, "agent-v"), { recursive: true });
  writeFileSync(join(home, "agent-v", `node-${PINNED_NODE}.path`), node + "\n");
  return home;
}
