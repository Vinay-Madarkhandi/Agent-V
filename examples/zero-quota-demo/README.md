# Zero-quota demo

This demo drives the **real** Agent V engine, sandbox, Agent Server, Maven verification and delivery. Only the models are scripted:
- a scripted Reasoner;
- a scripted jailed ACP worker and reviewer.

**No Anthropic account or model quota is needed.** The lifecycle is the one you would see in live work:
- Agent V plans and asks one question;
- it waits for **your** plan approval;
- it delegates, verifies and gets an independent review;
- it waits for **your** acceptance of the exact artifact.

## In the browser (T3 Code)

Install a separate, disposable demo installation. Use free ports if 3774 and 18630 are taken:

```bash
./install.sh --home /tmp/agent-v-demo --instance demo --t3 --engine demo --yes --no-link --t3-port 3784 --agent-server-port 18640
AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v start
AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v open
```

**What you do:**
1. In T3, open a new thread in the **control** project with **Agent V**, and ask for "Add a version endpoint". Choose the `demo-fixture` project in the form.
2. Make the decisions it shows in the terminal, for example:

   ```bash
   AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v answer <task> <questionId> "Yes"
   AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v approve <task> --plan <N>
   AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v accept <task> --artifact <sha256>
   ```

3. Send `/decide` after each decision.

**Remove it afterwards:**

```bash
AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v uninstall
rm -rf /tmp/agent-v-demo
```

## From the command line only

```bash
scripts/agent-server.sh /tmp/agent-v-demo-as 18640                       # separate terminal; Ctrl-C to stop
node examples/zero-quota-demo/demo.ts new http://127.0.0.1:18640 /tmp/agent-v-demo-as/session_api_key
node examples/zero-quota-demo/demo.ts run <task> http://127.0.0.1:18640 /tmp/agent-v-demo-as/session_api_key
AGENT_V_HOME=/tmp/agent-v-demo bin/agent-v status <task>                  # then answer / approve / patch / accept as above
```

**Prerequisites:**
- JDK 17 and Maven;
- `scripts/prepare-test-env.sh` run once, because verification runs Maven offline inside the jail.

**Environment variables:**
- `AGENT_V_DEMO_HOME` (default `/tmp/agent-v-demo`);
- `AGENT_V_DEMO_IMPLEMENTER_MS` (default 5000): how long the scripted implementer "works";
- `AGENT_V_DEMO_DECISION_FORMS=1`: in-chat decision forms. Use it only in a dedicated environment.
