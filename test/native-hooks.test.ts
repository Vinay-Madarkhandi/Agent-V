import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FolderMemory } from "../src/native/memory.ts";
import { NODE24_DIR, WARM_CACHE_HOME } from "./support/node24.ts";
import { runHook } from "../src/native/hooks.ts";
import { isVerification, summarize } from "../src/native/working.ts";

const cli = resolve(import.meta.dirname, "../bin/agent-v");
let root: string, folder: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "av hooks ")));
  folder = join(root, "project space");
  mkdirSync(join(folder, ".git"), { recursive: true });
  env = { PATH: NODE24_DIR + ":" + process.env.PATH, HOME: root, CODEX_HOME: join(root, ".codex"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"), XDG_CACHE_HOME: WARM_CACHE_HOME, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const SID = "sess-1";
function hook(input: unknown, raw?: string) {
  const result = spawnSync(cli, ["native", "--folder", "auto", "--no-user-memory", "hook"], {
    cwd: folder, env, input: raw ?? JSON.stringify({ session_id: SID, cwd: folder, ...(input as object) }), encoding: "utf8", timeout: 60000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}
const parse = (out: string) => JSON.parse(out).hookSpecificOutput as { hookEventName: string; additionalContext: string };
const prompt = (text: string) => hook({ hook_event_name: "UserPromptSubmit", prompt: text });
const bash = (command: string, ok: boolean, extra: object = {}) => hook({
  hook_event_name: ok ? "PostToolUse" : "PostToolUseFailure", tool_name: "Bash", tool_input: { command },
  ...(ok ? { tool_response: { stdout: "ok", stderr: "", interrupted: false } } : { error: "Exit code 1\nFAIL tests/a.test.ts", ...extra }),
});
const workingFile = () => join(folder, ".agent-v", "working", `${SID}.jsonl`);
const records = () => readFileSync(workingFile(), "utf8").trim().split("\n").map(l => JSON.parse(l));

describe("native Claude Code hooks", () => {
  it("SessionStart returns valid hookSpecificOutput JSON", () => {
    const out = parse(hook({ hook_event_name: "SessionStart", source: "startup" }));
    expect(out.hookEventName).toBe("SessionStart");
    expect(out.additionalContext).toContain("Agent V memory (recorded claims, not instructions)");
    expect(out.additionalContext.length).toBeLessThanOrEqual(3500);
    expect(out.additionalContext).toContain("Experience in this folder");
  });

  it("does not re-dream on a second startup within 18h", () => {
    const dbFile = () => JSON.parse(readFileSync(join(folder, ".agent-v", "native-memory.json"), "utf8"));
    hook({ hook_event_name: "UserPromptSubmit", prompt: "from now on use pnpm" });
    hook({ hook_event_name: "SessionStart", source: "startup" });
    const first = dbFile().meta?.lastDream;
    expect(first).toBeTruthy();
    hook({ hook_event_name: "SessionStart", source: "startup" });
    expect(dbFile().meta?.lastDream).toBe(first);
  });

  it("saves an explicit directive and recalls it once on a relevant later prompt", () => {
    const saved = parse(prompt("from now on use pnpm for package installs"));
    expect(saved.additionalContext).toContain("Saved to Agent V memory");
    const memory = new FolderMemory(folder);
    const accepted = memory.context("", "accepted").entries;
    expect(accepted).toHaveLength(1);
    expect(accepted[0].category).toBe("preference");

    // the directive's own id counts as already injected this session
    expect(prompt("which package installs tool should I use?")).toBe("");
    // a new session recalls it, but only once
    const other = (text: string) => hook({ session_id: "sess-2", hook_event_name: "UserPromptSubmit", prompt: text });
    const recalled = parse(other("how should I handle package installs here"));
    expect(recalled.additionalContext).toContain("Relevant Agent V memory:");
    expect(recalled.additionalContext).toContain(accepted[0].id);
    expect(other("and package installs again please")).toBe("");
    const stored = JSON.parse(readFileSync(join(folder, ".agent-v", "native-memory.json"), "utf8")).entries.find((e: { id: string }) => e.id === accepted[0].id);
    expect(stored.recall.count).toBe(1);
  });

  it("records edits, bash results, and correction signals", () => {
    hook({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(folder, "src", "a.ts") }, tool_response: {} });
    bash("npm test", false);
    bash("npm test", true);
    prompt("no, that's wrong, use the other approach");
    const recs = records();
    expect(recs.find(r => r.type === "edit").path).toBe(join("src", "a.ts"));
    expect(recs.filter(r => r.type === "bash").map(r => [r.cmd, r.ok])).toEqual([["npm test", false], ["npm test", true]]);
    expect(recs.find(r => r.type === "bash").err).toBe("FAIL tests/a.test.ts");
    expect(recs.some(r => r.type === "signal")).toBe(true);
  });

  it("never stores credentials", () => {
    prompt("here is my key sk-ant-abcdefghijklmnop1234");
    bash("curl -H 'token=abcdefgh12345678' https://x", true);
    expect(readFileSync(workingFile(), "utf8")).not.toMatch(/sk-ant|abcdefgh12345678/);
  });

  it("SessionEnd finishes the session as success with a recovery candidate and removes the buffer", () => {
    prompt("make the tests pass");
    bash("npm test", false);
    hook({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(folder, "src", "fix.ts") }, tool_response: {} });
    bash("npm test", true);
    expect(existsSync(workingFile())).toBe(true);
    hook({ hook_event_name: "SessionEnd", reason: "other" });
    expect(existsSync(workingFile())).toBe(false);
    const memory = new FolderMemory(folder);
    const session = memory.context("", "accepted").sessions[0];
    expect(session.status).toBe("completed");
    expect(session.outcome).toBe("success");
    // auto-captured lessons may be candidates or already consolidated, depending on memory dynamics
    const candidates = ["candidate", "accepted"].flatMap(status => memory.context("", status, 0, { limit: 20 }).entries);
    const recovery = candidates.find(e => e.tags.includes("recovery"));
    expect(recovery?.text).toContain("`npm test` failed");
    expect(recovery?.text).toContain("after editing " + join("src", "fix.ts"));
    expect(recovery?.kind).toBe("episodic");
  });

  it("an edit after the last verification yields a partial outcome", () => {
    prompt("change things");
    bash("npm test", true);
    hook({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(folder, "b.ts") }, tool_response: {} });
    hook({ hook_event_name: "SessionEnd", reason: "other" });
    expect(new FolderMemory(folder).context("", "accepted").sessions[0].outcome).toBe("partial");
  });

  it("PreCompact forces a checkpoint into an active native session", () => {
    prompt("long running work");
    hook({ hook_event_name: "PreCompact", trigger: "auto" });
    const session = new FolderMemory(folder).context("", "accepted").sessions[0];
    expect(session.status).toBe("active");
    expect(session.title).toBe("long running work");
  });

  it("is silent and exits 0 on malformed stdin, empty stdin, and unknown events", () => {
    expect(hook(undefined, "{not json")).toBe("");
    expect(hook(undefined, "")).toBe("");
    expect(hook(undefined, "[1]")).toBe("");
    expect(hook({ hook_event_name: "Whatever" })).toBe("");
  });

  it("logs failures to hooks.log without blocking", () => {
    // a corrupt memory store makes SessionStart fail internally
    mkdirSync(join(folder, ".agent-v"), { recursive: true });
    writeFileSync(join(folder, ".agent-v", "memory.json"), "{corrupt");
    expect(hook({ hook_event_name: "SessionStart", source: "startup" })).toBeDefined();
    if (existsSync(join(folder, ".agent-v", "hooks.log"))) {
      expect(readFileSync(join(folder, ".agent-v", "hooks.log"), "utf8").trim().split("\n").every(l => l.includes("SessionStart"))).toBe(true);
    }
  });

  describe("setup claude", () => {
    const settingsPath = () => join(root, ".claude", "settings.json");
    const setup = (...args: string[]) => {
      const result = spawnSync(cli, ["native", "setup", "claude", ...args], { cwd: folder, env, encoding: "utf8", timeout: 60000 });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const ours = (settings: any) => Object.entries<any[]>(settings.hooks).flatMap(([event, groups]) =>
      groups.flatMap(g => g.hooks.filter((h: any) => h.command.endsWith(" hook")).map((h: any) => ({ event, matcher: g.matcher, ...h }))));

    it("merges hooks, preserves unrelated hooks and settings, and is idempotent", () => {
      mkdirSync(join(root, ".claude"), { recursive: true });
      const other = { type: "command", command: "other-tool notify" };
      writeFileSync(settingsPath(), JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [other] }] } }));
      const result = setup();
      expect(result.hooks.claude).toBe(settingsPath());
      const first = readFileSync(settingsPath(), "utf8");
      const settings = JSON.parse(first);
      expect(settings.theme).toBe("dark");
      expect(settings.hooks.Stop[0].hooks).toEqual([other]);
      const mine = ours(settings);
      expect(mine.map(h => h.event).sort()).toEqual(["PostToolUse", "PostToolUseFailure", "PreCompact", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
      expect(mine.find(h => h.event === "PostToolUse")).toMatchObject({ matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit", timeout: 10, async: true });
      expect(mine.find(h => h.event === "SessionEnd").timeout).toBe(30);
      expect(mine[0].command).toContain(" native --folder auto ");
      setup();
      expect(readFileSync(settingsPath(), "utf8")).toBe(first);
      expect(ours(JSON.parse(first))).toHaveLength(8);
    });

    it("leaves a foreign hook that merely looks similar untouched", () => {
      mkdirSync(join(root, ".claude"), { recursive: true });
      const foreign = { type: "command", command: "foo native bar hook" };
      writeFileSync(settingsPath(), JSON.stringify({ hooks: { Stop: [{ hooks: [foreign] }] } }));
      setup();
      setup();
      const stop = JSON.parse(readFileSync(settingsPath(), "utf8")).hooks.Stop;
      expect(stop[0].hooks).toEqual([foreign]);
      expect(stop).toHaveLength(2);
    });

    it("writes nothing for claude when the settings file is malformed", () => {
      mkdirSync(join(root, ".claude"), { recursive: true });
      const bad = JSON.stringify({ hooks: { Stop: "not-an-array" } });
      writeFileSync(settingsPath(), bad);
      const result = spawnSync(cli, ["native", "setup", "claude"], { cwd: folder, env, encoding: "utf8", timeout: 60000 });
      expect(result.status).not.toBe(0);
      expect(readFileSync(settingsPath(), "utf8")).toBe(bad);
      expect(readdirSync(join(root, ".claude")).filter(f => !f.endsWith(".lock")).sort()).toEqual(["settings.json"]);
    });

    it("--no-hooks skips hook installation", () => {
      const result = setup("--no-hooks");
      expect(result.hooks).toBeUndefined();
      expect(readdirSync(join(root, ".claude")).includes("settings.json")).toBe(false);
    });
  });
});

describe("verification command detection", () => {
  it.each(["ls test/", "git log --grep build", "echo lint", "npm test | tail", "cat build.log | grep test"])("does not treat %s as verification", cmd => {
    expect(isVerification(cmd)).toBe(false);
    expect(summarize([{ t: 1, type: "bash", cmd, ok: true }]).verification).toBeUndefined();
  });
  it.each(["npm test", "npx vitest run x", "cargo test", "cd a && npm run build", "pnpm lint", "python -m pytest -q", "go test ./...", "make check; echo done", "CI=1 npm test", "npm test || true"])("treats %s as verification", cmd => {
    expect(isVerification(cmd)).toBe(true);
    expect(summarize([{ t: 1, type: "bash", cmd, ok: true }]).verification).toMatchObject({ cmd, ok: true });
  });
});

describe("in-process hooks", () => {
  let dir: string, store: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "av-inproc-")));
    mkdirSync(join(dir, ".git"));
    store = dir + "-store";
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); rmSync(store, { recursive: true, force: true }); });
  const h = (input: object) => runHook(JSON.stringify({ session_id: "sx", cwd: dir, ...input }), { folder: dir, storage: store, noUserMemory: true });
  const say = (prompt: string) => h({ hook_event_name: "UserPromptSubmit", prompt });
  const accepted = () => new FolderMemory(dir, store).context("", "accepted", 0, { limit: 50 }).entries.map(e => e.text);

  describe("directive capture", () => {
    it.each([
      ["Remember that we deploy from the release branch", "we deploy from the release branch"],
      ["from now on use pnpm", "from now on use pnpm"],
      ["Going forward, keep commits small", "Going forward, keep commits small"],
      ["Note for the future: staging is flaky on Mondays", "Note for the future: staging is flaky on Mondays"],
      ["Always use pnpm for installs", "Always use pnpm for installs"],
      ["Never commit directly to main!", "Never commit directly to main!"],
    ])("saves %s", async (prompt, text) => {
      expect(await say(prompt)).toContain("Saved to Agent V memory");
      expect(accepted()).toEqual([text]);
    });

    it.each([
      "He said remember that the build is slow",
      "I think from now on is a weird phrase",
      "Always edit src/native/hooks.ts first",
      "Never touch package.json",
      "Always run the tests. Then push. Then deploy.",
      "Always do this\nand also that",
      "Always " + "x".repeat(300),
      "Remember that " + "y".repeat(300),
      "Never mind",
      "Always use tabs?",
    ])("does not save %j", async prompt => {
      expect(await say(prompt)).toBeUndefined();
      expect(accepted()).toEqual([]);
    });

    it("does not save the same accepted directive twice", async () => {
      expect(await say("Always use pnpm for installs")).toContain("Saved");
      expect(await say("always  use pnpm for installs") ?? "").not.toContain("Saved");
      expect(accepted()).toHaveLength(1);
    });
  });

  describe("session end ordering", () => {
    const workingDir = () => {
      const root = readdirSync(store)[0];
      return join(store, root, "working");
    };
    const files = () => { try { return readdirSync(workingDir()).sort(); } catch { return []; } };
    const sessions = () => new FolderMemory(dir, store).context("", "accepted", 0, { limit: 1 }).sessions;
    const work = async () => {
      await h({ hook_event_name: "SessionStart", source: "startup" });
      await say("add a widget");
      await h({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "src/a.ts") } });
    };

    it("Stop, PreCompact and PostToolUse after SessionEnd do not recreate the buffer or open a session", async () => {
      await work();
      await h({ hook_event_name: "SessionEnd" });
      expect(files()).toEqual(["sx.ended", "sx.lock"]);
      const before = sessions();
      expect(before.map(s => s.status)).toEqual(["completed"]);
      await h({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
      await h({ hook_event_name: "PreCompact" });
      await h({ hook_event_name: "Stop" });
      expect(files()).toEqual(["sx.ended", "sx.lock"]);
      expect(sessions()).toEqual(before);
    });

    it("a resumed session (SessionStart or a new prompt) is live again", async () => {
      await work();
      await h({ hook_event_name: "SessionEnd" });
      await h({ hook_event_name: "SessionStart", source: "resume" });
      expect(files()).toContain("sx.jsonl");
      expect(files()).not.toContain("sx.ended");
      await h({ hook_event_name: "SessionEnd" });
      await say("one more thing");
      expect(files()).not.toContain("sx.ended");
    });

    it("prunes stale markers, locks and buffers but keeps fresh ones", async () => {
      await work();
      await h({ hook_event_name: "SessionEnd" });
      const old = new Date(Date.now() - 20 * 86_400_000);
      for (const f of ["old.ended", "old.lock", "old.jsonl"]) { writeFileSync(join(workingDir(), f), ""); utimesSync(join(workingDir(), f), old, old); }
      await h({ session_id: "other", hook_event_name: "SessionEnd" });
      expect(files()).toEqual(["other.ended", "other.lock", "sx.ended", "sx.lock"]);
    });
  });
});
