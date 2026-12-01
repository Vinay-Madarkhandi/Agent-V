import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJson, writeJson } from "../util/fs.ts";
import { withFileLock } from "../util/lock.ts";
import { findSecret } from "../util/misc.ts";

type Status = "candidate" | "accepted" | "rejected";
interface Entry { id: string; text: string; evidence: string; status: Status; created: string; decided?: string }
interface Memory { version: 1; folder: string; entries: Entry[] }

export class FolderMemory {
  readonly folder: string;
  readonly directory: string;
  constructor(folder: string, storage?: string) {
    this.folder = realpathSync(folder);
    if (!statSync(this.folder).isDirectory()) throw new Error("expected a folder");
    this.directory = storage
      ? join(resolve(storage), createHash("sha256").update(this.folder).digest("hex"))
      : join(this.folder, ".agent-v");
  }

  private read(): Memory {
    const data = readJson<Memory>(join(this.directory, "native-memory.json"));
    if (data === undefined) return { version: 1, folder: this.folder, entries: [] };
    if (data?.version !== 1 || data.folder !== this.folder || !Array.isArray(data.entries) ||
        !data.entries.every(e => e && typeof e.id === "string" && typeof e.text === "string" &&
          typeof e.evidence === "string" && typeof e.created === "string" && ["candidate", "accepted", "rejected"].includes(e.status))) {
      throw new Error("unrecognized memory format or folder mismatch");
    }
    return data;
  }

  private update(fn: (data: Memory) => Entry): Entry {
    return withFileLock(join(this.directory, "native-memory.lock"), "update native memory", () => {
      const data = this.read();
      const entry = fn(data);
      writeJson(join(this.directory, "native-memory.json"), data);
      return entry;
    });
  }

  propose(text: unknown, evidence: unknown): Entry {
    if (typeof text !== "string" || !text.trim() || text.length > 4000 ||
        typeof evidence !== "string" || !evidence.trim() || evidence.length > 2000) {
      throw new Error("supply text (1–4000 characters) and evidence (1–2000 characters)");
    }
    if (findSecret(text) || findSecret(evidence)) throw new Error("learning text and evidence must not contain credentials");
    return this.update(data => {
      const duplicate = data.entries.find(e => e.text === text.trim() && e.evidence === evidence.trim());
      if (duplicate) return duplicate;
      const entry: Entry = { id: randomUUID(), text: text.trim(), evidence: evidence.trim(),
        status: "candidate", created: new Date().toISOString() };
      data.entries.push(entry);
      return entry;
    });
  }

  decide(id: string, status: "accepted" | "rejected"): Entry {
    return this.update(data => {
      const entry = data.entries.find(e => e.id === id);
      if (!entry) throw new Error("unknown entry in this folder");
      if (entry.status === status) return entry;
      if (entry.status !== "candidate") throw new Error("entry already decided");
      entry.status = status;
      entry.decided = new Date().toISOString();
      return entry;
    });
  }

  context(query: unknown = "", status: unknown = "accepted", offset: unknown = 0) {
    if (typeof query !== "string" || typeof status !== "string" || !["candidate", "accepted", "rejected"].includes(status) ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid context filters");
    const q = query.trim().toLowerCase();
    const matches = this.read().entries.filter(e => e.status === status && (e.text + " " + e.evidence).toLowerCase().includes(q)).reverse();
    return { folder: this.folder, total: matches.length, entries: matches.slice(offset, offset + 10) };
  }
}
