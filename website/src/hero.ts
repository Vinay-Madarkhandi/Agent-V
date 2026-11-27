// Hero: one pass of the supervisory loop, as packets moving along the real edges of the diagram.
import { autoplay, makePacket, pulse } from "./motion";

const SEQUENCE: [edge: string, caption: string, cls?: string][] = [
  ["hp-retrieve", "Memory: binding rules and precedents are retrieved"],
  ["hp-pack", "A context pack holds what this decision needs"],
  ["hp-action", "The Reasoner proposes exactly one action"],
  ["hp-propose", "Policy checks the proposal deterministically"],
  ["hp-verdict", "Allowed, or refused with a reason the Reasoner will see"],
  ["hp-dispatch", "Write-ahead dispatch to a jailed worker"],
  ["hp-candidate", "A candidate returns: a claim, not yet evidence"],
  ["hp-propose", "The gate checks verification and review of that exact candidate"],
  ["hp-verdict", "Gate passed: the work is ready for the engineer"],
  ["hp-up", "The engineer is asked to decide"],
  ["hp-down", "Acceptance is bound to the artifact's SHA-256", "dg-packet dg-packet--human"],
  ["hp-episode", "A verified episode is written to memory"],
];

export function initHero(): void {
  const fig = document.querySelector<HTMLElement>("[data-hero]");
  const svg = fig?.querySelector<SVGSVGElement>("svg.dg");
  const layer = svg?.querySelector("[data-packets]");
  if (!fig || !svg || !layer) return;
  const caption = fig.querySelector<HTMLElement>("[data-hero-step]");
  const packet = makePacket(layer, "dg-packet", 7);
  autoplay(fig, async (ctx) => {
    for (const [id, text, cls] of SEQUENCE) {
      if (!ctx.alive()) return;
      const path = svg.querySelector<SVGPathElement>(`#${id}`);
      if (!path) continue;
      if (caption) caption.textContent = text;
      await pulse(ctx, packet, path, 1150, cls ?? "dg-packet");
      await ctx.wait(120);
    }
    await ctx.wait(900);
  }, fig.querySelector<HTMLButtonElement>("[data-motion-toggle]"));
}
