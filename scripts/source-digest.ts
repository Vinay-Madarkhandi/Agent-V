// Prints the Stage 0 source digest of a Supervisor src/ tree (default: this checkout's src/).
//   node scripts/source-digest.ts [<path-to-src>]
import { join } from "node:path";
import { sourceDigest } from "../src/core/provenance.ts";

console.log(sourceDigest(process.argv[2] ?? join(import.meta.dirname, "..", "src")));
