// Shared motion helpers: reduced-motion detection, packets that travel along real SVG paths (Web Animations API),
// and an autoplay controller that runs only while a figure is visible, not paused and motion is allowed.

const reduceQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
export const reducedMotion = (): boolean => reduceQuery.matches;
export const onReducedMotionChange = (cb: () => void): void => reduceQuery.addEventListener("change", cb);

export const SVG_NS = "http://www.w3.org/2000/svg";

/** A small circle used as a moving packet; invisible until animated. */
export function makePacket(layer: Element, cls = "dg-packet", r = 6): SVGCircleElement {
  const c = document.createElementNS(SVG_NS, "circle");
  c.setAttribute("r", String(r));
  c.setAttribute("class", cls);
  c.setAttribute("opacity", "0");
  c.setAttribute("aria-hidden", "true");
  layer.appendChild(c);
  return c;
}

/** Moves `el` along `path` from start to end. Only transform and opacity are animated. */
export function along(el: SVGGraphicsElement, path: SVGGeometryElement, duration: number): Animation {
  const len = path.getTotalLength();
  const n = Math.max(6, Math.min(40, Math.round(len / 14)));
  const frames: Keyframe[] = [];
  for (let i = 0; i <= n; i++) {
    const p = path.getPointAtLength((len * i) / n);
    const opacity = i === 0 || i === n ? 0 : 1;
    frames.push({ transform: `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px)`, opacity, offset: i / n });
  }
  return el.animate(frames, { duration, easing: "ease-in-out" });
}

export interface PlayContext {
  alive(): boolean;
  wait(ms: number): Promise<void>;
  track(a: Animation): Promise<void>;
}

/**
 * Runs `body` repeatedly while `root` is on screen, the user has not paused it, the page is visible and
 * reduced motion is off. Stopping cancels every tracked animation, so the static diagram is always what remains.
 */
export function autoplay(root: Element, body: (ctx: PlayContext) => Promise<void>, toggle?: HTMLButtonElement | null): { refresh(): void } {
  let visible = false;
  let paused = false;
  let running = false;
  let gen = 0;
  const anims = new Set<Animation>();

  const should = (): boolean => visible && !paused && !reducedMotion() && !document.hidden;
  const stop = (): void => {
    gen++;
    running = false;
    anims.forEach((a) => a.cancel());
    anims.clear();
  };
  const start = async (): Promise<void> => {
    const my = ++gen;
    running = true;
    const ctx: PlayContext = {
      alive: () => my === gen,
      wait: (ms) => new Promise((r) => window.setTimeout(r, ms)),
      track: (a) => {
        anims.add(a);
        return a.finished.then(
          () => void anims.delete(a),
          () => void anims.delete(a),
        );
      },
    };
    try {
      while (ctx.alive()) {
        await body(ctx);
        if (!ctx.alive()) break;
        await ctx.wait(500);
      }
    } finally {
      if (my === gen) running = false;
    }
  };
  const refresh = (): void => {
    if (should()) {
      if (!running) void start();
    } else if (running) stop();
  };

  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      for (const e of entries) visible = e.isIntersecting;
      refresh();
    }, { threshold: 0.15 }).observe(root);
  } else {
    visible = true;
  }
  document.addEventListener("visibilitychange", refresh);
  onReducedMotionChange(refresh);

  if (toggle) {
    const pauseIcon = toggle.querySelector<SVGElement>(".i-pause");
    const playIcon = toggle.querySelector<SVGElement>(".i-play");
    toggle.addEventListener("click", () => {
      paused = !paused;
      toggle.setAttribute("aria-pressed", String(paused));
      toggle.setAttribute("aria-label", paused ? "Play animation" : "Pause animation");
      if (pauseIcon) pauseIcon.style.display = paused ? "none" : "";
      if (playIcon) playIcon.style.display = paused ? "" : "none";
      refresh();
    });
  }
  return { refresh };
}

/** Plays one packet along a path, highlighting the path while it travels. */
export async function pulse(ctx: PlayContext, packet: SVGGraphicsElement, path: SVGGeometryElement, duration = 1000, cls?: string): Promise<void> {
  if (!ctx.alive()) return;
  if (cls) packet.setAttribute("class", cls);
  path.classList.add("is-hot");
  await ctx.track(along(packet, path, duration));
  path.classList.remove("is-hot");
}
