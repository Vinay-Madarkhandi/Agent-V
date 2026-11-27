// Four memory systems: tabs over the four descriptions focus the matching group in the diagram, and packets
// travel along that group's edges into the context pack. Below, the experience-to-knowledge lifecycle can be played.
import { autoplay, makePacket, pulse, reducedMotion } from "./motion";
import { makeTabs } from "./tabs";

export function initMemory(): void {
  const root = document.querySelector<HTMLElement>("[data-mem]");
  const svg = root?.querySelector<SVGSVGElement>("[data-mem-svg]");
  const tabsBox = root?.querySelector<HTMLElement>("[data-mem-tabs]");
  const layer = svg?.querySelector("[data-packets]");
  if (root && svg && tabsBox && layer) {
    const panels = [...tabsBox.querySelectorAll<HTMLElement>(":scope > [data-panel]")];
    const groups = new Map([...svg.querySelectorAll<SVGGElement>("[data-mem-group]")].map((g) => [g.dataset.memGroup!, g]));
    let active = "semantic";
    const packet = makePacket(layer, "dg-packet", 6);
    const player = autoplay(root, async (ctx) => {
      const g = groups.get(active);
      const paths = g ? [...g.querySelectorAll<SVGPathElement>("[data-mem-edge]")] : [];
      const mine = active;
      for (const p of paths) {
        if (!ctx.alive() || mine !== active) return;
        await pulse(ctx, packet, p, Math.min(1400, 500 + p.getTotalLength() * 2.6));
        await ctx.wait(100);
      }
      await ctx.wait(600);
    }, root.querySelector<HTMLButtonElement>("[data-motion-toggle]"));
    makeTabs(tabsBox, panels, {
      label: "Memory system",
      onChange: (i) => {
        active = panels[i]?.dataset.key ?? "semantic";
        svg.classList.add("mem-focus");
        groups.forEach((g, k) => g.classList.toggle("is-active", k === active));
        player.refresh();
      },
    });
  }

  const life = document.querySelector<HTMLElement>("[data-lifecycle]");
  const steps = [...(life?.querySelectorAll<HTMLLIElement>("[data-lifecycle-steps] > li") ?? [])];
  const btn = life?.querySelector<HTMLButtonElement>("[data-lifecycle-play]");
  const status = life?.querySelector<HTMLElement>("[data-lifecycle-status]");
  if (!life || !btn || !steps.length) return;
  let timer = 0;
  const run = (): void => {
    window.clearInterval(timer);
    let k = 0;
    btn.disabled = true;
    const tick = (): void => {
      steps.forEach((s, j) => s.classList.toggle("is-lit", j === k));
      if (status) status.textContent = `Stage ${k + 1} of ${steps.length}: ${steps[k]?.querySelector("h4")?.textContent ?? ""}`;
      k++;
      if (k > steps.length) {
        window.clearInterval(timer);
        steps.forEach((s) => s.classList.remove("is-lit"));
        if (status) status.textContent = "";
        btn.disabled = false;
      }
    };
    tick();
    timer = window.setInterval(tick, 1300);
  };
  btn.addEventListener("click", run);
  if (!reducedMotion() && "IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        if (!reducedMotion()) run();
      }
    }, { threshold: 0.6 });
    io.observe(life.querySelector("[data-lifecycle-steps]")!);
  }
}
