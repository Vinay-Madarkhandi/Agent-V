// Mutation testing, computed for real: the original clamp and three mutants are evaluated against the tests the
// visitor selects. A mutant is killed when at least one selected test fails on it.

type Fn = (v: number, lo: number, hi: number) => number;
const original: Fn = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const MUTANTS: Record<string, { fn: Fn; line: string; name: string }> = {
  upper: { fn: (v, lo) => Math.max(lo, v), line: "return Math.max(lo, v);", name: "upper bound removed" },
  lower: { fn: (v, _lo, hi) => Math.min(v, hi), line: "return Math.min(v, hi);", name: "lower bound removed" },
  offbyone: { fn: (v, lo, hi) => Math.max(lo, Math.min(v, hi - 1)), line: "return Math.max(lo, Math.min(v, hi - 1));", name: "off by one at the top" },
};
const TESTS: Record<string, [number, number, number, number]> = {
  t1: [5, 0, 10, 5], t2: [-3, 0, 10, 0], t3: [42, 0, 10, 10], t4: [10, 0, 10, 10],
};

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

export function initLab(): void {
  const root = document.querySelector<HTMLElement>("[data-lab]");
  if (!root) return;
  const code = root.querySelector<HTMLElement>("[data-lab-code] code");
  const results = root.querySelector<HTMLUListElement>("[data-lab-results]");
  const verdict = root.querySelector<HTMLElement>("[data-lab-verdict]");
  if (!code || !results || !verdict) return;

  const render = (): void => {
    const mk = root.querySelector<HTMLInputElement>("[data-lab-mutants] input:checked")?.value ?? "upper";
    const m = MUTANTS[mk]!;
    const chosen = [...root.querySelectorAll<HTMLInputElement>("[data-lab-tests] input:checked")].map((i) => i.value);
    code.innerHTML =
      `<span class="c">// Mutant: ${esc(m.name)}</span>\nstatic int clamp(int v, int lo, int hi) {\n` +
      `<span class="del">-    return Math.max(lo, Math.min(v, hi));</span>\n<span class="add">+    ${esc(m.line)}</span>\n}`;
    results.textContent = "";
    const killers: string[] = [];
    for (const t of chosen) {
      const [v, lo, hi, want] = TESTS[t]!;
      const okOriginal = original(v, lo, hi) === want;
      const got = m.fn(v, lo, hi);
      const killed = got !== want;
      if (killed) killers.push(`clamp(${v}, ${lo}, ${hi})`);
      const li = document.createElement("li");
      li.innerHTML =
        `<code>clamp(${v}, ${lo}, ${hi}) == ${want}</code>` +
        `<span class="tag ${okOriginal ? "tag--pass" : "tag--fail"}">original ${okOriginal ? "passes" : "fails"}</span>` +
        `<span class="tag ${killed ? "tag--fail" : "tag--neutral"}">mutant returns ${got}: ${killed ? "fails" : "passes"}</span>`;
      results.appendChild(li);
    }
    const killedAll = Object.values(MUTANTS).filter((x) => chosen.some((t) => { const [v, lo, hi, want] = TESTS[t]!; return x.fn(v, lo, hi) !== want; })).length;
    const summary = `This suite kills ${killedAll} of ${Object.keys(MUTANTS).length} mutants.`;
    if (!chosen.length) {
      verdict.dataset.tone = "fail";
      verdict.textContent = "No tests selected: every mutant survives an empty suite.";
    } else if (killers.length) {
      verdict.dataset.tone = "pass";
      verdict.textContent = `Killed by ${killers.join(" and ")}. ${summary}`;
    } else {
      verdict.dataset.tone = "fail";
      verdict.textContent = `Survived: every selected test still passes on the defective code. ${summary}`;
    }
  };
  root.addEventListener("change", render);
  render();
}
