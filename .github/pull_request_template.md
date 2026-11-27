**What and why** (link the issue or the evidence)

**Guarantees affected** — authority · verification · authorization · isolation · recovery · none

**Tests** — what you added; commands you ran and their results:
- [ ] `npx tsc --noEmit -p tsconfig.json`
- [ ] `npx vitest run`
- [ ] `SUPERVISOR_IT=1 npx vitest run` (if engine, sandbox, workers, delivery or orchestration changed)
- [ ] New third-party versions are at least 7 days old (`npm install --min-release-age=7`)

**Privacy** — no credentials, private paths, personal or company identifiers, evaluation material.
