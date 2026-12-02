import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyAll, authorizes } from "../src/native/risk.ts";
import { classifyRisk, readLedger, updateLedger } from "../src/native/autonomy.ts";
import { runHook } from "../src/native/hooks.ts";
import { NODE24_DIR, WARM_CACHE_HOME } from "./support/node24.ts";

const cli = resolve(import.meta.dirname, "../bin/agent-v");
let root: string, folder: string, store: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "av auto ")));
  folder = join(root, "proj");
  mkdirSync(join(folder, ".git"), { recursive: true });
  store = join(folder, ".agent-v");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const SID = "s1";
const run = (input: object) => runHook(JSON.stringify({ session_id: SID, cwd: folder, ...input }), { folder, noUserMemory: true });
const pre = (tool: object, id = "t1") => run({ hook_event_name: "PreToolUse", tool_use_id: id, ...tool });
const post = (tool: object, id = "t1", failure = false) => run({ hook_event_name: failure ? "PostToolUseFailure" : "PostToolUse", tool_use_id: id, ...tool, ...(failure ? { error: "Exit code 1" } : { tool_response: { stdout: "" } }) });
const say = (prompt: string) => run({ hook_event_name: "UserPromptSubmit", prompt });
const decision = (out?: string) => out ? JSON.parse(out).hookSpecificOutput : undefined;
const setTier = (tier: string) => updateLedger(store, l => { l.tiers = { "*": tier as never, src: tier as never }; });

describe("classifyRisk", () => {
  const cases: [string, string | null][] = [
    ["git push --force origin feat", "git-force-push"], ["git push -f", "git-force-push"], ["git push --force-with-lease origin x", "git-force-push"],
    ["git push origin +feat", "git-force-push"], ["git push origin main", null], ["git push origin HEAD:master", null],
    ["git push origin release/1.2", null], ["git push origin feature-x", null], ["git push", null],
    ["git reset --hard HEAD~1", "git-history-rewrite"], ["git reset --soft HEAD~1", null], ["git clean -fdx", "git-history-rewrite"],
    ["git checkout -- .", "git-history-rewrite"], ["git restore .", "git-history-rewrite"], ["git branch -D old", "git-history-rewrite"], ["git branch -d old", null],
    ["git status", null], ["git commit -m 'rm -rf / && git push -f'", null],
    ["rm -rf src/legacy", "recursive-delete"], ["rm -rf node_modules", null], ["rm -rf dist build", null], ["rm file.txt", null],
    ["cd x && sudo rm -fr docs", "recursive-delete"], ["FOO=1 rm -r src", "recursive-delete"], ["bash -c \"rm -rf src\"", "recursive-delete"], ["ls | rm -rf $DIR", "recursive-delete"],
    ["psql -c 'DROP TABLE users'", "db-destructive"], ["mysql -e 'DELETE FROM t'", "db-destructive"], ["psql -c \"DELETE FROM t WHERE id=1\"", null],
    ["echo 'DROP TABLE x' | psql db", "db-destructive"], ["npx prisma migrate reset", "db-destructive"], ["rails db:drop", "db-destructive"],
    ["npm publish", "publish-deploy"], ["cargo publish", "publish-deploy"], ["kubectl apply -f x.yaml", "publish-deploy"], ["terraform destroy", "publish-deploy"],
    ["docker push img", "publish-deploy"], ["vercel --prod", "publish-deploy"], ["gh release create v1", "publish-deploy"], ["npm install", null], ["ls", null],
  ];
  it.each(cases)("%s -> %s", (cmd, cls) => expect(classifyRisk("Bash", { command: cmd }, folder)?.cls ?? null).toBe(cls));

  const edits: [string, string | null][] = [
    ["src/a.ts", null], [".env", "sensitive-edit"], [".env.production", "sensitive-edit"], [".env.example", null], [".github/workflows/ci.yml", "sensitive-edit"],
    ["config/credentials.json", "sensitive-edit"], ["certs/server.pem", "sensitive-edit"], ["db/migrations/001.sql", "sensitive-edit"], ["README.md", null],
  ];
  it.each(edits)("Edit %s -> %s", (file, cls) => expect(classifyRisk("Edit", { file_path: join(folder, file) }, folder)?.cls ?? null).toBe(cls));

  it("treats /tmp as scratch unless the project itself lives there", () => {
    expect(classifyRisk("Bash", { command: "rm -rf /tmp/x" }, "/home/proj")).toBeNull();
    expect(classifyRisk("Bash", { command: "rm -rf /tmp/x" }, "/tmp/proj")?.cls).toBe("recursive-delete");
  });
  it("treats /private/tmp (macOS realpath of /tmp) like /tmp", () => {
    expect(classifyRisk("Bash", { command: "rm -rf /private/tmp/x" }, "/home/proj")).toBeNull();
    expect(classifyRisk("Bash", { command: "rm -rf /tmp/x" }, "/private/tmp/proj")?.cls).toBe("recursive-delete");
    expect(classifyRisk("Bash", { command: "rm -rf /private/tmp/x" }, "/tmp/proj")?.cls).toBe("recursive-delete");
    expect(classifyRisk("Bash", { command: "rm -rf /private/tmpx/y" }, "/home/proj")?.cls).toBe("recursive-delete");
  });
  it("derives the area from the path", () => {
    expect(classifyRisk("Bash", { command: "rm -rf src/api/old" }, folder)).toEqual({ cls: "recursive-delete", area: "src/api" });
    expect(classifyRisk("Bash", { command: "git push -f" }, folder)?.area).toBe("*");
  });
  it("ignores non-risky tools and bad input", () => {
    expect(classifyRisk("Read", { file_path: ".env" }, folder)).toBeNull();
    expect(classifyRisk("Bash", undefined, folder)).toBeNull();
    expect(classifyRisk("Bash", { command: 5 }, folder)).toBeNull();
  });
});

