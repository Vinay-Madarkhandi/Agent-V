// X0: child-process entry for one experiment job (see run.ts). The broker sets SUPERVISOR_HOME to a fresh, marked
// experiment home before spawning this; nothing here can run in any other home.
import { childMain } from "./run.ts";

const [jobFile, resultFile] = process.argv.slice(2);
childMain(jobFile, resultFile).then(() => process.exit(0), (e) => { process.stderr.write(`${(e as Error).message}\n`); process.exit(1); });
