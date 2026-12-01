// See resolve-node24.ts: tests spawn one resolved Node 24 with one pre-warmed launcher cache.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { resolveNode24, warmCacheHome } from "./resolve-node24.ts";

// Set once by test/support/global-setup.ts; computed here only when a file runs outside that setup.
/** Node 24 for spawned children. */
export const NODE24 = resolveNode24();
/** Shared pre-warmed XDG_CACHE_HOME for launcher invocations. */
export const WARM_CACHE_HOME = process.env.AGENT_V_TEST_CACHE && existsSync(process.env.AGENT_V_TEST_CACHE)
  ? process.env.AGENT_V_TEST_CACHE
  : warmCacheHome(NODE24);
export const NODE24_DIR = dirname(NODE24);
