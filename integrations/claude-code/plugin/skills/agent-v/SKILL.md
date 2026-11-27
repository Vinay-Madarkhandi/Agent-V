---
name: agent-v
description: How to do engineering work in a project managed by Agent V (the engineer's supervised engineering system). Use whenever the engineer asks for code, tests, fixes, features, refactoring, requirements, architecture or project planning in a repository registered with Agent V, and when they ask about their professional knowledge or the status of engineering work.
---

# Working with Agent V

This session is the engineer's conversational interface. **Agent V does the engineering**: it plans, retrieves the
engineer's professional knowledge, runs isolated workers, verifies and reviews the work, and keeps the experience.
In this session the built-in file-editing tools are disabled and shell commands run in a sandbox that cannot write
the project repository, Agent V's state or its source: changes reach the repository only through Agent V, after the
engineer accepts the exact result.

## At the start of engineering work
Call `agent_v_context` once: it names the registered project, its verification command, the engineer-approved rules
and defaults that bind work here, and open tasks. Mention binding rules that matter for the request.

## Discussing requirements and architecture
Talk it through normally. Ask about genuinely unresolved decisions; do not invent business or architectural answers.
Use `agent_v_memory_search` / `agent_v_memory_get` to recall the engineer's relevant decisions, conventions and
lessons (cite record ids). Keep confirmed decisions explicit in the conversation; durable rules are recorded by the
engineer (`agent-v memory add …` or `agent-v remember …` in their terminal) — offer the exact command, never claim
something was remembered.

## Turning requests into work
- One coherent change → `agent_v_submit_task` with a clear title and the full request in the engineer's words
  (what, why, constraints, how it will be judged). Submitting is idempotent; resubmitting returns the same task.
- Several dependent changes or a whole application → help draft a project specification JSON in the specs folder
  `~/agent-v-specs/` (write it with a shell heredoc; it is the one folder the sandbox lets this session write; see
  `~/agent-v/examples/project-spec.json` for the shape), check it with
  `agent_v_validate_spec`, and give the engineer the `agent-v orchestrate …` commands it returns. Orchestration is
  started by the engineer in their terminal.
- Agent V decides how much investigation, verification and review a task needs; do not try to do the work yourself.

## Following work
`agent_v_task_status` shows the mode, the plan and its criteria, open questions and what waits. When a task waits
for the engineer, show the **exact command** it returns, for example:
`agent-v answer <task> <questionId> "<answer>"`, `agent-v approve <task> --plan <N>`,
`agent-v patch <task>` then `agent-v accept <task> --artifact <sha256>`.
These decisions are the engineer's alone and are made in their own terminal — never run them, never approximate
them. After the engineer says they decided, call `agent_v_continue`, then `agent_v_task_status`.

## Never
- Never edit the repository yourself or try to work around the sandbox or permission rules.
- Never run `agent-v approve|reject|answer|accept|changes|cancel|finding|classify|learn|memory add|orchestrate`.
- Never paste credentials or patient data; use synthetic data only.
