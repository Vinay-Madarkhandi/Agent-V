import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectProjects, formatWorkspace, loadWorkspace, projectOf } from "../src/native/projects.ts";
import { NativeStore } from "../src/native/store.ts";
import { resolveProjectFolder, storeDirFor } from "../src/native/working.ts";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "av-ws-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const IGNORE = "# Agent V local memory; never committed\n*\n";
const gitInstalled = spawnSync("git", ["--version"]).status === 0;
const touchStore = (folder: string) => {
  const dir = storeDirFor(folder);
  new NativeStore(dir, folder, "folder").update(() => undefined);
  return dir;
};
const fakeRepo = (dir: string, remote?: string) => {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "config"), remote ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n` : "[core]\n");
};

describe("workspace", () => {
  it.skipIf(!gitInstalled)("store in a git repo ignores itself", () => {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const dir = touchStore(root);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(IGNORE);
    const status = spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: root, encoding: "utf8" }).stdout;
    expect(status).not.toContain(".agent-v");
  });

  it("works without git anywhere", () => {
    const sub = join(root, "a", "b");
    mkdirSync(sub, { recursive: true });
    expect(resolveProjectFolder(sub)).toBe(sub);
    const dir = touchStore(sub);
    expect(existsSync(join(dir, "native-memory.json"))).toBe(true);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(IGNORE);
  });

  it("parent of two repos: detects both, strips credentials, maps files", () => {
    fakeRepo(join(root, "repoA"), "https://user:tok@github.com/acme/a.git");
    fakeRepo(join(root, "repoB"), "git@github.com:acme/b.git");
    mkdirSync(join(root, "repoA", "src"), { recursive: true });
    expect(resolveProjectFolder(root)).toBe(root);
    const projects = detectProjects(root);
    const a = projects.find(p => p.path === "repoA")!, b = projects.find(p => p.path === "repoB")!;
    expect(a.remote).toBe("github.com/acme/a");
    expect(b.remote).toBe("github.com/acme/b");
    expect(JSON.stringify(projects)).not.toMatch(/tok|user:/);
    expect(projectOf(projects, "repoA/src/x.ts")?.name).toBe("repoA");
    expect(projectOf(projects, "other/y.ts")?.path).toBe(".");
    expect(formatWorkspace(projects)).toContain("repoA (git, git: github.com/acme/a)".replace("git, git:", "git:"));
    const dir = touchStore(root);
    expect(loadWorkspace(root, dir).length).toBe(3);
    expect(existsSync(join(dir, "workspace.json"))).toBe(true);
  });

  it("existing parent store wins over inner git root; otherwise the repo", () => {
    fakeRepo(join(root, "repoA"));
    const src = join(root, "repoA", "src");
    mkdirSync(src, { recursive: true });
    expect(resolveProjectFolder(src)).toBe(join(root, "repoA"));
    touchStore(root);
    expect(resolveProjectFolder(src)).toBe(root);
  });

  it("does not overwrite a user-edited .gitignore", () => {
    const dir = storeDirFor(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "custom\n");
    touchStore(root);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("custom\n");
  });

  it("formatWorkspace is empty for a bare folder", () => {
    expect(formatWorkspace(detectProjects(root))).toBe("");
  });
});
