import { createInterface } from "node:readline";
import { redact } from "../util/misc.ts";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export type Json = Record<string, unknown>;
export interface Tool { name: string; description: string; inputSchema: Json; run: (args: Json) => Promise<string> | string }

export async function serveTools(tools: Tool[], name: string, instructions: string, io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = { input: process.stdin, output: process.stdout }): Promise<void> {

  const send = (m: Json) => io.output.write(JSON.stringify(m) + "\n");
  const rl = createInterface({ input: io.input });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: { jsonrpc?: string; id?: number | string; method?: string; params?: Json };
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });
      continue;
    }
    if (msg.id === undefined) continue; // notifications (initialized, cancelled, …)
    const reply = (result: Json) => send({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "");
        reply({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name, title: "Agent V", version: "1.0.0" },
          instructions });
        break;
      }
      case "ping": reply({}); break;
      case "tools/list": reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }); break;
      case "tools/call": {
        const t = tools.find((x) => x.name === msg.params?.name);
        if (!t) { fail(-32602, `unknown tool ${String(msg.params?.name)}`); break; }
        try {
          const args = msg.params?.arguments === undefined ? {} : msg.params.arguments;
          if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("expected an arguments object");
          if (t.inputSchema.additionalProperties === false &&
              Object.keys(args).some(key => !Object.hasOwn(t.inputSchema.properties as Json, key))) {
            throw new Error("unexpected tool argument");
          }
          reply({ content: [{ type: "text", text: await t.run(args as Json) }] });
        }
        catch (e) { reply({ content: [{ type: "text", text: redact((e as Error).message) }], isError: true }); }
        break;
      }
      default: fail(-32601, `method not found: ${msg.method}`);
    }
  }
}
