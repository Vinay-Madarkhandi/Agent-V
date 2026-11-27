// Deny-by-default egress proxy for jailed workers. The jail permits network
// access ONLY to this proxy's loopback port, so every outbound connection is
// decided here. Rules:
// - Only CONNECT tunnels (no plain-HTTP forwarding, so no header/redirect games).
// - Host must exactly match an approved entry ("host" or "host:port"); port 443
//   unless the entry names another. No wildcards unless an entry starts with "."
//   (an explicit, approved suffix).
// - IP literals, localhost, single-label names are refused.
// - DNS is resolved here; every address must be public. The tunnel connects to
//   the vetted IP (no rebinding between check and connect).
// - The allowlist never grows automatically; denials are logged for a human.
import http from "node:http";
import net from "node:net";
import { lookup } from "node:dns/promises";
import { appendDurable } from "../util/fs.ts";

export interface EgressDecision { t: string; host: string; port: number; allowed: boolean; reason: string; ip?: string; event?: "listening" }

export function isPublicIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    return true;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === "::1" || l === "::" || l.startsWith("fe80") || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("ff")) return false;
    if (l.startsWith("::ffff:")) return isPublicIp(l.slice(7));
    return true;
  }
  return false;
}

export function checkTarget(host: string, port: number, allow: string[]): { ok: boolean; reason: string } {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h || net.isIP(h) || h.startsWith("[")) return { ok: false, reason: "IP literals are not allowed" };
  if (h === "localhost" || !h.includes(".")) return { ok: false, reason: "local/single-label hosts are not allowed" };
  for (const entry of allow) {
    const [eh, ep] = entry.toLowerCase().split(":");
    const portOk = port === (ep ? Number(ep) : 443);
    const hostOk = eh.startsWith(".") ? h.endsWith(eh) && h.length > eh.length : h === eh;
    if (hostOk && portOk) return { ok: true, reason: `matched ${entry}` };
    if (hostOk && !portOk) return { ok: false, reason: `port ${port} not approved for ${eh}` };
  }
  return { ok: false, reason: "host not on the approved allowlist" };
}

export class EgressProxy {
  private server?: http.Server;
  private sockets = new Set<net.Socket>();
  private allow: string[];
  private logFile: string;
  private resolve: (h: string) => Promise<string[]>;
  constructor(allow: string[], logFile: string, resolve: (h: string) => Promise<string[]> = async (h) => (await lookup(h, { all: true })).map((a) => a.address)) {
    this.allow = allow;
    this.logFile = logFile;
    this.resolve = resolve;
  }

  private record(d: Omit<EgressDecision, "t">): void {
    try { appendDurable(this.logFile, JSON.stringify({ t: new Date().toISOString(), ...d })); } catch { /* logging must not open the gate */ }
  }

  listen(port: number): Promise<number> {
    // Phase 5A: proves this proxy covered the worker's network from now on (network-evidence.ts).
    this.record({ host: "", port, allowed: false, reason: "listening", event: "listening" } as Omit<EgressDecision, "t">);
    const server = http.createServer((req, res) => {
      this.record({ host: String(req.headers.host ?? req.url), port: 0, allowed: false, reason: `plain HTTP ${req.method} refused` });
      res.writeHead(403, { "content-type": "text/plain", connection: "close" }).end("egress denied: only CONNECT to approved hosts\n");
    });
    server.on("connect", (req, client: net.Socket, head) => {
      this.sockets.add(client);
      client.on("close", () => this.sockets.delete(client));
      client.on("error", () => client.destroy());
      const m = /^([^:\s]+):(\d{1,5})$/.exec(req.url ?? "");
      if (!m) { this.deny(client, req.url ?? "", 0, "malformed CONNECT target"); return; }
      const host = m[1];
      const port = Number(m[2]);
      const verdict = checkTarget(host, port, this.allow);
      if (!verdict.ok) { this.deny(client, host, port, verdict.reason); return; }
      this.resolve(host).then((ips) => {
        const pub = ips.filter(isPublicIp);
        if (!ips.length || pub.length !== ips.length) { this.deny(client, host, port, `resolves to non-public address (${ips.join(",")})`); return; }
        const ip = pub[0];
        const upstream = net.connect({ host: ip, port, timeout: 30_000 }, () => {
          this.record({ host, port, allowed: true, reason: verdict.reason, ip });
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head?.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        this.sockets.add(upstream);
        upstream.on("close", () => this.sockets.delete(upstream));
        upstream.on("timeout", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
      }).catch(() => this.deny(client, host, port, "DNS resolution failed"));
    });
    server.on("clientError", (_e, socket) => socket.destroy());
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
    });
  }

  private deny(client: net.Socket, host: string, port: number, reason: string): void {
    this.record({ host, port, allowed: false, reason });
    client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  }

  close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}
