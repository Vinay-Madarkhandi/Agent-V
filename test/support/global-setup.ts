import { rmSync } from "node:fs";
import { resolveNode24, warmCacheHome } from "./resolve-node24.ts";

/** Resolve Node 24 and warm the launcher cache once, before any worker starts. */
export default function setup() {
  const node = resolveNode24();
  const cache = warmCacheHome(node);
  process.env.AGENT_V_TEST_NODE24 = node;
  process.env.AGENT_V_TEST_CACHE = cache;
  return () => rmSync(cache, { recursive: true, force: true });
}