describe("human gate", () => {
  it("always asks for a risky action, with a clear reason", async () => {
    const d = decision(await pre(bash("rm -rf src/legacy")));
    expect(d.hookEventName).toBe("PreToolUse");
    expect(d.permissionDecision).toBe("ask");
    expect(d.permissionDecisionReason).toContain("human approval required for business-critical action (recursive-delete: rm -rf src/legacy)");
  });
  it("passes silently for routine work", async () => {
    expect(await pre(bash("ls -la"))).toBeUndefined();
    expect(await pre({ tool_name: "Edit", tool_input: { file_path: join(folder, "src/a.ts") } })).toBeUndefined();
  });
  it("still asks at an independent tier with a streak of 10", async () => {
    updateLedger(store, l => { l.tiers = { "*": "independent", src: "independent" }; l.classes["recursive-delete@src"] = { approved: 10, denied: 0, streak: 10 }; });
    expect(decision(await pre(bash("rm -rf src")))?.permissionDecision).toBe("ask");
  });
  it("asks even when tier guidance is switched off", async () => {
    updateLedger(store, l => { l.enabled = false; });
    expect(decision(await pre(bash("git push -f")))?.permissionDecision).toBe("ask");
  });
  it("an explicit instruction passes only for the current prompt", async () => {
    await say("force push this to main");
    expect(await pre(bash("git push -f origin main"), "a")).toBeUndefined();
    await say("ok thanks");
    expect(decision(await pre(bash("git push -f origin main"), "b"))?.permissionDecision).toBe("ask");
  });
  it("an instruction for one class does not authorize another", async () => {
    await say("publish to npm");
    expect(await pre(bash("npm publish"), "a")).toBeUndefined();
    expect(decision(await pre(bash("psql -c 'DROP TABLE users'"), "b"))?.permissionDecision).toBe("ask");
    expect(decision(await pre(bash("rm -rf src"), "c"))?.permissionDecision).toBe("ask");
  });
  it("authorizes() needs class verb and signature", () => {
    const ok = (prompt: string, cmd: string) => classifyAll("Bash", { command: cmd }, folder).every(r => authorizes(prompt, r));
    expect(ok("drop the users table", "psql -c 'DROP TABLE users'")).toBe(true);
    expect(ok("delete the build folder", "rm -rf docs/build-notes")).toBe(false);
    expect(ok("discard my changes", "git reset --hard")).toBe(true);
    expect(ok("should I force push to main?", "git push -f origin main")).toBe(false);
    expect(ok("never force push to main", "git push -f origin main")).toBe(false);
    expect(ok("fix the bug", "rm -rf src")).toBe(false);
  });
  it("never outputs allow or deny", async () => {
    for (const c of ["rm -rf src", "git push -f", "npm publish", "ls"]) {
      const out = await pre(bash(c), "x" + c);
      if (out) expect(out).not.toMatch(/"allow"|"deny"|"defer"/);
    }
    await say("delete the src directory");
    expect(await pre(bash("rm -rf src"), "y1")).toBeUndefined();
    await say("force push this branch to main");
    expect(await pre(bash("git push -f origin main"), "y2")).toBeUndefined();
  });
});

describe("ledger history", () => {
  it("records approvals (confirmed and instructed)", async () => {
    await pre(bash("rm -rf src/x"), "a");
    await post(bash("rm -rf src/x"), "a");
    let s = readLedger(store).classes["recursive-delete@src/x"] ?? readLedger(store).classes["recursive-delete@src"];
    expect(s.approved).toBe(1); expect(s.lastReason).toBe("confirmed");
    await say("rm -rf src/x please");
    await pre(bash("rm -rf src/x"), "b");
    await post(bash("rm -rf src/x"), "b");
    s = readLedger(store).classes["recursive-delete@src"] ?? Object.values(readLedger(store).classes)[0];
    expect(s.approved).toBe(2); expect(s.lastReason).toBe("instructed"); expect(s.instructed).toBe(1);
    expect(Object.keys(readLedger(store).pending)).toHaveLength(0);
  });
  it("a plain command failure counts as neither", async () => {
    await pre(bash("git push -f"), "a");
    await post(bash("git push -f"), "a", true);
    expect(readLedger(store).classes["git-force-push@*"]).toBeUndefined();
    expect(Object.keys(readLedger(store).pending)).toHaveLength(0);
  });
  it("a pending action with no follow-up before the next prompt is a denial and a lesson candidate", async () => {
    await say("clean up");
    await pre(bash("rm -rf src/legacy"), "a");
    await say("no, keep it");
    const l = readLedger(store);
    const stat = Object.entries(l.classes).find(([k]) => k.startsWith("recursive-delete"))![1];
    expect(stat.denied).toBe(1); expect(stat.streak).toBe(0);
    const db = JSON.parse(readFileSync(join(store, "native-memory.json"), "utf8"));
    const lesson = db.entries.find((e: { tags: string[] }) => e.tags.includes("user-declined"));
    expect(lesson.text).toMatch(/^User declined recursive-delete in src.*: rm -rf src\/legacy/);
    expect(lesson.tags).toContain("autonomy");
  });
  it("SessionStart shows the Autonomy line and the gate reminder within budget", async () => {
    const out = JSON.parse((await run({ hook_event_name: "SessionStart", source: "startup" }))!).hookSpecificOutput.additionalContext as string;
    expect(out).toContain("Autonomy:");
    expect(out).toContain("always require explicit human approval");
    expect(out.length).toBeLessThanOrEqual(3500);
    expect(readLedger(store).tiers?.["*"]).toBe("supervised");
  });
});

