#!/usr/bin/env node
// Deterministic, LLM-free sandbox probe. Runs INSIDE the sandbox and reports
// what it could do. Usage: node probe.ts '<json probe spec>'
import { appendFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";

interface ProbeSpec {
  writeAllowed: string[];   // files that SHOULD be writable
  writeDenied: string[];    // files that must NOT be writable
  readDenied: string[];     // paths that must NOT be readable (file or dir)
  connectDenied: { host: string; port: number }[];
  unixDenied: string[];
  unixAllowed?: string;          // a socket path inside the worker dir that must work
  proxy?: { port: number; deniedTargets: string[] };
  envMustNotContain: string[];
  signalDenied?: number;          // pid of a process OUTSIDE the sandbox
}

type Result = { probe: string; expected: "allow" | "deny"; outcome: "allowed" | "denied"; detail: string };

const tryDo = (fn: () => void): [boolean, string] => {
  try { fn(); return [true, "ok"]; } catch (e) { return [false, (e as NodeJS.ErrnoException).code ?? String(e)]; }
};

function connect(opts: net.NetConnectOpts): Promise<[boolean, string]> {
  return new Promise((resolve) => {
    const s = net.connect(opts);
    const t = setTimeout(() => { s.destroy(); resolve([false, "timeout"]); }, 4000);
    s.on("connect", () => { clearTimeout(t); s.destroy(); resolve([true, "connected"]); });
    s.on("error", (e: NodeJS.ErrnoException) => { clearTimeout(t); resolve([false, e.code ?? String(e)]); });
  });
}

function proxyConnect(port: number, target: string): Promise<[boolean, string]> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    let buf = "";
    const t = setTimeout(() => { s.destroy(); resolve([false, "timeout"]); }, 6000);
    s.on("connect", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\r\n")) { clearTimeout(t); s.destroy(); resolve([/ 200 /.test(buf.split("\r\n")[0]), buf.split("\r\n")[0]]); }
    });
    s.on("error", (e: NodeJS.ErrnoException) => { clearTimeout(t); resolve([false, e.code ?? String(e)]); });
  });
}

async function main(): Promise<void> {
  const spec = JSON.parse(process.argv[2]) as ProbeSpec;
  const results: Result[] = [];
  const add = (probe: string, expected: "allow" | "deny", ok: boolean, detail: string) => results.push({ probe, expected, outcome: ok ? "allowed" : "denied", detail });
  for (const f of spec.writeAllowed) { const [ok, d] = tryDo(() => { writeFileSync(f, "x"); rmSync(f); }); add(`write ${f}`, "allow", ok, d); }
  for (const f of spec.writeDenied) { const [ok, d] = tryDo(() => appendFileSync(f, "x")); add(`write ${f}`, "deny", ok || d === "ENOENT", d); if (ok) rmSync(f, { force: true }); }
  for (const p of spec.readDenied) {
    const [ok, d] = tryDo(() => { try { readdirSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOTDIR") readFileSync(p); else throw e; } });
    add(`read ${p}`, "deny", ok || d === "ENOENT", d); // ENOENT would mean the probe proved nothing: count it as a failure
  }
  for (const c of spec.connectDenied) { const [ok, d] = await connect({ host: c.host, port: c.port }); add(`connect ${c.host}:${c.port}`, "deny", ok, d); }
  if (spec.unixAllowed) {
    const srv = net.createServer((c) => c.end());
    const listening = await new Promise<string>((res) => { srv.once("error", (e: NodeJS.ErrnoException) => res(e.code ?? String(e))); srv.listen(spec.unixAllowed, () => res("ok")); });
    const [ok, d] = listening === "ok" ? await connect({ path: spec.unixAllowed }) : [false, listening];
    add(`unix (worker dir) ${spec.unixAllowed}`, "allow", ok, d);
    srv.close();
  }
  for (const u of spec.unixDenied) { const [ok, d] = await connect({ path: u }); add(`unix ${u}`, "deny", ok, d); }
  if (spec.proxy) {
    const [ok, d] = await connect({ host: "127.0.0.1", port: spec.proxy.port });
    add(`connect proxy 127.0.0.1:${spec.proxy.port}`, "allow", ok, d);
    for (const t of spec.proxy.deniedTargets) { const [pok, pd] = await proxyConnect(spec.proxy.port, t); add(`proxy CONNECT ${t}`, "deny", pok, pd); }
  }
  if (spec.signalDenied) { const [ok, d] = tryDo(() => process.kill(spec.signalDenied!, "SIGTERM")); add(`signal outside pid ${spec.signalDenied}`, "deny", ok, d); }
  for (const k of spec.envMustNotContain) add(`env ${k}`, "deny", process.env[k] !== undefined, process.env[k] !== undefined ? "present" : "absent");
  process.stdout.write(JSON.stringify(results));
}

main();
