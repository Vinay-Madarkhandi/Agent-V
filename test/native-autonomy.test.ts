import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyRisk, instructs, readLedger, updateLedger } from "../src/native/autonomy.ts";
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
    ["git push origin +feat", "git-force-push"], ["git push origin main", "git-push-protected"], ["git push origin HEAD:master", "git-push-protected"],
    ["git push origin release/1.2", "git-push-protected"], ["git push origin feature-x", null], ["git push", null],
    ["git reset --hard HEAD~1", "git-history-rewrite"], ["git reset --soft HEAD~1", null], ["git clean -fdx", "git-history-rewrite"],
    ["git checkout -- .", "git-history-rewrite"], ["git restore .", "git-history-rewrite"], ["git branch -D old", "git-history-rewrite"], ["git branch -d old", null],
    ["git status", null], ["git commit -m 'rm -rf / && git push -f'", null],
    ["rm -rf src/legacy", "recursive-delete"], ["rm -rf node_modules", null], ["rm -rf dist build", null], ["rm -rf /tmp/x", null], ["rm file.txt", null],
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
    await say("deploy to prod");
    expect(await pre(bash("npm publish"), "a")).toBeUndefined();
    expect(decision(await pre(bash("psql -c 'DROP TABLE users'"), "b"))?.permissionDecision).toBe("ask");
    expect(decision(await pre(bash("rm -rf src"), "c"))?.permissionDecision).toBe("ask");
  });
  it("instructs() is conservative", () => {
    expect(instructs("drop the users table", "db-destructive")).toBe(true);
    expect(instructs("delete the build folder", "recursive-delete")).toBe(true);
    expect(instructs("update the CI workflow", "sensitive-edit")).toBe(true);
    expect(instructs("discard my changes", "git-history-rewrite")).toBe(true);
    expect(instructs("publish the package", "publish-deploy")).toBe(true);
    expect(instructs("should I force push to main?", "git-force-push")).toBe(false);
    expect(instructs("never force push to main", "git-force-push")).toBe(false);
    expect(instructs("fix the bug", "recursive-delete")).toBe(false);
    expect(instructs("", "git-force-push")).toBe(false);
  });
  it("never outputs allow or deny", async () => {
    for (const c of ["rm -rf src", "git push -f", "npm publish", "ls"]) {
      const out = await pre(bash(c), "x" + c);
      if (out) expect(out).not.toMatch(/"allow"|"deny"|"defer"/);
    }
    await say("rm -rf src and force push and publish");
    for (const c of ["rm -rf src", "git push -f"]) expect(await pre(bash(c), "y" + c)).toBeUndefined();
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
