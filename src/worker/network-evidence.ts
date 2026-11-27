// Instruction-associated outbound network evidence (Phase 5A; REL-07/08 residual). Pure reader over the
// egress proxy's per-worker log (sandbox/egress-proxy.ts), which is the ONLY network path a jailed worker has.
//
// What it can establish: which hosts the worker's tunnels were opened to (or refused for), and when. What it
// cannot: the HTTP method, the payload, or whether a remote operation completed (tunnels are TLS; nothing is
// decrypted or stored, no headers, no bodies). So a connection proves an opportunity for a side effect, never
// its absence or completion. Classes:
//   provider    the coding engine's model API (expected; not a task-world side effect)
//   dependency  project-approved registries (read-mostly, e.g. Maven Central; method not observable)
//   other       any other approved host (potentially state-changing)
//   denied      attempts the proxy refused (no connection was made)
// `available` is true only if the log proves the proxy was listening before the window began; otherwise the
// absence of entries proves nothing and callers must treat the evidence as unknown.
import { existsSync, readFileSync } from "node:fs";

export interface NetworkEvidence { available: boolean; provider: number; dependency: number; other: number; denied: number; hosts: string[]; reason?: string }

const matches = (host: string, list: string[]) => list.some((e) => { const h = e.toLowerCase().split(":")[0]; return h.startsWith(".") ? host.endsWith(h) : host === h; });

export function networkEvidence(file: string, window: { from: string; to: string }, hosts: { provider: string[]; dependency: string[] }): NetworkEvidence {
  const out: NetworkEvidence = { available: false, provider: 0, dependency: 0, other: 0, denied: 0, hosts: [] };
  if (!existsSync(file)) return { ...out, reason: "no proxy log for this worker" };
  let lines: { t?: string; event?: string; host?: string; allowed?: boolean }[];
  try { lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return { ...out, reason: "the proxy log is unreadable" }; }
  const from = Date.parse(window.from), to = Date.parse(window.to);
  const listening = lines.filter((l) => l.event === "listening" && Date.parse(l.t ?? "") <= from);
  if (!listening.length) return { ...out, reason: "the log does not prove the proxy covered this instruction's window" };
  out.available = true;
  for (const l of lines) {
    const t = Date.parse(l.t ?? "");
    if (!l.host || l.event || !(t >= from && t <= to)) continue;
    const h = l.host.toLowerCase();
    if (!l.allowed) out.denied++;
    else if (matches(h, hosts.provider)) out.provider++;
    else if (matches(h, hosts.dependency)) out.dependency++;
    else out.other++;
    if (!out.hosts.includes(h)) out.hosts.push(h);
  }
  return out;
}

export const describeNetwork = (n: NetworkEvidence): string =>
  n.available ? `network during the instruction: ${n.provider} provider, ${n.dependency} dependency-registry, ${n.other} other, ${n.denied} refused connection(s)${n.hosts.length ? ` (${n.hosts.join(", ")})` : ""}` : `network evidence unavailable (${n.reason})`;
