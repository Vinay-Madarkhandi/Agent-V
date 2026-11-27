// Clickable SVG diagrams (interfaces, architecture, deployment, learning loop): each [data-node] group becomes a toggle button with
// spatial arrow-key navigation; the matching [data-detail] panel is shown; related edges are highlighted and
// packets travel along them.
import { autoplay, makePacket, pulse, reducedMotion } from "./motion";

interface Options {
  root: HTMLElement;
  svg: SVGSVGElement;
  details: HTMLElement;
  initial: string;
  /** Fixed packet route as [from, to] pairs; otherwise packets follow the selected node's edges. */
  route?: [string, string][];
}

let uid = 0;

export function initDiagram(o: Options): void {
  const nodes = [...o.svg.querySelectorAll<SVGGElement>("[data-node]")];
  const panels = [...o.details.querySelectorAll<HTMLElement>("[data-detail]")];
  const edges = [...o.svg.querySelectorAll<SVGPathElement>(".dg-edges [data-from]")];
  const labels = [...o.svg.querySelectorAll<SVGTextElement>(".dg-elabels [data-from]")];
  const layer = o.svg.querySelector("[data-packets]");
  if (!nodes.length || !layer) return;
  const packet = makePacket(layer, "dg-packet", 6);
  let selected = o.initial;

  const centre = (g: SVGGElement): { x: number; y: number } => {
    const b = g.getBBox();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };

  for (const g of nodes) {
    const id = g.dataset.node!;
    const panel = panels.find((p) => p.dataset.detail === id);
    if (panel && !panel.id) panel.id = `detail-${++uid}-${id}`;
    g.setAttribute("role", "button");
    g.setAttribute("tabindex", "-1");
    g.setAttribute("aria-pressed", "false");
    if (panel) g.setAttribute("aria-controls", panel.id);
    g.addEventListener("click", () => { select(id, true); reveal(id); });
    g.addEventListener("keydown", (ev) => onKey(ev, g));
  }

  function select(id: string, focus: boolean): void {
    selected = id;
    o.svg.classList.add("has-selection");
    for (const g of nodes) {
      const on = g.dataset.node === id;
      g.setAttribute("aria-pressed", String(on));
      g.setAttribute("tabindex", on ? "0" : "-1");
      if (on && focus) g.focus();
    }
    for (const p of panels) p.hidden = p.dataset.detail !== id;
    for (const el of [...edges, ...labels]) {
      el.classList.toggle("is-related", el.dataset.from === id || el.dataset.to === id);
    }
    player.refresh();
  }

  /** After a pointer selection, bring the description into view if it is below the fold. */
  function reveal(id: string): void {
    const panel = panels.find((p) => p.dataset.detail === id);
    if (!panel) return;
    const r = panel.getBoundingClientRect();
    if (r.top > window.innerHeight - 120) panel.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  }

  function onKey(ev: KeyboardEvent, g: SVGGElement): void {
    const id = g.dataset.node!;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      select(id, true);
      return;
    }
    const dirs: Record<string, [number, number]> = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
    let target: SVGGElement | undefined;
    if (ev.key === "Home") target = nodes[0];
    else if (ev.key === "End") target = nodes[nodes.length - 1];
    else if (dirs[ev.key]) {
      const [dx, dy] = dirs[ev.key]!;
      const from = centre(g);
      let best = Infinity;
      for (const n of nodes) {
        if (n === g) continue;
        const c = centre(n);
        const along = (c.x - from.x) * dx + (c.y - from.y) * dy;
        if (along <= 8) continue;
        const across = Math.abs((c.x - from.x) * dy) + Math.abs((c.y - from.y) * dx);
        const score = along + across * 2.2;
        if (score < best) {
          best = score;
          target = n;
        }
      }
    }
    if (target) {
      ev.preventDefault();
      select(target.dataset.node!, true);
    }
  }

  const findEdge = (from: string, to: string): SVGPathElement | undefined =>
    edges.find((e) => e.dataset.from === from && e.dataset.to === to);

  const player = autoplay(o.root, async (ctx) => {
    const route = o.route
      ? o.route.map(([f, t]) => findEdge(f, t)).filter((e): e is SVGPathElement => !!e)
      : edges.filter((e) => e.dataset.from === selected || e.dataset.to === selected);
    const current = selected;
    for (const path of route) {
      if (!ctx.alive() || (!o.route && current !== selected)) return;
      await pulse(ctx, packet, path, Math.min(1500, 500 + path.getTotalLength() * 2.4));
      await ctx.wait(80);
    }
    await ctx.wait(700);
  }, o.root.querySelector<HTMLButtonElement>("[data-motion-toggle]"));

  select(o.initial, false);
}

export function initArchitecture(): void {
  const root = document.querySelector<HTMLElement>("[data-arch]");
  const svg = root?.querySelector<SVGSVGElement>("[data-arch-svg]");
  const details = root?.querySelector<HTMLElement>("[data-arch-details]");
  if (root && svg && details) initDiagram({ root, svg, details, initial: "supervisor" });
}

export function initInterfaces(): void {
  const root = document.querySelector<HTMLElement>("[data-ifc]");
  const svg = root?.querySelector<SVGSVGElement>("[data-ifc-svg]");
  const details = root?.querySelector<HTMLElement>("[data-ifc-details]");
  if (!root || !svg || !details) return;
  initDiagram({
    root, svg, details, initial: "commands",
    route: [
      ["engineer", "cc"], ["cc", "mcp"], ["mcp", "commands"], ["engineer", "t3"], ["t3", "acp"], ["acp", "commands"],
      ["engineer", "cli"], ["cli", "commands"], ["commands", "supervisor"], ["supervisor", "workers"], ["supervisor", "repo"],
    ],
  });
}

export function initLoop(): void {
  const root = document.querySelector<HTMLElement>("[data-loop]");
  const svg = root?.querySelector<SVGSVGElement>("[data-loop-svg]");
  const details = root?.querySelector<HTMLElement>("[data-loop-details]");
  if (!root || !svg || !details) return;
  initDiagram({
    root, svg, details, initial: "learner",
    route: [
      ["objective", "learner"], ["learner", "challenges"], ["challenges", "validation"], ["validation", "experiments"],
      ["experiments", "evidence"], ["evidence", "skills"], ["skills", "learner"], ["learner", "challenges"],
      ["challenges", "validation"], ["validation", "experiments"], ["experiments", "evidence"], ["evidence", "skills"],
      ["skills", "bundle"], ["bundle", "judge"], ["judge", "arms"],
    ],
  });
}

export function initDeployment(): void {
  const root = document.querySelector<HTMLElement>("[data-deploy]");
  const svg = root?.querySelector<SVGSVGElement>("[data-deploy-svg]");
  const details = root?.querySelector<HTMLElement>("[data-deploy-details]");
  if (!root || !svg || !details) return;
  initDiagram({
    root, svg, details, initial: "engine",
    route: [
      ["browser", "t3"], ["t3", "acp"], ["acp", "engine"], ["engine", "data"], ["engine", "agentserver"],
      ["agentserver", "workers"], ["workers", "proxy"], ["proxy", "provider"], ["cc", "mcp"], ["mcp", "engine"], ["cli", "engine"],
      ["engine", "repos"],
    ],
  });
}
