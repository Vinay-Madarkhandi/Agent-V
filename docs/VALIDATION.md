# Validation summary (release candidate 1.0.0)

**How this release was validated.**
- **No live model quota:** all model roles were scripted (a scripted Reasoner, scripted jailed workers, replay workers and scripted learners).
- **What was real:** the Agent Server, the Seatbelt jail, Maven, launchd and T3 Code.

| Area | Result |
|---|---|
| Regression baseline of the original V1 implementation | 412/412 |
| This release, integration mode (`SUPERVISOR_IT=1`), from a clean export | **440/440** (the original 412 plus 28 new tests; none removed or weakened) |
| This release, unit mode | 414 passed, 26 skipped (integration-only) |
| Sandbox self-test | 32/32 probes |
| Agent Canvas dashboard patch, on a fresh clone of the pinned upstream commit | Applies cleanly; typecheck, lint and format clean; 185/185 tests |
| Isolated installation on macOS, with real launchd services and T3 Code in a browser | install, repeat install, unsupported-OS and missing-dependency refusals, port-conflict detection, start, services surviving the terminal, duplicate-start prevention, restart, stop, autostart definitions, conversation in T3, project selection, browser close and reopen, conversation recovery, uninstall keeping all data, no model activity while idle (60 s sampled) |
| Whole-project orchestration and the T3 front-end, end to end in the isolated installation | Passed (replay workers) |
| Website | Production build with no source maps. Chrome at 5 widths × light/dark × normal/reduced motion: no overflow, contrast at WCAG AA, no errors, no animation with reduced motion. Served healthy by Docker Compose. |
| Documentation | 17 diagrams parse; all internal links resolve |

| Claude Code integration (`agent-v claude`), with the real Claude Code 2.1.331 and no model call (invalid key, unreachable endpoint) | The plugin, skill and MCP server load next to an existing user plugin; the MCP server is connected with its 8 tools; Edit, Write and NotebookEdit are absent; the project is detected; the session files are written to the data directory |
| Isolation of Agent V's Reasoner from user Claude Code configuration (dummy user plugin + user hooks) | Control run: all 4 hooks fired and the plugin loaded. With the Reasoner's exact flags, prompt on stdin: **0 hooks fired, the plugin was not loaded**, no tools beyond structured output, no MCP servers |
| MCP server end to end (real `agent-v mcp` process, engine started with a stub model command) | Project context and binding rule shown; submission created one task; an identical resubmission returned the same task without restarting the engine; status shows the reason and the exact next CLI command |

**Not validated in this release:**
- **Model behaviour:** live engineering, live learning effectiveness and live whole-project runs. Live Trial 1 is deferred, not passed.
- **Browsers:** Safari and Firefox rendering of the website.
- **Platform events:** a real logout/login cycle for autostart, and sleep/wake.
- **Engineer decisions in the browser demo:** they were made only by the scripted engineer of the integration tests.
- **The Bash sandbox in a live Claude Code session:** it only acts when a model runs a command. The settings were accepted by Claude Code and the tool removal was observed, but blocked writes have not been exercised.