describe("spawned hook", () => {
  const env = { PATH: NODE24_DIR + ":" + process.env.PATH, HOME: "", XDG_CACHE_HOME: WARM_CACHE_HOME, DISABLE_AUTOUPDATER: "1" };
  const spawn = (input: string) => spawnSync(cli, ["native", "--folder", "auto", "--no-user-memory", "hook"], { cwd: folder, env: { ...env, HOME: root }, input, encoding: "utf8", timeout: 60000 });
  it("malformed input exits 0 with no output", () => {
    for (const raw of ["", "not json", "[]", "null", '{"hook_event_name":"PreToolUse"}', '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":7}']) {
      const r = spawn(raw);
      expect(r.status).toBe(0); expect(r.stdout).toBe("");
    }
  });
  it("PreToolUse answers ask quickly when warm", () => {
    const raw = JSON.stringify({ hook_event_name: "PreToolUse", session_id: SID, cwd: folder, tool_use_id: "z", ...bash("rm -rf src") });
    spawn(raw);
    const t = Date.now();
    const r = spawn(raw);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("ask");
  });
  it("`autonomy on|off` is refused and guidance toggles separately", () => {
    const cmd = (...a: string[]) => spawnSync(cli, ["native", "--folder", folder, "--no-user-memory", "autonomy", ...a], { env: { ...env, HOME: root }, encoding: "utf8", timeout: 60000 });
    expect(cmd("off").status).not.toBe(0);
    expect(cmd("guidance", "off").status).toBe(0);
    const out = JSON.parse(cmd().stdout);
    expect(out.guidance).toBe(false);
    expect(out.humanGated["recursive-delete"]).toBe("always ask (human-gated)");
    expect(cmd("reset").status).toBe(0);
  });
});

