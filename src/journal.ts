// Append-only task journal: the authoritative record for recovery.
// Line format: {"seq":n,"ts":"...","type":"...","data":{...},"crc":<crc32>}
// - seq is strictly monotonic (1, 2, 3, ...).
// - Each line is fsync'd before append() returns (write-ahead).
// REL-16 durability rules:
// - A TORN TAIL (the final segment is not newline-terminated and is not a complete record: a crash
//   mid-write) is truncated on load. The removed bytes are preserved beside the journal
//   (journal.jsonl.discarded-<offset>-<hash>, content-addressed, so an interrupted repair is idempotent).
// - A complete record that is merely missing its newline is kept (newline restored): it was committed.
// - Anything else that is wrong (bad checksum, wrong/duplicate/out-of-order sequence number, an
//   unparseable newline-terminated line), anywhere including the last line, is corruption: loading
//   refuses with a recovery report and the file is not modified. Committed records are never discarded.
// - An append that fails (write, sync or reducer) POISONS the journal object: the bytes may or may not be
//   on disk, so this process can no longer know the next sequence number; every later append refuses.
//   The next process re-reads the file, which is the only truth.
// - task.json is a snapshot {schema, lastSeq, lastCrc, state}; load = snapshot + replay(seq > lastSeq).
//   It is used only when it matches the journal (schema, and the checksum of record lastSeq); otherwise it
//   is ignored (full replay). A snapshot AHEAD of the journal means committed records were lost: refused.
//   A snapshot write failure never fails an append (the journal is authoritative).
import { existsSync, readFileSync, truncateSync, writeFileSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { join } from "node:path";
import { appendDurable, atomicWrite, ensureDir, readJson } from "./util/fs.ts";

export interface JournalEntry<T = unknown> {
  seq: number;
  ts: string;
  type: string;
  data: T;
}

interface Line extends JournalEntry { crc: number }

const crcOf = (e: JournalEntry) => crc32(JSON.stringify({ seq: e.seq, ts: e.ts, type: e.type, data: e.data }));

export class JournalCorruptError extends Error {
  constructor(file: string, line: number, problem: string) {
    super(
      `journal ${file} is corrupt at line ${line}: ${problem}. The Supervisor refuses to load or drive this task ` +
      `rather than guess (no record was discarded and the file was not modified). Recovery: keep a copy of the task ` +
      `directory; inspect line ${line} and its neighbours; if the corruption came from outside (editing, restore, ` +
      `disk), restore the journal from a backup. Otherwise retry the work as a new task (\`agent-v task retry\`) ` +
      `after inspecting the workspace.`,
    );
  }
}

/** Injectable I/O for fault-injection tests; production uses appendDurable (write + fsync). */
export interface JournalIo { append(file: string, line: string): void }

export interface LoadResult<S> {
  state: S;
  lastSeq: number;
  repairedTail: boolean;
  replayed: number;
  fromSnapshot: boolean;
}

export class Journal<S> {
  readonly dir: string;
  readonly file: string;
  readonly snapshotFile: string;
  private seq = 0;
  private sinceSnapshot = 0;
  private reducer: (s: S, e: JournalEntry) => S;
  private initial: () => S;
  state: S;

  private snapshotEvery: number;
  readonly schema: string;
  private io: JournalIo;
  private lastCrc: number | undefined;
  /** Set when an append failed with an unknown outcome; the object refuses further appends. */
  private poisoned: string | undefined;

  /** Timestamp source for records (injectable for controlled-clock tests; wall clock by default). */
  private clock: () => number;

  constructor(dir: string, reducer: (s: S, e: JournalEntry) => S, initial: () => S, snapshotEvery = 20, schema = "1", opts: { io?: JournalIo; clock?: () => number } = {}) {
    this.snapshotEvery = snapshotEvery;
    this.schema = schema;
    this.clock = opts.clock ?? Date.now;
    this.io = opts.io ?? { append: (f, l) => appendDurable(f, l) };
    this.dir = ensureDir(dir);
    this.file = join(dir, "journal.jsonl");
    this.snapshotFile = join(dir, "task.json");
    this.reducer = reducer;
    this.initial = initial;
    this.state = initial();
  }

  /** Read all committed entries; repairs a torn tail in place (preserving its bytes). Refuses corruption. */
  static readEntries(file: string, opts: { repair?: boolean } = {}): { entries: JournalEntry[]; repairedTail: boolean; lastCrc?: number } {
    if (!existsSync(file)) return { entries: [], repairedTail: false };
    const buf = readFileSync(file);
    const raw = buf.toString("utf8");
    const lines = raw.split("\n");
    const entries: JournalEntry[] = [];
    let offset = 0;
    let lastCrc: number | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const terminated = i < lines.length - 1; // the final split piece has no newline after it
      const lineBytes = Buffer.byteLength(line) + (terminated ? 1 : 0);
      if (line.trim() === "") { offset += lineBytes; continue; }
      let parsed: Line | undefined;
      try { parsed = JSON.parse(line) as Line; } catch { parsed = undefined; }
      const restEmpty = lines.slice(i + 1).every((l) => l.trim() === "");
      if (parsed === undefined || typeof parsed !== "object" || parsed === null) {
        // Only an unterminated final piece can be a torn write: a newline is written last, in the same write.
        if (!terminated && restEmpty) {
          if (opts.repair !== false) {
            const torn = buf.subarray(offset);
            const keep = `${file}.discarded-${offset}-${createHash("sha256").update(torn).digest("hex").slice(0, 16)}`;
            if (!existsSync(keep)) writeFileSync(keep, torn, { mode: 0o600 });
            truncateSync(file, offset);
          }
          return { entries, repairedTail: true, lastCrc };
        }
        throw new JournalCorruptError(file, i + 1, "a line that is not a complete record (not a torn final write)");
      }
      if (typeof parsed.seq !== "number" || parsed.crc !== crcOf(parsed)) throw new JournalCorruptError(file, i + 1, "checksum mismatch");
      if (parsed.seq !== entries.length + 1) throw new JournalCorruptError(file, i + 1, `sequence number ${parsed.seq} where ${entries.length + 1} was expected (duplicate, missing or reordered record)`);
      if (!terminated && opts.repair !== false) appendFileSync(file, "\n"); // complete record whose newline was lost: keep it
      const { crc, ...entry } = parsed;
      entries.push(entry);
      lastCrc = crc;
      offset += lineBytes;
    }
    return { entries, repairedTail: false, lastCrc };
  }

  /** Read-only view (no tail repair, no snapshot write): safe while another process is the writer. */
  static peek<S>(dir: string, reducer: (s: S, e: JournalEntry) => S, initial: () => S): S {
    const { entries } = Journal.readEntries(join(dir, "journal.jsonl"), { repair: false });
    return entries.reduce(reducer, initial());
  }

  load(): LoadResult<S> {
    const { entries, repairedTail, lastCrc } = Journal.readEntries(this.file);
    let state = this.initial();
    let fromSeq = 0;
    let fromSnapshot = false;
    let snap: { schema?: string; lastSeq: number; lastCrc?: number; state: S } | undefined;
    try { snap = readJson(this.snapshotFile); } catch { snap = undefined; /* unreadable snapshot: the journal is authoritative */ }
    if (snap && typeof snap.lastSeq === "number") {
      if (snap.lastSeq > entries.length && (snap.schema ?? "1") === this.schema) {
        throw new JournalCorruptError(this.file, entries.length + 1, `the snapshot covers ${snap.lastSeq} records but the journal holds only ${entries.length}: committed records are missing`);
      }
      const e = entries[snap.lastSeq - 1];
      // Snapshots predating schema versioning are schema "1"; those predating lastCrc are trusted by position.
      const matches = snap.lastSeq === 0 || (e !== undefined && (snap.lastCrc === undefined || snap.lastCrc === crcOf(e)));
      if ((snap.schema ?? "1") === this.schema && matches) {
        state = snap.state;
        fromSeq = snap.lastSeq;
        fromSnapshot = true;
      }
    }
    let replayed = 0;
    for (const e of entries) {
      if (e.seq <= fromSeq) continue;
      state = this.reducer(state, e);
      replayed++;
    }
    this.state = state;
    this.seq = entries.length;
    this.lastCrc = lastCrc;
    if (replayed > 0 || repairedTail) this.trySnapshot();
    return { state, lastSeq: this.seq, repairedTail, replayed, fromSnapshot };
  }

  append<T>(type: string, data: T): JournalEntry<T> {
    if (this.poisoned) throw new Error(`journal ${this.file} refuses appends after a failed write (${this.poisoned}); reload the task to continue from what is on disk`);
    const entry: JournalEntry<T> = { seq: this.seq + 1, ts: new Date(this.clock()).toISOString(), type, data };
    const crc = crcOf(entry);
    let next: S;
    try {
      this.io.append(this.file, JSON.stringify({ ...entry, crc }));
      next = this.reducer(this.state, entry);
    } catch (e) {
      // Unknown outcome: the record may be on disk. Never reuse this sequence number from this object.
      this.poisoned = `seq ${entry.seq} ${type}: ${(e as Error).message}`;
      throw e;
    }
    this.seq = entry.seq;
    this.lastCrc = crc;
    this.state = next;
    if (++this.sinceSnapshot >= this.snapshotEvery) this.trySnapshot();
    return entry;
  }

  snapshot(): void {
    atomicWrite(this.snapshotFile, JSON.stringify({ schema: this.schema, lastSeq: this.seq, lastCrc: this.lastCrc, state: this.state }, null, 2));
    this.sinceSnapshot = 0;
  }

  /** A snapshot is an optimisation: its failure never turns a committed append into an apparent failure. */
  private trySnapshot(): void {
    try { this.snapshot(); } catch (e) { process.stderr.write(`[supervisor] snapshot of ${this.dir} not written (${(e as Error).message}); the journal remains authoritative\n`); }
  }

  get lastSeq(): number {
    return this.seq;
  }
}
