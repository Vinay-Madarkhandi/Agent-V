// "Install and daily use": the static step list becomes one visible step with numbered tabs, a token that moves on
// the installation map, and Previous / Next / Play controls. Without JavaScript the full list stays visible.
import { reducedMotion } from "./motion";
import { makeTabs } from "./tabs";

// The token rides on the top edge of a station box, so it never covers the label.
const LIFT = 29;
const HUMAN = new Set(["terminal", "decision"]);

export function initInstall(): void {
  const root = document.querySelector<HTMLElement>("[data-install]");
  const panel = root?.querySelector<HTMLElement>("[data-inst-panel]");
  const list = panel?.querySelector<HTMLOListElement>("[data-inst-steps]");
  if (!root || !panel || !list) return;
  const steps = [...list.querySelectorAll<HTMLLIElement>(":scope > li[data-panel]")];
  const prev = root.querySelector<HTMLButtonElement>("[data-inst-prev]");
  const next = root.querySelector<HTMLButtonElement>("[data-inst-next]");
  const play = root.querySelector<HTMLButtonElement>("[data-inst-play]");
  const reset = root.querySelector<HTMLButtonElement>("[data-inst-reset]");
  if (!steps.length || !prev || !next || !play || !reset) return;
  const token = root.querySelector<SVGCircleElement>("[data-inst-token]");
  const bar = root.querySelector<HTMLElement>("[data-inst-progress]");
  const stations = new Map([...root.querySelectorAll<SVGGElement>("[data-station]")].map((g) => [g.dataset.station!, g]));
  const links = [...root.querySelectorAll<SVGLineElement>("[data-link]")];

  // A short announcement for screen readers when the step changes from the buttons (tabs announce themselves).
  const live = document.createElement("p");
  live.className = "visually-hidden";
  live.setAttribute("aria-live", "polite");
  panel.appendChild(live);

  let pos: { x: number; y: number } | null = null;
  let timer = 0;

  function moveToken(at: string): void {
    const g = stations.get(at);
    if (!g || !token) return;
    const to = { x: Number(g.dataset.x), y: Number(g.dataset.y) - LIFT };
    const from = pos;
    pos = to;
    token.setAttribute("transform", `translate(${to.x} ${to.y})`);
    if (!from || reducedMotion() || (from.x === to.x && from.y === to.y)) return;
    token.animate([{ transform: `translate(${from.x}px, ${from.y}px)` }, { transform: `translate(${to.x}px, ${to.y}px)` }], { duration: 600, easing: "ease-in-out" });
  }

  function show(i: number): void {
    const li = steps[i]!;
    const at = li.dataset.at ?? "terminal";
    const on = new Set((li.dataset.on ?? at).split(/\s+/));
    stations.forEach((g, k) => {
      g.classList.toggle("is-active", k === at);
      g.classList.toggle("is-visited", on.has(k) && k !== at);
    });
    for (const l of links) {
      const [a, b] = (l.dataset.link ?? "").split(" ");
      l.classList.toggle("is-active", on.has(a!) && on.has(b!));
    }
    token?.setAttribute("class", `walk-token${HUMAN.has(at) ? " walk-token--human" : ""}`);
    moveToken(at);
    if (bar) bar.style.transform = `scaleX(${(i + 1) / steps.length})`;
    prev!.disabled = i === 0;
    next!.disabled = i === steps.length - 1;
  }

  const tabs = makeTabs(panel, steps, { label: "Installation and daily-use steps", listClass: "tablist inst-tabs", insertBefore: list, onChange: show });

  const go = (i: number, announce: boolean): void => {
    const j = Math.max(0, Math.min(steps.length - 1, i));
    tabs.select(j);
    if (announce) live.textContent = `Step ${j + 1} of ${steps.length}: ${steps[j]!.querySelector("h3")?.textContent ?? ""}`;
  };
  const stop = (): void => {
    window.clearInterval(timer);
    timer = 0;
    play.setAttribute("aria-pressed", "false");
    play.textContent = "Play";
  };
  play.addEventListener("click", () => {
    if (timer) return stop();
    if (tabs.index === steps.length - 1) go(0, true);
    play.setAttribute("aria-pressed", "true");
    play.textContent = "Pause";
    timer = window.setInterval(() => {
      if (tabs.index >= steps.length - 1 || reducedMotion()) return stop();
      go(tabs.index + 1, true);
    }, 5200);
  });
  prev.addEventListener("click", () => { stop(); go(tabs.index - 1, true); });
  next.addEventListener("click", () => { stop(); go(tabs.index + 1, true); });
  reset.addEventListener("click", () => { stop(); go(0, true); });
  // A tab chosen by the visitor stops autoplay.
  panel.querySelector(".inst-tabs")?.addEventListener("click", stop);
}