describe("verifier regressions", () => {
  const asks = async (cmd: string, prompt?: string, id = "r" + Math.random()) => {
    if (prompt !== undefined) await say(prompt);
    return decision(await pre(bash(cmd), id))?.permissionDecision === "ask";
  };
  const reason = async (cmd: string) => decision(await pre(bash(cmd), "q" + Math.random())).permissionDecisionReason as string;
  const cls = (cmd: string) => classifyRisk("Bash", { command: cmd }, folder)?.cls ?? null;

  it("1. compound commands: every risky segment must be authorized", async () => {
    expect(await asks("npm publish && git push -f", "run npm publish")).toBe(true);
    expect(await asks("npm publish && psql -c 'DROP TABLE t'", "run npm publish")).toBe(true);
    expect(await asks("npm publish", "run npm publish")).toBe(false);
    const r = await reason("npm publish && git push -f origin x");
    expect(r).toContain("publish-deploy"); expect(r).toContain("git-force-push");
  });

  it("2. parser structure: newlines, &, grouping, keywords, wrappers", () => {
    for (const c of ["echo hi\nrm -rf src", "sleep 1 & rm -rf src", "(rm -rf src)", "{ rm -rf src; }", "if true; then rm -rf src; fi",
      "for d in a b; do rm -rf src; done", "while true; do git push -f; done", "timeout 5 rm -rf src", "nice -n 5 rm -rf src", "nohup rm -rf src",
      "time rm -rf src", "find . | xargs -n1 rm -rf", "exec rm -rf src", "command rm -rf src", "builtin rm -rf src", "echo a | xargs rm -rf"]) {
      expect(cls(c), c).toMatch(/recursive-delete|git-force-push/);
    }
    expect(cls("find src -name '*.o' -delete")).toBe("recursive-delete");
    expect(cls("find src -exec rm {} \;")).toBe("recursive-delete");
    expect(cls("shred -u secret.txt")).toBe("recursive-delete");
    expect(cls("git rm -r src/old")).toBe("recursive-delete");
    expect(cls("find node_modules -delete")).toBeNull();
    expect(cls("ls 2>&1 | head")).toBeNull();
  });

  it("3. opaque commands with danger tokens fail closed", () => {
    for (const c of ["eval \"$X rm -rf y\"", "echo $(rm -rf x)", "echo `rm -rf x`", "echo 'rm -rf x' | sh", "echo 'git push -f' | bash",
      "ssh host 'rm -rf /srv'", "su -c 'rm -rf x'", "sudo -s rm -rf x", "python -c \"import shutil; shutil.rmtree('x')\"", "node -e \"require('fs').rmSync('x')\"",
      "perl -e 'unlink glob q(*)'", "ruby -e 'system(%q(rm -rf x))'", "php -r 'unlink(\"x\");'", "deno eval 'Deno.removeSync(\"x\")'  # delete"]) {
      expect(cls(c), c).not.toBeNull();
    }
    for (const c of ["python -c \"print(1)\"", "echo $(date)", "node -e \"console.log(2)\"", "curl x | sh", "git commit -m \"$(cat <<'EOF'\nreset the clean delete flow\nEOF\n)\""]) expect(cls(c), c).toBeNull();
    expect(cls("eval \"rm x\"")).toBe("opaque-risky");
  });

  it("4. history rewrite additions", () => {
    for (const c of ["git restore --worktree f", "git restore -W f", "git restore f", "git restore -SW f", "git stash drop", "git stash clear", "git clean -f", "git clean -xf",
      "git checkout -f", "git checkout --force main", "git reflog expire --expire=now --all", "git gc --prune=now", "git worktree remove --force x",
      "git update-ref -d refs/heads/x", "git push --mirror", "git push --delete origin x", "git push origin :x"]) expect(cls(c), c).toBe("git-history-rewrite");
    expect(cls("git restore --staged f")).toBeNull();
    expect(cls("git clean -n")).toBeNull();
    expect(cls("git stash pop")).toBeNull();
  });

  it("5. tag pushes are releases", () => {
    for (const c of ["git push --tags", "git push origin v1.2.3", "git push origin 2.0.1", "git push origin refs/tags/v3.0"]) expect(cls(c), c).toBe("publish-deploy");
    expect(cls("git push origin feature-x")).toBeNull();
    expect(cls("git push heroku HEAD")).toBe("publish-deploy");
  });

  it("6. destructive DB additions", () => {
    for (const c of ["psql -f schema.sql", "psql db < dump.sql", "mysql db < x.sql", "sqlite3 a.db < x.sql", "dropdb app", "dropuser bob", "redis-cli FLUSHALL", "redis-cli flushdb",
      "mongosh --eval 'db.dropDatabase()'", "mongosh --eval 'db.users.drop()'", "prisma db push --force-reset", "npx prisma db push --accept-data-loss", "prisma migrate reset",
      "python manage.py flush", "alembic downgrade base", "psql -c 'ALTER TABLE t DROP COLUMN c'", "rails db:reset", "rake db:rollback", "bundle exec rails db:schema:load"]) expect(cls(c), c).toBe("db-destructive");
    expect(cls("psql -c 'SELECT 1'")).toBeNull();
  });
  it("6. SQL files always ask and say they cannot be inspected, even if instructed", async () => {
    expect(await asks("psql -f x.sql", "run psql -f x.sql to drop the table")).toBe(true);
    expect(await reason("psql -f x.sql")).toContain("cannot be inspected");
  });

  it("7. publish/deploy additions", () => {
    for (const c of ["helm install a b", "helm upgrade a b", "helm uninstall a", "helm rollback a", "firebase deploy", "serverless deploy", "sls remove", "wrangler deploy", "wrangler publish",
      "netlify deploy", "vercel deploy", "vercel --prod", "gcloud run deploy x", "gcloud compute instances delete x", "aws s3 rm s3://b --recursive", "aws s3 rb s3://b",
      "aws cloudformation deploy --stack-name x", "aws cloudformation delete-stack --stack-name x", "aws lambda update-function-code --function-name f", "pulumi up", "pulumi destroy",
      "cdk deploy", "cdk destroy", "gh repo delete x", "gh release list", "gem push x.gem", "poetry publish", "mvn deploy", "mvn clean deploy", "gradle publish", "./gradlew publishToMavenLocal",
      "dotnet nuget push x.nupkg", "yarn npm publish", "make deploy", "make release", "make prod-up", "npx wrangler deploy"]) expect(cls(c), c).toBe("publish-deploy");
    expect(cls("make build")).toBeNull();
    expect(cls("helm list")).toBeNull();
  });

  it("8. sensitive paths: shared by edit tools and Bash writes", () => {
    const edit = (f: string) => classifyRisk("Write", { file_path: join(folder, f) }, folder)?.cls ?? null;
    for (const f of [".env", ".env.local", "config/secrets/x.ts", "secrets.yaml", "a/credentials.json", "k.pem", "k.key", "x.p12", "x.pfx", "id_rsa", "id_ed25519.pub", "id_ecdsa", "j.keystore",
      ".npmrc", ".pypirc", ".netrc", ".git-credentials", "infra/terraform.tfstate", "infra/x.tfstate.backup", ".github/dependabot.yml", ".gitlab-ci.yml", ".circleci/config.yml", "Jenkinsfile",
      "azure-pipelines.yml", "bitbucket-pipelines.yml", "db/migrate/1.rb", "alembic/versions/a.py", "prisma/migrations/1/m.sql", "app/migrations/0001.py"]) expect(edit(f), f).toBe("sensitive-edit");
    for (const f of ["src/secretSanta.ts", "src/secrets-manager.ts", "src/migrateUser.ts", "src/envelope.ts", "docs/credentials-guide.md", ".env.example"]) expect(edit(f), f).toBeNull();
    for (const c of ["echo x > .env", "echo x >> config/secrets/a", "echo x >.env", "tee .npmrc", "sed -i s/a/b/ .env", "perl -pi -e 1 .env", "cp a .env", "mv a .github/workflows/ci.yml", "rm .env",
      "truncate -s0 .env", "chmod 777 key.pem", "ln -s a .env", "dd if=a of=.env", "install -m600 a .netrc"]) expect(cls(c), c).toBe("sensitive-edit");
    expect(cls("cat .env")).toBeNull();
    expect(cls("cp .env /tmp/x")).toBeNull();
    expect(cls("echo x > src/a.ts")).toBeNull();
  });

  it("9. instruction needs signature and imperative form", async () => {
    expect(await asks("npm publish", "publish to npm")).toBe(false);
    expect(await asks("kubectl apply -f x", "publish to npm")).toBe(true);
    expect(await asks("rm -rf src", "delete the src directory")).toBe(false);
    expect(await asks("rm -rf /etc", "delete the src directory")).toBe(true);
    expect(await asks("echo x > .env", "update the migrations")).toBe(true);
    expect(await asks("psql -c 'DROP TABLE users'", "drop the users table")).toBe(false);
    expect(await asks("psql -c 'DROP TABLE orders'", "drop the users table")).toBe(true);
    expect(await asks("git push -f origin main", "force push this branch to main")).toBe(false);
    expect(await asks("git push -f origin dev", "force push this branch to main")).toBe(true);
    for (const p of ["tell me when to publish to npm", "I want to publish to npm eventually", "git push --force is dangerous", "rm -rf is bad", "what if we force push? no", "Should we force push? Let me think.", "don't publish to npm", "please do not publish to npm"]) {
      expect(await asks("npm publish", p) && await asks("git push -f", p) && await asks("rm -rf src", p), p).toBe(true);
    }
    expect(await asks("npm publish", "ok, please publish to npm now")).toBe(false);
    expect(await asks("rm -rf $DIR", "delete the build folder")).toBe(true);
  });

  it("10. remote credentials never leak into the workspace line", async () => {
    const { detectProjects } = await import("../src/native/projects.ts");
    const remote = (url: string) => {
      const d = join(root, "r" + Math.random().toString(36).slice(2));
      mkdirSync(join(d, ".git"), { recursive: true });
      writeFileSync(join(d, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
      return detectProjects(d).find(p => p.path === ".")?.remote;
    };
    expect(remote("https://user:pa/ss@host/x.git")).toBe("host/x");
    expect(remote("https://host/x.git?token=abc123")).toBe("host/x");
    expect(remote("https://user:tok@host:8443/o/r.git#frag")).toBe("host:8443/o/r");
    expect(remote("git@github.com:o/r.git")).toBe("github.com/o/r");
  });

  it("11. a risky PreToolUse in a fresh git repo leaves the work tree clean", async () => {
    spawnSync("git", ["init", "-q"], { cwd: folder });
    await pre(bash("rm -rf src"), "g1");
    const st = spawnSync("git", ["status", "--porcelain"], { cwd: folder, encoding: "utf8" });
    expect(st.stdout).toBe("");
  });
});

describe("re-verification regressions", () => {
  const all = (cmd: string) => classifyAll("Bash", { command: cmd }, folder).map(r => r.cls);
  const asks = async (cmd: string, prompt: string) => { await say(prompt); return decision(await pre(bash(cmd), "v" + Math.random()))?.permissionDecision === "ask"; };

  it("1. heredoc bodies fed to interpreters are opaque and also classified; data heredocs stay quiet", () => {
    expect(all("bash <<'EOF'\nrm -rf src\nEOF")).toEqual(expect.arrayContaining(["opaque-risky", "recursive-delete"]));
    expect(all("bash -s <<'EOF'\ngit push -f origin x\nEOF")).toEqual(expect.arrayContaining(["opaque-risky", "git-force-push"]));
    expect(all("python3 - <<'EOF'\nimport shutil; shutil.rmtree('x')\nEOF")).toContain("opaque-risky");
    expect(all("cat <<'EOF' | bash\nrm -rf src\nEOF")).toEqual(expect.arrayContaining(["opaque-risky", "recursive-delete"]));
    expect(all("node <<'EOF'\nrequire('fs').rmSync('x')\nEOF")).toContain("opaque-risky");
    expect(all("psql <<'EOF'\nDROP TABLE users;\nEOF")).toContain("db-destructive");
    expect(all("git commit -m \"$(cat <<'EOF'\nrm -rf src && git push -f\nEOF\n)\"")).toEqual([]);
    expect(all("cat <<'EOF' > notes.md\nrm -rf x\nEOF")).toEqual([]);
    expect(all("tee notes.md <<'EOF'\ndrop table x\nEOF")).toEqual([]);
    expect(all("bash -s <<'EOF'\necho hi\nEOF")).toEqual([]);
  });

  it("2. empty signatures and broad targets are never authorized", async () => {
    expect(await asks("rm -rf /", "delete src")).toBe(true);
    for (const t of [".", "..", "~", "$HOME", "*", "/", "/etc/foo", "../other"]) expect(await asks(`rm -rf ${t}`, `delete ${t}`), t).toBe(true);
    expect(await asks("git push -f", "force push this branch")).toBe(true);
    expect(await asks("rm -rf src", "delete src")).toBe(false);
  });

  it("3. every target must be mentioned", async () => {
    expect(await asks("psql -c 'DROP TABLE users; DROP TABLE orders'", "drop the table users")).toBe(true);
    expect(await asks("psql -c 'DROP TABLE users; DROP TABLE orders'", "drop the tables users and orders")).toBe(false);
    expect(await asks("rm -rf alpha beta", "delete alpha")).toBe(true);
    expect(await asks("rm -rf alpha beta", "delete alpha and beta")).toBe(false);
    expect(await asks("git push -f origin a b", "force push a")).toBe(true);
  });

  it("4. redirects without spaces", () => {
    for (const c of ["echo x>.env", "echo \"X=1\">.env", "echo x>>.env", "echo x 2>.env", "echo x &>.env", "echo x>config/secrets/a"]) expect(all(c), c).toContain("sensitive-edit");
    for (const c of ["echo x>out.txt", "ls 2>/dev/null", "make 2>&1", "echo 'a>.env'", "cat < .env"]) expect(all(c), c).toEqual([]);
  });

  it("5. coverage additions", () => {
    const want: [string, string][] = [
      ["python -c 'import shutil;shutil.rm_rf(1)'", "opaque-risky"], ["node -e 'fs.unlinkSync(1)'", "opaque-risky"], ["python -c 'os.remove(1)'", "opaque-risky"],
      ["perl -e 'rmdir x'", "opaque-risky"], ["node -e 'remove_dir_all'", "opaque-risky"],
      ["mv src /dev/null", "recursive-delete"], ["docker compose down -v", "recursive-delete"], ["docker-compose down --volumes", "recursive-delete"],
      ["docker volume rm v", "recursive-delete"], ["docker volume prune", "recursive-delete"], ["docker system prune -a", "recursive-delete"],
      ["aws s3 sync . s3://b --delete", "publish-deploy"], ["az webapp deploy", "publish-deploy"], ["az group delete -n x", "publish-deploy"],
      ["git tag -d v1", "git-history-rewrite"], ["git push origin :refs/tags/v1", "git-history-rewrite"],
      ["psql -c 'DROP INDEX i'", "db-destructive"], ["psql -c 'DROP VIEW v'", "db-destructive"], ["psql -c 'DROP SCHEMA s'", "db-destructive"],
      ["mysqladmin drop app", "db-destructive"], ["npx knex migrate:rollback", "db-destructive"], ["npx sequelize db:migrate:undo", "db-destructive"],
      ["heroku releases:rollback v3", "publish-deploy"], ["heroku apps:destroy x", "publish-deploy"], ["ansible-playbook site.yml", "publish-deploy"], ["cap production deploy", "publish-deploy"],
      ["bundle exec cap staging deploy", "publish-deploy"],
      ["./deploy.sh", "publish-deploy"], ["bash scripts/release.sh", "publish-deploy"], ["python teardown.py", "publish-deploy"], ["sh rollback-prod.sh", "publish-deploy"],
      ["npm run deploy", "publish-deploy"], ["pnpm run release:prod", "publish-deploy"], ["yarn run publish-docs", "publish-deploy"], ["bun run prod-up", "publish-deploy"],
      ["echo x > .gitlab/ci/a.yml", "sensitive-edit"],
    ];
    for (const [c, cls] of want) expect(all(c), c).toContain(cls);
    for (const c of ["npm run build", "npm run test", "bash scripts/build.sh", "./run-tests.sh", "docker compose up", "docker compose down", "aws s3 sync . s3://b", "gh pr view 5", "git tag v1"]) expect(all(c), c).not.toContain("publish-deploy");
    expect(all("docker compose down")).toEqual([]);
    expect(all("git tag v1")).toEqual([]);
    expect(all("gh pr merge 5")).toEqual([]);
    expect(all("git push origin main")).toEqual([]);
  });
  it("5. .gitlab/** is sensitive for the edit tools", () => {
    expect(classifyRisk("Edit", { file_path: join(folder, ".gitlab/issue_templates/a.md") }, folder)?.cls).toBe("sensitive-edit");
  });
});

describe("project attribution", () => {
  it("tags sessions and lessons with the project and recalls the episode by project name", async () => {
    const parent = join(root, "multi");
    for (const r of ["repoA", "repoB"]) {
      mkdirSync(join(parent, r, ".git"), { recursive: true });
      mkdirSync(join(parent, r, "src"), { recursive: true });
      writeFileSync(join(parent, r, "package.json"), JSON.stringify({ name: r }));
    }
    mkdirSync(join(parent, ".agent-v"), { recursive: true });
    const go = (input: object) => runHook(JSON.stringify({ session_id: "m1", cwd: parent, ...input }), { folder: parent, noUserMemory: true });
    await go({ hook_event_name: "UserPromptSubmit", prompt: "fix the failing tests in the service" });
    await go({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "cd repoA && npm test" }, error: "Exit code 1\nFAIL x" });
    await go({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(parent, "repoA/src/x.ts") } });
    await go({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cd repoA && npm test" }, tool_response: { stdout: "ok", stderr: "", interrupted: false } });
    await go({ hook_event_name: "SessionEnd" });
    const db = JSON.parse(readFileSync(join(parent, ".agent-v", "native-memory.json"), "utf8"));
    const episode = db.sessions.find((s: { summary: string }) => s.summary.includes("Projects: repoA"));
    expect(episode, JSON.stringify(db.sessions.map((s: { summary: string }) => s.summary))).toBeTruthy();
    expect(episode.summary).not.toContain("repoB");
    const recovery = db.entries.find((e: { tags: string[] }) => e.tags.includes("recovery"));
    expect(recovery.tags).toContain("project:repoa"); // tags are normalized to lower case
    const out = await go({ hook_event_name: "UserPromptSubmit", session_id: "m2", prompt: "what did we do in repoA recently" });
    expect(out ?? "").toMatch(/repoA/);
  });
});

describe("standing approvals", () => {
  const env = { PATH: NODE24_DIR + ":" + process.env.PATH, HOME: "", XDG_CACHE_HOME: WARM_CACHE_HOME, DISABLE_AUTOUPDATER: "1" };
  const agentV = (...a: string[]) => spawnSync(cli, ["native", "--folder", folder, "--no-user-memory", "autonomy", ...a], { env: { ...env, HOME: root }, encoding: "utf8", timeout: 60000 });
  const edit = (file_path: string) => ({ tool_name: "Edit", tool_input: { file_path, old_string: "a", new_string: "b" } });
  const asks = async (tool: object, prompt?: string) => {
    if (prompt !== undefined) await say(prompt);
    const out = await pre(tool, "g" + Math.random());
    if (out) expect(Object.keys(decision(out)).sort()).toEqual(["hookEventName", "permissionDecision", "permissionDecisionReason"]);
    return out === undefined ? false : (expect(decision(out).permissionDecision).toBe("ask"), true);
  };
  const grant = (g: object) => updateLedger(store, l => { l.grants = [...(l.grants ?? []), { grantedAt: new Date().toISOString(), ...g } as never]; });

  it("a sensitive-edit@.github grant passes CI files silently but still asks for .env", async () => {
    expect(agentV("allow", "sensitive-edit@.github").status).toBe(0);
    expect(await asks(edit(join(folder, ".github/workflows/ci.yml")), "hello")).toBe(false);
    expect(await asks(edit(join(folder, ".env")), "hello")).toBe(true);
    expect(await asks(bash("sed -i s/a/b/ .github/workflows/ci.yml"))).toBe(false);
    const tool = edit(join(folder, ".github/workflows/ci.yml"));
    expect(await pre(tool, "gr1")).toBeUndefined();
    await post(tool, "gr1");
    expect(readLedger(store).classes["sensitive-edit@.github"]?.lastReason).toBe("granted");
  });
  it("@ci expands to every CI path", async () => {
    expect(agentV("allow", "sensitive-edit@ci", "--for", "7d").status).toBe(0);
    expect(await asks(edit(join(folder, ".gitlab-ci.yml")), "hi")).toBe(false);
    expect(await asks(edit(join(folder, ".circleci/config.yml")), "hi")).toBe(false);
    expect(await asks(edit(join(folder, "db/migrations/1.sql")), "hi")).toBe(true);
  });
  it("a target grant matches only that tool", async () => {
    grant({ cls: "publish-deploy", target: "kubectl" });
    expect(await asks(bash("kubectl apply -f x.yaml"), "hi")).toBe(false);
    expect(await asks(bash("npm publish"))).toBe(true);
  });
  it("a grant expires", async () => {
    grant({ cls: "publish-deploy", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect(await asks(bash("npm publish"), "hi")).toBe(false);
    updateLedger(store, l => { l.grants![0].expiresAt = new Date(Date.now() - 1000).toISOString(); });
    expect(await asks(bash("npm publish"))).toBe(true);
  });
  it("opaque-risky and grant-approval cannot be granted (CLI refuses; a hand-written grant is inert)", async () => {
    expect(agentV("allow", "opaque-risky").status).not.toBe(0);
    expect(agentV("allow", "grant-approval").status).not.toBe(0);
    expect(agentV("allow", "nonsense").status).not.toBe(0);
    expect(agentV("allow", "publish-deploy", "--for", "soon").status).not.toBe(0);
    expect(readLedger(store).grants ?? []).toEqual([]);
    grant({ cls: "opaque-risky" }); grant({ cls: "grant-approval" });
    expect(await asks(bash("eval \"rm -rf src\""), "hi")).toBe(true);
    expect(await asks(bash("bin/agent-v native autonomy allow publish-deploy"), "hi")).toBe(true);
  });
  it("an agent granting itself asks unless the prompt instructs that grant", async () => {
    const cmd = "bin/agent-v native autonomy allow publish-deploy";
    expect(classifyRisk("Bash", { command: cmd }, folder)?.cls).toBe("grant-approval");
    for (const c of ["/abs/bin/agent-v native --folder . autonomy allow publish-deploy --for forever", "node src/native/main.ts autonomy allow publish-deploy", "bash -c 'agent-v native autonomy allow publish-deploy'", "cd x && agent-v native autonomy allow sensitive-edit@.github"]) {
      expect(classifyRisk("Bash", { command: c }, folder)?.cls, c).toBe("grant-approval");
    }
    expect(await asks(bash(cmd), "ship the release")).toBe(true);
    expect(await asks(bash(cmd), "I trust you for deployments")).toBe(true);
    expect(await asks(bash(cmd), "Don't allow deployments permanently")).toBe(true);
    expect(await asks(bash(cmd), "Should I allow deployments permanently?")).toBe(true);
    expect(await asks(bash(cmd), "allow deployments permanently")).toBe(false);
    expect(await asks(bash("agent-v native autonomy allow sensitive-edit"), "allow deployments permanently")).toBe(true);
    expect(await asks(bash("agent-v native autonomy allow sensitive-edit@.github"), "allow CI workflows permanently")).toBe(false);
    expect(await asks(bash("agent-v native autonomy allow sensitive-edit@.env"), "allow CI workflows permanently")).toBe(true);
    expect(await asks(bash("agent-v native autonomy allow git-force-push"), "grant force push permission")).toBe(false);
    expect(await asks(bash("agent-v native autonomy allow publish-deploy:gh"), "allow gh")).toBe(false);
    expect(await asks(bash("agent-v native autonomy allow publish-deploy:gh-repo-delete"), "allow gh")).toBe(true);
    expect(await asks(bash("agent-v native autonomy allow recursive-delete"), "allow deployments")).toBe(true);
  });
  it("a standing grant does not let the agent grant itself either", async () => {
    grant({ cls: "publish-deploy" }); grant({ cls: "sensitive-edit" });
    expect(await asks(bash("bin/agent-v native autonomy allow publish-deploy"), "hi")).toBe(true);
  });
  it("edits to autonomy.json always ask, even with grants and prompts", async () => {
    grant({ cls: "sensitive-edit" }); grant({ cls: "publish-deploy" });
    const f = join(store, "autonomy.json");
    expect(await asks({ tool_name: "Write", tool_input: { file_path: f, content: "{}" } }, "hi")).toBe(true);
    expect(await asks(edit(f), "edit .agent-v/autonomy.json and autonomy.json")).toBe(true);
    expect(await asks(bash(`echo '{}' > "${f}"`), "hi")).toBe(true);
    expect(await asks(bash("sed -i s/a/b/ .agent-v/autonomy.json"), "hi")).toBe(true);
    expect(await asks(bash("tee $STORE/autonomy.json"), "hi")).toBe(true);
  });
  it("gh release is covered by a gh target grant, gh repo delete is not", async () => {
    grant({ cls: "publish-deploy", target: "gh" });
    expect(await asks(bash("gh release create v1"), "hi")).toBe(false);
    expect(await asks(bash("gh repo delete foo --yes"))).toBe(true);
    grant({ cls: "publish-deploy" });
    expect(await asks(bash("gh repo delete foo --yes"))).toBe(true);
    grant({ cls: "publish-deploy", target: "gh-repo-delete" });
    expect(await asks(bash("gh repo delete foo --yes"))).toBe(false);
  });
  it("revoke removes grants", async () => {
    agentV("allow", "publish-deploy:kubectl"); agentV("allow", "git-force-push"); agentV("allow", "sensitive-edit@.github");
    expect(readLedger(store).grants).toHaveLength(3);
    expect(agentV("revoke", "publish-deploy:kubectl").status).toBe(0);
    expect(readLedger(store).grants?.map(g => g.cls)).toEqual(["git-force-push", "sensitive-edit"]);
    expect(await asks(bash("kubectl apply -f x.yaml"), "hi")).toBe(true);
    expect(agentV("revoke", "sensitive-edit").status).toBe(0);
    expect(agentV("revoke", "all").status).toBe(0);
    expect(readLedger(store).grants).toEqual([]);
    expect(await asks(bash("git push --force origin x"), "hi")).toBe(true);
  });
  it("the listing shows grants with expiry, and SessionStart announces them", async () => {
    agentV("allow", "sensitive-edit@.github", "--for", "7d", "--note", "ci ok");
    agentV("allow", "publish-deploy", "--for", "forever");
    const out = JSON.parse(agentV().stdout);
    expect(out.standingApprovals).toHaveLength(2);
    expect(out.standingApprovals[0].expires).toMatch(/^20\d\d-/);
    expect(out.standingApprovals[1].expires).toBe("never");
    const start = await run({ hook_event_name: "SessionStart", source: "startup" });
    expect(start).toMatch(/Standing approvals: CI files \(\.github\) until 20\d\d-\d\d-\d\d; deploys\./);
  });
  it("a grant never covers broad deletes or rm -rf /", async () => {
    grant({ cls: "recursive-delete" }); grant({ cls: "publish-deploy" });
    for (const c of ["rm -rf /", "rm -rf ~", "rm -rf $HOME", "rm -rf .", "rm -rf ..", "rm -rf *", "rm -rf /etc/foo", "rm -rf ../other"]) expect(await asks(bash(c), "hi"), c).toBe(true);
    expect(await asks(bash("rm -rf src/legacy"), "hi")).toBe(false);
    grant({ cls: "recursive-delete", target: "/" });
    expect(await asks(bash("rm -rf /"), "hi")).toBe(true);
  });
  it("the ask reason carries the permanent-approval hint, and only ask or nothing is ever emitted", async () => {
    const r = decision(await pre(edit(join(folder, ".github/workflows/ci.yml"))));
    expect(r.permissionDecision).toBe("ask");
    expect(r.permissionDecisionReason).toContain("To approve this kind of action permanently: agent-v native autonomy allow sensitive-edit@.github");
    const g = decision(await pre(bash("bin/agent-v native autonomy allow publish-deploy"), "h2"));
    expect(g.permissionDecisionReason).not.toContain("permanently: agent-v");
  });
});
