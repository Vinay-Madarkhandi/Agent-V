# Native folder memory

The companion runs on Linux and macOS as a stdio MCP server. A client can recall reviewed context and propose a lesson with evidence in any ordinary directory, including a new project with no Git history. The data consists of text, evidence, status, timestamps and IDs. Learning changes the context a client can retrieve in later sessions. It does not train a model.

## Start in the working folder

Keep the Agent V checkout at a stable path. Use Node.js 24.16.0 on PATH and, on Linux, util-linux `flock`. Native mode uses Node built-ins. From the project directory, pick one command:

| Client | Command |
|---|---|
| Codex CLI | `~/agent-v/bin/agent-v native codex` |
| Claude Code CLI | `~/agent-v/bin/agent-v native claude` |
| Codex through a project-aware host such as T3 | `~/agent-v/bin/agent-v native codex-project` |
| Antigravity | `~/agent-v/bin/agent-v native antigravity` |
| Generic stdio MCP client with an existing or new JSON config | `~/agent-v/bin/agent-v native config /path/to/client-mcp.json` |
| Client with its own config editor | `~/agent-v/bin/agent-v native config` prints the command and argument array |

The checkout also accepts `~/agent-v/install.sh --native codex`. With npm and an older Node on PATH, use `npm exec --yes --package=node@24.16.0 -- ~/agent-v/bin/agent-v native codex` to run with a cached or downloaded Node. Substitute the absolute checkout path if necessary. Neither entry point starts a daemon. The first proposed entry creates the store.

The CLI launchers keep your environment, account and client permissions. Codex receives two session-scoped `-c` overrides. Claude receives `--mcp-config` and an appended prompt. Normal client flags can follow the client name. Select a different working folder with `native --folder "/path/to/project" codex`.

## Shared T3 and project config

On the machine running the provider, run the workspace registration command in the exact folder or worktree that T3 will open. Start a new thread with the existing account and inspect its MCP tools. The native commands never run T3 setup, start another server, choose ports, read credentials or change T3 settings.

* Codex reads `.codex/config.toml` in a trusted project. Registration creates this file. For an existing project config it uses Python 3.11+ (stdlib tomllib) to validate the additive merge, preserving comments and other tables. A conflicting server name or unparseable file stops the merge. Project trust remains a client decision for each account.
* Antigravity registration merges `agent_v_native` into `.agents/mcp_config.json`. This is the documented workspace location. [Google Antigravity MCP documentation](https://antigravity.google/docs/ide-mcp)
* Generic JSON registration preserves other server entries and top-level keys, and refuses a conflicting server name. Clients that supply an MCP command and argv directly can use the generated definition. A host must support stdio MCP and load the workspace configuration for its selected provider.
* Generated definitions pin the absolute Node, checkout, folder and optional storage paths. Keep these machine-local. Register separately after moving a workspace, changing machines or opening a different worktree. A server launched from an inherited or copied config still points at its configured folder. Avoid committing those definitions or using a single folder's definition as an account-wide default.

## Write, review and reuse a lesson

Ask the client to call `folder_context` when starting work. After a repeatable observation, ask it to call `propose_learning` with the lesson and its evidence. You can perform the same workflow from the terminal:

```bash
~/agent-v/bin/agent-v native propose 'Run the schema check before changing migrations' 'The schema check caught a stale migration in task 42'
~/agent-v/bin/agent-v native context candidate
~/agent-v/bin/agent-v native accept RECORD_ID
~/agent-v/bin/agent-v native context accepted migration
```

Use `reject RECORD_ID` to dismiss a candidate. Default retrieval returns accepted entries only. Filter explicitly for candidates or rejected entries to inspect their history. Search matches a case-insensitive substring in the text or evidence, newest proposals first. The offset after the query selects another page of ten. Decisions bind to an immutable proposal ID through the companion interface. Retrying an identical proposal returns its existing record.

A native agent runs with the permissions its host gives it. MCP exposes proposal and retrieval tools. A same-user agent with shell or filesystem access can invoke the decision CLI or edit the JSON directly. An accepted record expresses recorded review status, without proof of a human signature. The managed worker sandbox and evaluation gates belong to the separate supervised workflow.

## Storage

By default the companion writes `.agent-v/native-memory.json` under the canonical working folder. Exclude `.agent-v/` from version control in your projects. For external storage, prefix any command with the native option `--storage "/path/to/memory root"` or set `AGENT_V_NATIVE_STORAGE`. Use the same selection when reviewing. The external directory contains a separate SHA-256 namespace per canonical folder path. Symlink aliases of a folder share memory. Renaming a folder changes its identity.

Concurrent writes take a kernel lock, replace the JSON atomically and sync the data. Use a local filesystem supporting advisory locks and atomic rename. The persistent lock file can remain after a crash. Closing the descriptor or exiting releases the lock. Copy the JSON for backup. Its folder identity is checked before use.

## Validation scope

Linux tests exercise concurrent writes, process death, retrieval across fresh processes, folder isolation, protocol requests and configuration preservation. Real Codex parsed session overrides and a trusted project config. An isolated Codex app-server also listed both native tools for an ephemeral thread opened in the configured folder. Real Claude connected to the generated server using a temporary local registration. These checks used isolated client homes without a model call. The T3 settings merge was tested on fixtures. A live shared T3 thread, standalone Antigravity, and macOS native execution were not exercised in this Linux environment.

To reproduce the automated checks from the checkout with Node 24.16.0:

```bash
npm ci --ignore-scripts
npm run typecheck
npx vitest run test/native.test.ts test/locks.test.ts test/mcp.test.ts
npx vitest run test/runtime.test.ts -t 'T3 Code settings'
```

The Codex and Claude client tests run when the corresponding executable is installed. The full `npm test` suite also exercises the managed macOS workflow.
