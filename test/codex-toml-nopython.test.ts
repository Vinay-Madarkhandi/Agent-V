// The no-Python path (macOS system python3 is 3.9, no tomllib): line-based edits, refused when unsafe.
process.env.AGENT_V_PYTHON = "none";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCodexToml } from "../src/native/codex-project.ts";
import { removeCodexToml } from "../src/native/install.ts";

const ID = "agent_v_native";
const server = (folder: string) => ({ command: "/opt/agent-v/bin/agent-v", args: ["native", "--folder", folder, "mcp"] });
let dir: string, file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "av-toml-")); file = join(dir, "config.toml"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("registerCodexToml without a TOML-capable Python", () => {
  it("appends our table and preserves everything else, then is idempotent", () => {
    const other = '# mine\n[mcp_servers.other]\ncommand = "other"\n\n[projects."/x"]\ntrust_level = "trusted"\n';
    writeFileSync(file, other);
    registerCodexToml(file, ID, server("/a"));
    const text = readFileSync(file, "utf8");
    expect(text.startsWith(other)).toBe(true);
    expect(text).toContain(`[mcp_servers.${ID}]\ncommand = "/opt/agent-v/bin/agent-v"\nargs = ["native","--folder","/a","mcp"]\n`);
    registerCodexToml(file, ID, server("/a"));
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("updates our table in place, keeping extra keys, sub-tables and other tables", () => {
    writeFileSync(file, [
      "# custom", "[mcp_servers.other]", 'command = "other"', "", `[mcp_servers.${ID}]`, "startup_timeout_sec = 30",
      'command = "/old/agent-v"', 'args = ["native", "--folder", "/old", "mcp"]', "", `[mcp_servers.${ID}.env]`, 'K = "v"', "", '[projects."/x"]', 'trust_level = "trusted"', "",
    ].join("\n"));
    registerCodexToml(file, ID, server("/new"));
    const text = readFileSync(file, "utf8");
    expect(text).toContain("startup_timeout_sec = 30");
    expect(text).toContain('args = ["native","--folder","/new","mcp"]');
    expect(text).not.toContain("/old");
    expect(text).toContain(`[mcp_servers.${ID}.env]\nK = "v"`);
    expect(text).toContain('[mcp_servers.other]\ncommand = "other"');
    expect(text).toContain('[projects."/x"]\ntrust_level = "trusted"');
  });

  it("refuses when the name is used by something that is not ours", () => {
    const foreign = `[mcp_servers.${ID}]\ncommand = "someone-else"\nargs = ["serve"]\n`;
    writeFileSync(file, foreign);
    expect(() => registerCodexToml(file, ID, server("/a"))).toThrow(/already in use/);
    expect(readFileSync(file, "utf8")).toBe(foreign);
  });

  it("refuses files with multi-line strings and leaves them untouched", () => {
    for (const q of ['"""', "'''"]) {
      const text = `note = ${q}\n[mcp_servers.${ID}]\n${q}\n`;
      writeFileSync(file, text);
      expect(() => registerCodexToml(file, ID, server("/a"))).toThrow(/could not validate TOML/);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });

  it("uninstall removes only our table and sub-tables, or deletes a file that held nothing else", () => {
    writeFileSync(file, '[mcp_servers.other]\ncommand = "other"\n');
    registerCodexToml(file, ID, server("/a"));
    expect(removeCodexToml(file)).toBe("removed");
    expect(readFileSync(file, "utf8")).toBe('[mcp_servers.other]\ncommand = "other"\n');
    writeFileSync(file, "");
    registerCodexToml(file, ID, server("/a"));
    expect(removeCodexToml(file)).toBe("deleted");
  });
});
