// Test evidence analysis (Phase 3, ME-03 / L15 / ME-10). Pure functions over source text and test
// results; a project-specific ADAPTER knows the language's test identity and assertion idioms. Java
// (JUnit 4/5, AssertJ, Hamcrest, Mockito, MockMvc, WebTestClient) is implemented first; the Supervisor
// itself is language-neutral: with no applicable adapter, test evidence fails closed (not "unknown = ok").
//
// What static analysis CAN establish: a test's exact identity, its source location, whether it is
// disabled, whether its body (or a same-class helper it calls) contains assertion-like checks, and
// whether it is new or changed since the baseline. What it CANNOT establish: that those checks verify
// the behaviour an acceptance criterion describes. That needs an independent semantic assessment
// (the reviewer's per-criterion coverage confirmation), recorded with its limits.
import { createHash } from "node:crypto";
import type { TestCaseResult } from "../state.ts";

export interface TestMethod {
  /** `<package>.<Outer$Inner>#<method>` — the same identity the result adapter produces. */
  id: string;
  className: string;
  method: string;
  path: string;
  line: number;
  disabled: boolean;
  /** Assertion-like checks in the body, plus those in same-class helper methods it calls (one level). */
  assertions: number;
  /** Hash of the normalized body: detects a changed test. */
  bodyHash: string;
}

export interface TestAdapter {
  readonly name: string;
  /** Source files this adapter parses. */
  handles(path: string): boolean;
  parse(path: string, src: string): TestMethod[];
  /** Identity of an executed result, comparable with TestMethod.id. */
  resultId(r: TestCaseResult): string;
}

