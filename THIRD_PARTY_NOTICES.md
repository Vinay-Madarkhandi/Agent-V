# Third-party notices

**The original implementation in this repository is licensed under the MIT License** (see [LICENSE](LICENSE)). Third-party software keeps its own license.

**This repository bundles no third-party source code.** npm packages are installed from the registry by `npm ci`, using the committed lockfiles; their license texts are in `node_modules/<package>/` after installation. All other components are external, and you install them yourself.

## npm packages installed by `npm ci`

**Runtime dependencies:**

| Package | Version | License | Copyright |
|---|---|---|---|
| `@agentclientprotocol/sdk` | 2.1.0 | Apache-2.0 | Agent Client Protocol authors |
| `@openhands/typescript-client` | 1.63.1 | MIT | © 2025 OpenHands |
| `@openrouter/sdk` | 1.2.27 | Apache-2.0 | OpenRouter (pinned transitive dependency of the OpenHands client) |
| `ws` | 8.23.0 | MIT | © 2011 Einar Otto Stangvik |
| `zod` | 4.6.7 | MIT | © 2025 Colin McDonnell |

**Development dependencies:**
- `typescript` 6.0.2 (Apache-2.0, Microsoft);
- `vitest` 5.1.0 (MIT, VoidZero Inc. and Vitest contributors);
- `@types/node` 26.6.6 (MIT, Microsoft).

**Their transitive development dependencies** carry these licenses:
- MIT;
- Apache-2.0;
- MPL-2.0: `lightningcss` and its platform binaries, used unmodified;
- ISC;
- BSD-3-Clause;
- 0BSD.

**The website** (`website/`) uses only the development dependencies listed in `website/package.json` (Vite and TypeScript), with their own lockfile.

## External components (not included; installed separately)

| Component | Version | License | Role |
|---|---|---|---|
| [OpenHands Agent Server](https://github.com/OpenHands/software-agent-sdk) (`openhands-agent-server`, `openhands-sdk`, `openhands-tools`, `openhands-workspace` from PyPI) | 1.63.1 (`pins.json`) | MIT (upstream repository) | Hosts worker conversations; run with `uvx` |
| [`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) | 0.99.1 (`adapters/claude-agent-acp/`) | Apache-2.0 | ACP adapter for Claude Code workers; installed into each Supervisor home by `adapter install` |
| **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`, a dependency of the adapter) | as locked by the adapter | **Proprietary.** "© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements" at <https://code.claude.com/docs/en/legal-and-compliance> | Used by the adapter. Not distributed here. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#claude-code-and-anthropic-terms). |
| **Claude Code** CLI | your installation | **Proprietary** (Anthropic) | Reasoner and workers. You need your own Anthropic account; Anthropic's terms apply. |
| [T3 Code](https://github.com/pingdotgg/t3code) (`t3`) | 0.1.10, optional | MIT | Conversational front-end ([integrations/t3](integrations/t3/README.md)) |
| [OpenHands Agent Canvas](https://github.com/OpenHands/OpenHands) | commit `7a9425ac…`, optional | MIT, © OpenHands contributors | Dashboard host. The patch in `integrations/agent-canvas/` modifies upstream files, which remain under the upstream license. |
| `nginx` container image | 1.27.5-alpine, by digest, optional | BSD-2-Clause (nginx); Alpine packages under their own licenses | Serves the static website (`compose.yaml`) |
| Node.js, uv, Git, JDK 17, Maven | from your environment | their own licenses | Toolchain |
| GitHub Actions `actions/checkout`, `actions/setup-node` | pinned by commit SHA in `.github/workflows/ci.yml` | MIT | Continuous integration only; not distributed |
| Spring Boot, JUnit and other Maven artifacts | resolved by Maven for fixtures and examples | Apache-2.0 / EPL-2.0 | Test fixtures only |

## Ideas and references (no code)

- **Sundaram, Sancaktar and Isola,** *Do LLM Agents Still Need to Be Told How to Self-Improve?*, arXiv:2611.23219 (2026). It informed the self-organized experimental learning design. Their findings are theirs; our implementation and hypotheses are described in [docs/LEARNING.md](docs/LEARNING.md).
- ***No AI Slop: A Manifesto*** (<https://www.slopmanifesto.com/>), written by the speakers and attendees of AIE Code Summit 2026. It is referenced for its values; no text is reproduced beyond its five value statements.
- **The Agent Client Protocol** (<https://agentclientprotocol.com>), used for the worker and T3 integrations.

**Trademarks.** "Claude" and "Claude Code" are trademarks of Anthropic PBC, and "OpenHands" and "T3" belong to their respective owners. They are used only to identify compatible software. This project is not affiliated with or endorsed by them.
