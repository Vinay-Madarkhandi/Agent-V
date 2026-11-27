// "Follow an engineering task": a stepper over the static step lists. Alternative scenarios branch from the main
// path after a given step and rejoin it later (data-branch / data-rejoin); the token travels via the Master Supervisor hub.
import { reducedMotion } from "./motion";

interface Step { at: string; mode: string; tone: string; title: string; html: string }
interface Scenario { key: string; label: string; steps: Step[] }

const WAIT_MODES = new Set(["AwaitingApproval", "Waiting", "ReadyForReview"]);
// The token rides on the top edge of a station box, so it never covers the label.
const LIFT = 29;
const HUB = { x: 300, y: 165 - LIFT };

function readSteps(block: Element): Step[] {
  return [...block.querySelectorAll<HTMLLIElement>("ol > li")].map((li) => ({
    at: li.dataset.at ?? "supervisor",
    mode: li.dataset.mode ?? "",
    tone: li.dataset.tone ?? "",
    title: li.querySelector("strong")?.innerHTML ?? "",
    html: li.querySelector("span")?.innerHTML ?? "",
  }));
}

export function initWalkthrough(): void {
  const root = document.querySelector<HTMLElement>("[data-walk]");
  if (!root) return;
  const blocks = [...root.querySelectorAll<HTMLElement>("[data-scenario]")];
  const mainBlock = blocks.find((b) => b.dataset.scenario === "main");
  if (!mainBlock) return;
  const main = readSteps(mainBlock);
  const scenarios: Scenario[] = blocks.map((b) => {
    if (b === mainBlock) return { key: "main", label: b.dataset.label ?? "Main path", steps: main };
    const branch = Number(b.dataset.branch ?? 0);
    const rejoin = Number(b.dataset.rejoin ?? main.length + 1);
    return { key: b.dataset.scenario!, label: b.dataset.label ?? "", steps: [...main.slice(0, branch), ...readSteps(b), ...main.slice(rejoin - 1)] };
  });

  const q = <T extends Element>(sel: string): T => root.querySelector<T>(sel)!;
  const group = q<HTMLElement>("[data-walk-scenarios]");
  const count = q<HTMLElement>("[data-walk-count]");
  const mode = q<HTMLElement>("[data-walk-mode]");
  const title = q<HTMLElement>("[data-walk-title]");
  const text = q<HTMLElement>("[data-walk-text]");
  const bar = q<HTMLElement>("[data-walk-progress]");
  const prev = q<HTMLButtonElement>("[data-walk-prev]");
  const next = q<HTMLButtonElement>("[data-walk-next]");
  const play = q<HTMLButtonElement>("[data-walk-play]");
  const reset = q<HTMLButtonElement>("[data-walk-reset]");
  const token = q<SVGCircleElement>("[data-token]");
  const stations = new Map([...root.querySelectorAll<SVGGElement>("[data-station]")].map((g) => [g.dataset.station!, g]));
  const spokes = new Map([...root.querySelectorAll<SVGLineElement>("[data-spoke]")].map((l) => [l.dataset.spoke!, l]));

  let sc = scenarios[0]!;
  let i = 0;
  let pos = { x: 100, y: 52 - LIFT };
  let timer = 0;

  group.setAttribute("role", "group");
  const scButtons = scenarios.map((s) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip-btn";
    b.textContent = s.label;
    b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", () => {
      stop();
      sc = s;
      scButtons.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      show(0);
    });
    group.appendChild(b);
    return b;
  });
  scButtons[0]?.setAttribute("aria-pressed", "true");

  function moveToken(at: string): void {
    const g = stations.get(at);
    if (!g) return;
    const to = { x: Number(g.dataset.x), y: Number(g.dataset.y) - LIFT };
    const from = pos;
    pos = to;
    token.setAttribute("transform", `translate(${to.x} ${to.y})`);
    if (reducedMotion() || (from.x === to.x && from.y === to.y)) return;
    const viaHub = !(from.x === HUB.x && from.y === HUB.y) && !(to.x === HUB.x && to.y === HUB.y);
    const pts = viaHub ? [from, HUB, to] : [from, to];
    token.animate(pts.map((p) => ({ transform: `translate(${p.x}px, ${p.y}px)` })), { duration: viaHub ? 700 : 450, easing: "ease-in-out" });
  }

  function show(n: number): void {
    i = Math.max(0, Math.min(sc.steps.length - 1, n));
    const s = sc.steps[i]!;
    count.textContent = `Step ${i + 1} of ${sc.steps.length}`;
    mode.textContent = s.mode;
    mode.dataset.tone = s.tone === "fail" ? "fail" : s.mode === "Done" ? "done" : WAIT_MODES.has(s.mode) ? "wait" : "";
    title.innerHTML = s.title;
    text.innerHTML = s.html;
    bar.style.transform = `scaleX(${(i + 1) / sc.steps.length})`;
    const visited = new Set(sc.steps.slice(0, i).map((x) => x.at));
    stations.forEach((g, k) => {
      g.classList.toggle("is-active", k === s.at);
      g.classList.toggle("is-visited", visited.has(k) && k !== s.at);
    });
    spokes.forEach((l, k) => l.classList.toggle("is-active", k === s.at));
    token.setAttribute("class", `walk-token${s.tone === "fail" ? " walk-token--fail" : s.at === "engineer" ? " walk-token--human" : ""}`);
    moveToken(s.at);
    prev.disabled = i === 0;
    next.disabled = i === sc.steps.length - 1;
  }

  function stop(): void {
    window.clearInterval(timer);
    timer = 0;
    play.setAttribute("aria-pressed", "false");
    play.textContent = "Play";
  }
  play.addEventListener("click", () => {
    if (timer) return stop();
    if (i === sc.steps.length - 1) show(0);
    play.setAttribute("aria-pressed", "true");
    play.textContent = "Pause";
    timer = window.setInterval(() => {
      if (i >= sc.steps.length - 1) return stop();
      show(i + 1);
    }, 3200);
  });
  prev.addEventListener("click", () => { stop(); show(i - 1); });
  next.addEventListener("click", () => { stop(); show(i + 1); });
  reset.addEventListener("click", () => { stop(); show(0); });

  show(0);
}