// Assertion APIs only (JUnit, AssertJ, Hamcrest, Mockito, MockMvc, WebTestClient, BDD). A user method that merely
// starts with "expect"/"assert" is NOT a check by name; same-class helpers are credited by their own bodies.
const ASSERTION = /\b(assert(?:Equals|NotEquals|True|False|Null|NotNull|Same|NotSame|ArrayEquals|IterableEquals|LinesMatch|Throws|ThrowsExactly|DoesNotThrow|All|Timeout|TimeoutPreemptively|That|InstanceOf)|verify|verifyNoInteractions|verifyNoMoreInteractions|andExpect|expectThrows|expectStatus|expectBody|expectHeader|fail|then)\s*\(/g;
const TEST_ANN = /@(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b/;
// Matched against the ORIGINAL annotation text (string literals intact), so `@EnabledIf("false")` is recognized.
const DISABLED_ANN = /@(Disabled|Ignore|DisabledIf\w*)\b|@EnabledIf\w*\s*\(\s*"false"\s*\)/;
// An unconditional abort in the body: the test always reports "skipped" (matched on scrubbed code).
const ALWAYS_ABORTS = /\b(assumeTrue\s*\(\s*false\s*\)|assumeFalse\s*\(\s*true\s*\)|Assumptions\s*\.\s*abort\s*\()/;

/** Blank out comments and string/char literals (keeping offsets and newlines) so braces and regexes are reliable. */
function scrub(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") { out += " "; i++; } continue; }
    if (c === "/" && n === "*") { while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { out += src[i] === "\n" ? "\n" : " "; i++; } out += "  "; i += 2; continue; }
    if (c === '"' && src.startsWith('"""', i)) { out += '"""'; i += 3; while (i < src.length && !src.startsWith('"""', i)) { out += src[i] === "\n" ? "\n" : " "; i++; } out += '"""'; i += 3; continue; }
    if (c === '"' || c === "'") { const q = c; out += q; i++; while (i < src.length && src[i] !== q && src[i] !== "\n") { if (src[i] === "\\") { out += " "; i++; } out += " "; i++; } out += q; i++; continue; }
    out += c; i++;
  }
  return out;
}

const lineAt = (s: string, off: number) => s.slice(0, off).split("\n").length;
const count = (re: RegExp, s: string) => (s.match(new RegExp(re.source, "g")) ?? []).length;
function blockEnd(s: string, open: number): number {
  let d = 0;
  for (let i = open; i < s.length; i++) { if (s[i] === "{") d++; else if (s[i] === "}" && --d === 0) return i; }
  return s.length - 1;
}

/** Parse JUnit test methods from one Java source file (nested classes supported, one level of helpers). */
export function parseJavaTests(path: string, src: string): TestMethod[] {
  const s = scrub(src);
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(s)?.[1];
  // class declarations with their body ranges, to name methods by their innermost class
  const classes: { name: string; start: number; end: number; disabled: boolean }[] = [];
  for (const m of s.matchAll(/\b(class|record|enum|interface)\s+(\w+)[^{;]*\{/g)) {
    const open = m.index! + m[0].length - 1;
    const pre = s.slice(Math.max(0, m.index! - 300), m.index!);
    const annotations = pre.split(/[;}]/).pop() ?? "";
    const rawAnnotations = src.slice(m.index! - annotations.length, m.index!);
    classes.push({ name: m[2], start: open, end: blockEnd(s, open), disabled: DISABLED_ANN.test(rawAnnotations) });
  }
  const enclosing = (off: number) => classes.filter((c) => off > c.start && off < c.end).sort((a, b) => a.start - b.start);
  // every method: annotations block, name, body
  const methods: { name: string; annotations: string; bodyStart: number; bodyEnd: number; at: number }[] = [];
  const re = /((?:@\w+(?:\([^)]*\))?\s*)*)(?:(?:public|protected|private|static|final|synchronized|default|abstract)\s+)*(?:<[^>]+>\s*)?[\w.<>[\],?\s]+?\s+(\w+)\s*\([^)]*\)\s*(?:throws\s+[\w.,\s]+)?\{/g;
  for (const m of s.matchAll(re)) {
    if (["if", "for", "while", "switch", "catch", "synchronized", "return", "new"].includes(m[2])) continue;
    const open = m.index! + m[0].length - 1;
    methods.push({ name: m[2], annotations: m[1] ?? "", bodyStart: open, bodyEnd: blockEnd(s, open), at: m.index! + (m[1]?.length ?? 0) });
  }
  const helpers = new Map(methods.filter((x) => !TEST_ANN.test(x.annotations)).map((x) => [x.name, count(ASSERTION, s.slice(x.bodyStart, x.bodyEnd))]));
  const out: TestMethod[] = [];
  for (const m of methods.filter((x) => TEST_ANN.test(x.annotations))) {
    const chain = enclosing(m.at);
    if (!chain.length) continue;
    const body = s.slice(m.bodyStart, m.bodyEnd + 1);
    const direct = count(ASSERTION, body);
    const viaHelpers = [...helpers].filter(([h]) => new RegExp(`\\b${h}\\s*\\(`).test(body)).reduce((n, [, a]) => n + a, 0);
    const className = `${pkg ? pkg + "." : ""}${chain.map((c) => c.name).join("$")}`;
    out.push({
      id: `${className}#${m.name}`, className, method: m.name, path, line: lineAt(s, m.at),
      disabled: DISABLED_ANN.test(src.slice(m.at - m.annotations.length, m.at)) || ALWAYS_ABORTS.test(body) || chain.some((c) => c.disabled),
      assertions: direct + viaHelpers,
      bodyHash: createHash("sha256").update(body.replace(/\s+/g, "")).digest("hex").slice(0, 16),
    });
  }
  return out;
}

export const javaAdapter: TestAdapter = {
  name: "java-junit",
  handles: (p) => p.endsWith(".java"),
  parse: parseJavaTests,
  // Surefire: className = binary name (Outer$Inner); name may carry "(params)" or "[n]" for parameterized runs.
  resultId: (r) => `${r.className}#${r.name.replace(/\(.*$/, "").replace(/\[.*$/, "").trim()}`,
};

export const ADAPTERS: TestAdapter[] = [javaAdapter];
export const adapterFor = (paths: string[]): TestAdapter | undefined => ADAPTERS.find((a) => paths.some((p) => a.handles(p)));

/** Per-file totals for the test-weakening check (Stage 0: the SAME analysis the evidence gate uses). */
export interface TestFileStats { tests: number; asserts: number; disabled: number }

/** undefined when no adapter handles the file (its weakening cannot be assessed statically). */
export function testFileStats(path: string, src: string): TestFileStats | undefined {
  const adapter = adapterFor([path]);
  if (!adapter) return undefined;
  const tests = adapter.parse(path, src);
  return { tests: tests.length, asserts: tests.reduce((n, t) => n + t.assertions, 0), disabled: tests.filter((t) => t.disabled).length };
}

export type TestChange = "new" | "changed" | "unchanged";

/** Per-test status of the candidate relative to the baseline, and the baseline tests that are gone. */
export function diffInventory(base: TestMethod[], cand: TestMethod[]): { changes: Record<string, TestChange>; deleted: string[] } {
  const b = new Map(base.map((t) => [t.id, t]));
  const changes: Record<string, TestChange> = {};
  for (const t of cand) { const o = b.get(t.id); changes[t.id] = !o ? "new" : o.bodyHash !== t.bodyHash || o.disabled !== t.disabled ? "changed" : "unchanged"; }
  const ids = new Set(cand.map((t) => t.id));
  return { changes, deleted: base.map((t) => t.id).filter((id) => !ids.has(id)) };
}

/**
 * Resolve a cited reference to an exact test identity: `pkg.Class#method` or `pkg.Class.method`
 * (the last dot taken as the method separator). No suffix or bare-name matching (L15).
 */
export function resolveTestRef(ref: string, known: Set<string>): string | undefined {
  const r = ref.trim();
  if (known.has(r)) return r;
  const i = r.lastIndexOf(".");
  if (i > 0) { const id = `${r.slice(0, i)}#${r.slice(i + 1)}`; if (known.has(id)) return id; }
  return undefined;
}
