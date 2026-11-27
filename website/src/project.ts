// Whole-project orchestration: a sequential, dependency-aware run over three nodes, with an optional acceptance
// failure at N2 (restored checkout, invalidated episode, blocked dependent, retry as a new task).
import { along, makePacket, reducedMotion } from "./motion";

type NodeState = "pending" | "running" | "accepted" | "integrated" | "failed" | "blocked";
interface Ev { text: string; tone?: "pass" | "fail" | "human" | "warn"; apply?: () => void; packet?: number; pause?: number }

const LABEL: Record<NodeState, string> = {
  pending: "waiting", running: "task running", accepted: "artifact accepted", integrated: "integrated", failed: "failed", blocked: "blocked",
};

export function initProject(): void {
  const root = document.querySelector<HTMLElement>("[data-pj]");
  const svg = root?.querySelector<SVGSVGElement>("[data-pj-svg]");
  const log = root?.querySelector<HTMLOListElement>("[data-pj-log]");
  const runBtn = root?.querySelector<HTMLButtonElement>("[data-pj-run]");
  const failBtn = root?.querySelector<HTMLButtonElement>("[data-pj-fail]");
  const resetBtn = root?.querySelector<HTMLButtonElement>("[data-pj-reset]");
  const layer = svg?.querySelector("[data-packets]");
  if (!root || !svg || !log || !runBtn || !failBtn || !resetBtn || !layer) return;
  const packet = makePacket(layer, "dg-packet", 7);
  const note = svg.querySelector<SVGTextElement>("[data-pj-note]");
  const note2 = svg.querySelector<SVGTextElement>("[data-pj-note2]");

  const setNode = (k: number, s: NodeState): void => {
    const g = svg.querySelector<SVGGElement>(`[data-pj-node="${k}"]`);
    if (!g) return;
    g.dataset.state = s;
    const t = g.querySelector("[data-pj-state]");
    if (t) t.textContent = LABEL[s];
  };
  const setSuite = (k: number, s: "pending" | "pass" | "fail"): void => {
    svg.querySelector<SVGCircleElement>(`[data-pj-suite="${k}"]`)?.setAttribute("data-state", s);
  };
  const setCommit = (k: number, on: boolean): void => {
    svg.querySelector<SVGCircleElement>(`[data-pj-commit="${k}"]`)?.setAttribute("data-on", String(on));
  };

  let gen = 0;
  const resetAll = (): void => {
    gen++;
    for (const k of [1, 2, 3]) {
      setNode(k, "pending");
      setSuite(k, "pending");
      setCommit(k, false);
    }
    if (note) note.style.opacity = "0";
    if (note2) note2.textContent = "N2 integrated";
    log.textContent = "";
    runBtn.disabled = false;
  };

  const eventsFor = (inject: boolean): Ev[] => {
    const evs: Ev[] = [];
    const node = (k: number, attempt: number, fail: boolean): void => {
      const range = k === 1 ? "R1" : `R1–R${k}`;
      evs.push({ text: `N${k}: task requested write-ahead, with a deterministic id for (project, N${k}, attempt ${attempt}).`, apply: () => setNode(k, "running") });
      evs.push({ text: `Engineer approves N${k}'s plan.`, tone: "human" });
      evs.push({ text: `Jailed worker implements; verification, review and the completion gate pass.` });
      evs.push({ text: `Engineer accepts N${k}'s exact artifact by SHA-256.`, tone: "human", apply: () => setNode(k, "accepted") });
      evs.push({
        text: `Acceptance suites ${range} run in the jail on exactly the tree that would be committed.`,
        apply: () => { for (let j = 1; j <= k; j++) setSuite(j, "pending"); },
        packet: k,
      });
      if (fail) {
        evs.push({ text: `R${k} suite fails; earlier suites still pass.`, tone: "fail", apply: () => { for (let j = 1; j < k; j++) setSuite(j, "pass"); setSuite(k, "fail"); } });
        evs.push({ text: `Checkout restored exactly. N${k}'s episode is invalidated so it is never retrieved as a precedent.`, tone: "warn", apply: () => { if (note) note.style.opacity = "1"; if (note2) note2.textContent = ""; } });
        evs.push({ text: `N${k} marked failed; its dependent N${k + 1} is blocked.`, tone: "fail", apply: () => { setNode(k, "failed"); setNode(k + 1, "blocked"); } });
        evs.push({ text: `Engineer retries N${k} as a new task. It inherits requirements and decisions, never evidence.`, tone: "human", apply: () => { setNode(k + 1, "pending"); if (note) note.style.opacity = "0"; if (note2) note2.textContent = "N2 integrated"; }, pause: 1.4 });
      } else {
        evs.push({ text: `Suites ${range} pass.`, tone: "pass", apply: () => { for (let j = 1; j <= k; j++) setSuite(j, "pass"); } });
        evs.push({ text: `Integration checks pass; compare-and-swap commit on the integration branch, no hooks.`, tone: "pass", apply: () => { setCommit(k, true); setNode(k, "integrated"); } });
      }
    };
    node(1, 1, false);
    if (inject) node(2, 1, true);
    node(2, inject ? 2 : 1, false);
    node(3, 1, false);
    evs.push({ text: "Every requirement is integrated on the dedicated branch. The project is complete.", tone: "pass" });
    return evs;
  };

  const run = async (): Promise<void> => {
    resetAll();
    const my = gen;
    runBtn.disabled = true;
    const fast = reducedMotion();
    for (const ev of eventsFor(failBtn.getAttribute("aria-pressed") === "true")) {
      if (my !== gen) return;
      ev.apply?.();
      const li = document.createElement("li");
      li.textContent = ev.text;
      if (ev.tone) li.dataset.tone = ev.tone;
      log.appendChild(li);
      log.scrollTop = log.scrollHeight;
      if (fast) continue;
      if (ev.packet) {
        const path = svg.querySelector<SVGPathElement>(`#pj-path-${ev.packet}`);
        if (path) await along(packet, path, 1100).finished.catch(() => undefined);
      }
      await new Promise((r) => window.setTimeout(r, 850 * (ev.pause ?? 1)));
    }
    if (my === gen) runBtn.disabled = false;
  };

  runBtn.addEventListener("click", () => void run());
  resetBtn.addEventListener("click", resetAll);
  failBtn.addEventListener("click", () => {
    const on = failBtn.getAttribute("aria-pressed") !== "true";
    failBtn.setAttribute("aria-pressed", String(on));
  });
  resetAll();
}
