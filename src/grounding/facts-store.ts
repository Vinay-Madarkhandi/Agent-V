// Persistence of discovered repository facts: the full record lives in the task's evidence directory,
// the journal holds its identity and digest. A record whose digest does not match is never used.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../util/fs.ts";
import type { FactsRecord } from "../state.ts";
import { discoverFacts, factsDigest, type RepoFacts } from "./repo-facts.ts";

export async function discoverAndStore(taskDir: string, repo: string, baseHead: string, o: { query: string; testGlobs: string[] }): Promise<{ record: FactsRecord; facts: RepoFacts }> {
  const facts = await discoverFacts(repo, baseHead, o);
  const file = join(taskDir, "evidence", "facts", `${baseHead.slice(0, 16)}.json`);
  atomicWrite(file, JSON.stringify(facts, null, 1));
  return { facts, record: { identity: baseHead, file, digest: factsDigest(facts), factCount: facts.facts.length, metrics: facts.metrics } };
}

/** Load the facts a task journaled; undefined if missing or tampered with (digest mismatch). */
export function loadFacts(r: FactsRecord | undefined): RepoFacts | undefined {
  if (!r || !existsSync(r.file)) return undefined;
  try {
    const f = JSON.parse(readFileSync(r.file, "utf8")) as RepoFacts;
    return factsDigest(f) === r.digest && f.identity.baseHead === r.identity ? f : undefined;
  } catch { return undefined; }
}
