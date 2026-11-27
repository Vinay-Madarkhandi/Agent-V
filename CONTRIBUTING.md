# Contributing

Thank you for considering a contribution. The project values outcomes over output, understanding over speed, and evidence over claims. Contributions are judged the same way.

## Before you start

- **Open an issue first** for anything beyond a small fix. Describe the problem and the evidence for it.
- **Architectural changes need evidence.** V1's architecture is deliberately closed. A change should come from an observed failure or measured limitation, not from preference.
- **Read the design first:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SECURITY.md](docs/SECURITY.md).

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Before opening a pull request:

```bash
npm run typecheck
npm test                     # unit tests
SUPERVISOR_IT=1 npm test     # integration tests (macOS; no model quota; see DEVELOPMENT.md)
```

## Rules that keep the system trustworthy

- **Authority.** Never let model output decide an approval, acceptance, evidence, budget or rule.
- **Recovery.** Every new external effect needs a write-ahead record, an inspected recovery path and a crash-point test.
- **Failing.** Fail closed: when the outcome cannot be established, stop and explain.
- **Isolation.** Never weaken worker isolation, the egress proxy or held-out protection. Changes to them need boundary tests.
- **Evaluation material.** Never commit it (hidden tests, judge tasks, benchmark cases), and never name it in `src/`.
- **Dependencies.**
  - Pin exact versions.
  - A version must have been published **at least 7 days** before you add or update it, including transitive changes.
  - Explain why it is needed.
- **Tests.** Make them deterministic: no network beyond the loopback test Agent Server, no model calls, temporary homes only.

## Pull requests

**A pull request should include:**
- what changed and why;
- the evidence (an issue, a failing test, a measurement);
- the tests you added;
- the commands you ran and their results.

**Keep pull requests focused.** By contributing, you agree that your contribution is licensed under the MIT License. Add yourself to `AUTHORS` in your first pull request.
