# Security policy

## Reporting a vulnerability

**Please do not open a public issue for security problems.** Use GitHub's **private vulnerability reporting**: the repository's *Security* tab → *Report a vulnerability*. Only the maintainers see the report, and no email address is needed on either side.

**Please include:**
- the affected component (for example: the worker sandbox profile, egress proxy, held-out guard, delivery, decision binding, dashboard API, ACP front-end, MCP server or `agent-v claude` session settings);
- the version or commit;
- reproduction steps;
- the impact.

We aim to acknowledge reports within 7 days.

## Scope

**In scope:**
- escapes from the worker jail (reads, writes, network, signals);
- bypasses of the egress proxy;
- access to credentials or held-out material from a worker or learner;
- decisions applied without the engineer, or to different content than presented;
- delivery outside the working tree, or of a different artifact;
- dashboard API writes or exposure beyond loopback;
- ACP front-end actions outside the control folder;
- a Claude Code session started with `agent-v claude` that can record a decision, write Agent V's state or the project repository, or read credentials.

**Out of scope:**
- vulnerabilities in Claude Code, the Agent Server, T3 Code or other third-party components (report those upstream);
- issues that require an already compromised user account or machine.

## Supported versions

Only the latest release receives security fixes.

**The security model is described in [docs/SECURITY.md](docs/SECURITY.md).**
