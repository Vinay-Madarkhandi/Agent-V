// REL-16: the task journal never continues from an ambiguous or corrupted state, and never silently
// discards a committed record. Deterministic (temp dirs; injected I/O faults).
import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal, JournalCorruptError } from "../src/journal.ts";
import { appendDurable } from "../src/util/fs.ts";

type S = { n: number; seen: string[] };
const reducer = (s: S, e: { type: string; data: unknown }): S => ({ n: s.n + 1, seen: [...s.seen, (e.data as { v: string }).v] });
const initial = (): S => ({ n: 0, seen: [] });
const dir = () => mkdtempSync(join(tmpdir(), "sv-journal-"));
const lines = (d: string) => readFileSync(join(d, "journal.jsonl"), "utf8").split("\n").filter(Boolean);

describe("REL-16 journal durability", () => {
  it("a failed write leaves state unchanged and refuses every further append in this process", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial, 20, "1", { io: { append: () => { throw new Error("EIO"); } } });
    expect(() => j.append("x", { v: "a" })).toThrow(/EIO|journal/i);
    expect(j.state.n).toBe(0);
    expect(() => j.append("x", { v: "b" })).toThrow(/journal/i);
    expect(new Journal<S>(d, reducer, initial).load().state.n).toBe(0);
  });

  it("a failed sync after the bytes reached disk never produces a duplicate sequence number", () => {
    const d = dir();
    let failNext = false;
    const io = { append: (f: string, l: string) => { appendDurable(f, l); if (failNext) throw new Error("fsync failed"); } };
    const j = new Journal<S>(d, reducer, initial, 20, "1", { io });
    j.append("x", { v: "a" });
    failNext = true;
    expect(() => j.append("x", { v: "b" })).toThrow();
    failNext = false;
    expect(() => j.append("x", { v: "c" })).toThrow(/journal/i); // poisoned: no seq 2 written twice
    const r = new Journal<S>(d, reducer, initial).load();
    expect(r.state.seen).toEqual(["a", "b"]); // what is on disk is the truth for the next process
    expect(lines(d).map((l) => JSON.parse(l).seq)).toEqual([1, 2]);
  });

  it("a partial final record is truncated, its bytes are preserved for audit, and the repair is reported", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial);
    j.append("x", { v: "a" });
    appendFileSync(join(d, "journal.jsonl"), '{"seq":2,"ts":"t","type":"x","da');
    const r = new Journal<S>(d, reducer, initial).load();
    expect(r.repairedTail).toBe(true);
    expect(r.state.seen).toEqual(["a"]);
    const kept = readdirSync(d).filter((f) => f.startsWith("journal.jsonl.discarded-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(d, kept[0]), "utf8")).toContain('"seq":2');
    expect(new Journal<S>(d, reducer, initial).load().repairedTail).toBe(false); // interrupted/repeated recovery is idempotent
  });

  it("a complete, checksummed final record with a wrong sequence number is corruption, not a torn write", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial);
    j.append("x", { v: "a" });
    j.append("x", { v: "b" });
    const dup = lines(d)[1];
    appendFileSync(join(d, "journal.jsonl"), dup + "\n"); // duplicate record (seq 2 again), fully written
    expect(() => new Journal<S>(d, reducer, initial).load()).toThrow(JournalCorruptError);
    expect(lines(d)).toHaveLength(3); // nothing silently discarded
  });

  it("an invalid sequence number in the middle refuses loading", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial);
    for (const v of ["a", "b", "c"]) j.append("x", { v });
    const ls = lines(d);
    writeFileSync(join(d, "journal.jsonl"), [ls[0], ls[2], ls[1]].join("\n") + "\n");
    expect(() => new Journal<S>(d, reducer, initial).load()).toThrow(JournalCorruptError);
  });

  it("a snapshot that does not match the journal it claims to summarize is ignored (full replay)", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial);
    for (const v of ["a", "b"]) j.append("x", { v });
    j.snapshot();
    // The journal is replaced by a different history of the same length (e.g. restored from elsewhere).
    const other = dir();
    const k = new Journal<S>(other, reducer, initial);
    for (const v of ["x", "y"]) k.append("x", { v });
    writeFileSync(join(d, "journal.jsonl"), readFileSync(join(other, "journal.jsonl")));
    const r = new Journal<S>(d, reducer, initial).load();
    expect(r.fromSnapshot).toBe(false);
    expect(r.state.seen).toEqual(["x", "y"]);
  });

  it("a snapshot AHEAD of the journal (committed records lost) refuses loading instead of replaying a shorter history", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial);
    for (const v of ["a", "b", "c"]) j.append("x", { v });
    j.snapshot();
    writeFileSync(join(d, "journal.jsonl"), lines(d).slice(0, 2).join("\n") + "\n");
    expect(() => new Journal<S>(d, reducer, initial).load()).toThrow(/committed records are missing/);
  });

  it("a repair interrupted after preserving the torn bytes but before truncating completes on the next load", () => {
    const d = dir();
    new Journal<S>(d, reducer, initial).append("x", { v: "a" });
    appendFileSync(join(d, "journal.jsonl"), '{"seq":2,"ts":"t"');
    Journal.readEntries(join(d, "journal.jsonl"), { repair: true });
    // The first repair preserved the bytes; re-create the state where it died before truncating.
    appendFileSync(join(d, "journal.jsonl"), '{"seq":2,"ts":"t"');
    const r = new Journal<S>(d, reducer, initial).load();
    expect(r.state.seen).toEqual(["a"]);
    expect(readdirSync(d).filter((f) => f.startsWith("journal.jsonl.discarded-"))).toHaveLength(1);
  });

  it("a complete final record that only lost its newline was committed and is kept", () => {
    const d = dir();
    const j = new Journal<S>(d, reducer, initial);
    j.append("x", { v: "a" });
    j.append("x", { v: "b" });
    const raw = readFileSync(join(d, "journal.jsonl"), "utf8");
    writeFileSync(join(d, "journal.jsonl"), raw.slice(0, -1));
    const r = new Journal<S>(d, reducer, initial).load();
    expect(r.state.seen).toEqual(["a", "b"]);
    const k = new Journal<S>(d, reducer, initial); k.load(); k.append("x", { v: "c" });
    expect(lines(d).map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3]);
  });
});
