# Agent Canvas dashboard (optional)

**A read-only Agent V dashboard for the OpenHands Agent Canvas,** delivered as a patch against one exact upstream commit. Agent V works fully without it.

| | |
|---|---|
| Upstream | [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands) (Agent Canvas frontend) |
| Pinned commit | `7a9425ac0b1c1a648414fde7af23136c442204ca` |
| Patch | `agent-v-dashboard.patch`: 29 files, +4803 / −25 lines |
| Patch SHA-256 | `475f7a51895405686287562fdec970d2782125959383319b4835ee262e86086a` |
| Upstream license | MIT, © OpenHands contributors. The patched files remain under the upstream license. |
| Patch license | MIT (this project's license) |
| Platform | macOS (the dashboard API is served by `agent-v serve`) |

**This repository contains no OpenHands source** beyond the context lines inherent in a unified diff.

## What the patch adds

- **Pages** at `/supervisor`, `/supervisor/projects` and `/supervisor/tasks/:id`:
  - overview, projects and task detail;
  - timeline, plan and criteria, evidence, reviews, findings;
  - the worker conversation (read-only).
- **A typed client** for Agent V's read-only API (`/api/supervisor/*`), React Query hooks, i18n strings, MSW mock handlers and fixtures, and a sidebar entry.
- **Launcher support.** With `OH_SUPERVISOR=1`, `scripts/dev-with-automation.mjs` starts `supervisor serve` on `127.0.0.1:18002` and the ingress routes `/api/supervisor` to it. The CLI location comes from `OH_SUPERVISOR_CLI`; if the CLI is not found, the API is skipped with a reason.
- **Tests** for the dashboard, routing, ingress and launcher.

**The dashboard never makes decisions.** The API is read-only (GET only, loopback, key-protected); decisions are made in the CLI.

## Apply

```bash
git clone https://github.com/OpenHands/OpenHands.git agent-canvas
cd agent-canvas
git checkout 7a9425ac0b1c1a648414fde7af23136c442204ca
shasum -a 256 /path/to/agent-v/integrations/agent-canvas/agent-v-dashboard.patch   # compare with the table above
git apply --check --whitespace=error-all /path/to/agent-v/integrations/agent-canvas/agent-v-dashboard.patch
git apply /path/to/agent-v/integrations/agent-canvas/agent-v-dashboard.patch
npm ci
```

**Run it** with an existing Agent V installation (`./install.sh` done):

```bash
OH_SUPERVISOR=1 OH_SUPERVISOR_CLI=/path/to/agent-v/src/cli.ts SUPERVISOR_HOME=~/.agent-v \
  node scripts/dev-with-automation.mjs
```

**Notes:**
- **Variable names.** The patched Canvas launcher uses its own variable names: `OH_SUPERVISOR`, `OH_SUPERVISOR_CLI`, and `SUPERVISOR_HOME`, which Agent V accepts as the legacy name of `AGENT_V_HOME`.
- **Not managed by `agent-v start`.** Run Canvas yourself, in its own terminal.

**Open** `http://127.0.0.1:8000/supervisor`.

**Ports and conflicts:**
- The Canvas launcher starts its own Agent Server (port 18000) and the dashboard API (18002). Do not also enable Agent V's dashboard API service (`agent-v setup --api`) on the same port.
- Agent V's workers keep using the Agent Server managed by `agent-v start` (127.0.0.1:18630).

## Verification performed for this release

On a fresh clone at the pinned commit:

| Check | Result |
|---|---|
| `git apply --check --whitespace=error-all` | clean |
| `npm run typecheck` | passed |
| ESLint on the touched files | clean |
| Prettier check on the touched files | passed |
| Branding | User-visible strings say "Agent V" (English is reviewed; other locales replace the name only) |
| Vitest: dashboard, sidebar, launcher, ingress and API-boundary suites (5 files) | 185/185 passed |
| `scripts/check-translation-completeness.cjs` | passed |

**Applying to other commits.** The patch is maintained only for the pinned commit. It may apply to later commits, but that is not verified.
