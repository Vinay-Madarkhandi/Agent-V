// Supervisor dashboard API (Slice 1: READ-ONLY). A thin local HTTP server over the Supervisor's own durable
// state (see read-model.ts). It holds no state of its own and changes nothing: every route is a GET.
//
// Exposure and authentication:
// - Binds 127.0.0.1 only (refuses anything else at startup).
// - Every request needs `X-Session-API-Key` equal to the Canvas session key (constant-time comparison). The key
//   is provided by the launcher in the environment (`OH_SUPERVISOR_API_KEY`) or read from `--key-file`; it is
//   never logged or returned.
// - Requests must come from loopback: the socket peer, every `X-Forwarded-For` hop (the Canvas ingress adds it),
//   the `Host` header (DNS rebinding) and any `Origin` must all be loopback. A Canvas started for the LAN cannot
//   relay a remote client to this API.
// - JSON only, `Cache-Control: no-store`, no CORS headers (cross-origin browser reads fail).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { loadConfig, paths } from "../config.ts";
import { redact } from "../util/misc.ts";
import { changes, configView, journalSlice, latestSubscription, listTasks, projects, taskDetail } from "./read-model.ts";

export const API_PREFIX = "/api/supervisor";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

const hostOf = (h: string | undefined): string | undefined => {
  if (!h) return undefined;
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(h) ?? /^([^:]+)(?::\d+)?$/.exec(h);
  return m?.[1]?.toLowerCase();
};
export const isLoopback = (addr: string | undefined) => !!addr && LOOPBACK.has(addr.toLowerCase());

export interface ApiOptions {
  /** The expected session key (read on every request, so a rotated key file takes effect). */
  key: () => string | undefined;
  /** Agent Server reachability probe (injectable for tests). */
  probeAgentServer?: (url: string) => Promise<{ reachable: boolean; version?: string; status?: number }>;
  log?: (line: string) => void;
}

/** Why a request is refused before authentication, or undefined when it may proceed. */
export function exposureProblem(req: Pick<IncomingMessage, "headers" | "socket">): string | undefined {
  if (!isLoopback(req.socket.remoteAddress)) return "non-loopback peer";
  const xff = req.headers["x-forwarded-for"];
  if (xff !== undefined) {
    const hops = (Array.isArray(xff) ? xff.join(",") : xff).split(",").map((x) => x.trim()).filter(Boolean);
    if (hops.some((h) => !isLoopback(h))) return "forwarded from a non-loopback client";
  }
  if (!isLoopback(hostOf(req.headers.host))) return "non-loopback Host header";
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== "null") {
    try { if (!isLoopback(new URL(origin).hostname.replace(/^\[|\]$/g, ""))) return "foreign Origin"; } catch { return "malformed Origin"; }
  } else if (origin === "null") return "opaque Origin";
  return undefined;
}

function keyMatches(given: string | string[] | undefined, expected: string | undefined): boolean {
  if (!expected || typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
};
const fail = (res: ServerResponse, status: number, code: string, message: string) => send(res, status, { error: { code, message: redact(message) } });

async function defaultProbe(url: string): Promise<{ reachable: boolean; version?: string; status?: number }> {
  try {
    const r = await fetch(`${url.replace(/\/+$/, "")}/server_info`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) return { reachable: true, status: r.status };
    const j = (await r.json()) as { version?: string };
    return { reachable: true, status: r.status, version: j.version };
  } catch { return { reachable: false }; }
}

export function createSupervisorApi(o: ApiOptions): Server {
  const startedAt = new Date().toISOString();
  const probe = o.probeAgentServer ?? defaultProbe;
  const log = o.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const done = (status: number) => log(`[supervisor-api] ${req.method} ${path} ${status}`); // never headers or query
    try {
      const exposure = exposureProblem(req);
      if (exposure) { fail(res, 403, "FORBIDDEN", `refused: ${exposure}`); return done(403); }
      const expected = o.key();
      if (!expected) { fail(res, 503, "NOT_CONFIGURED", "the dashboard session key is not configured"); return done(503); }
      if (!keyMatches(req.headers["x-session-api-key"], expected)) { fail(res, 401, "UNAUTHORIZED", "missing or invalid session key"); return done(401); }
      if (req.method !== "GET" && req.method !== "HEAD") { res.setHeader("Allow", "GET"); fail(res, 405, "READ_ONLY", "the Agent V dashboard API is read-only"); return done(405); }
      if (!path.startsWith(API_PREFIX)) { fail(res, 404, "NOT_FOUND", "not found"); return done(404); }
      const route = path.slice(API_PREFIX.length) || "/";
      const parts = route.split("/").filter(Boolean);

      if (route === "/health") {
        const cfg = loadConfig();
        const as = await probe(cfg.agentServer.url);
        send(res, 200, { ok: true, readOnly: true, api: { startedAt, pid: process.pid }, home: { path: configView(cfg).home, initialized: existsSync(paths.config()) }, agentServer: { url: cfg.agentServer.url, ...as }, subscription: latestSubscription() ?? null });
        return done(200);
      }
      if (route === "/config") { send(res, 200, configView()); return done(200); }
      if (route === "/projects") { send(res, 200, { projects: projects() }); return done(200); }
      if (route === "/changes") { send(res, 200, changes()); return done(200); }
      if (route === "/tasks") { send(res, 200, { tasks: listTasks() }); return done(200); }
      if (parts[0] === "tasks" && parts.length === 2) {
        const d = taskDetail(parts[1]);
        if (!d) { fail(res, 404, "NOT_FOUND", "unknown task"); return done(404); }
        send(res, 200, d); return done(200);
      }
      if (parts[0] === "tasks" && parts.length === 3 && parts[2] === "journal") {
        const after = Number(url.searchParams.get("afterSeq") ?? "0");
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? "500")));
        if (!Number.isInteger(after) || after < 0 || !Number.isFinite(limit)) { fail(res, 400, "BAD_REQUEST", "afterSeq must be a non-negative integer"); return done(400); }
        const s = journalSlice(parts[1], after, Math.floor(limit));
        if (!s) { fail(res, 404, "NOT_FOUND", "unknown task"); return done(404); }
        send(res, 200, s); return done(200);
      }
      fail(res, 404, "NOT_FOUND", "not found");
      return done(404);
    } catch (e) {
      fail(res, 500, "INTERNAL", `internal error: ${(e as Error).message}`);
      return done(500);
    }
  });
}

/** Start on 127.0.0.1 only. */
export function listenLoopback(server: Server, port: number, host = "127.0.0.1"): Promise<number> {
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) return Promise.reject(new Error(`refusing to bind the Agent V dashboard API to ${host}: loopback only`));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host === "localhost" ? "127.0.0.1" : host, () => {
      const a = server.address();
      resolve(typeof a === "object" && a ? a.port : port);
    });
  });
}
