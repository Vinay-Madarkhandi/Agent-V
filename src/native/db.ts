import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildKnowledgeGraph, type GraphEdge, type GraphEntity } from "./graph.ts";
import { defaultAuthority, defaultCategory, tokens, type Document, type Entry, type Status } from "./model.ts";
import { buildSemanticVector, cosineSimilarity, expandConceptTerms, type SparseVector } from "./semantic.ts";

const SCHEMA_VERSION = "3";
const fingerprintCache = new WeakMap<Document, string>();

function openDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const curSchema = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  if (curSchema?.value !== SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS entries_fts;
      DROP TABLE IF EXISTS entry_vectors;
      DELETE FROM meta WHERE key = 'fingerprint';
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      kind TEXT NOT NULL,
      category TEXT NOT NULL,
      authority TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL,
      key_name TEXT,
      created TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status, kind, priority);
    CREATE INDEX IF NOT EXISTS idx_entries_key ON entries(key_name);
    CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
      id UNINDEXED,
      text,
      key_name,
      tags,
      evidence,
      category,
      kind,
      files,
      applies_when,
      not_when,
      tokenize = 'porter unicode61'
    );
    CREATE TABLE IF NOT EXISTS entry_vectors (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      vector TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entry_vectors_status ON entry_vectors(status);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      outcome TEXT,
      updated TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS edges (
      src TEXT NOT NULL,
      rel TEXT NOT NULL,
      dst TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      PRIMARY KEY (src, rel, dst)
    );
    CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src);
    CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst);
  `);
  return db;
}

export function documentFingerprint(data: Document): string {
  const cached = fingerprintCache.get(data);
  if (cached) return cached;
  const fp = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  fingerprintCache.set(data, fp);
  return fp;
}

function syncIntoOpenDb(db: DatabaseSync, data: Document, fingerprint = documentFingerprint(data)): void {
  const isSynced = () => {
    const curSchema = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    const curFp = db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get() as { value: string } | undefined;
    return curSchema?.value === SCHEMA_VERSION && curFp?.value === fingerprint;
  };
  if (isSynced()) return;

  const graph = buildKnowledgeGraph(data);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (isSynced()) {
      db.exec("COMMIT");
      return;
    }
    db.exec("DELETE FROM entries; DELETE FROM entries_fts; DELETE FROM entry_vectors; DELETE FROM sessions; DELETE FROM entities; DELETE FROM edges;");
    const insertEntry = db.prepare(
      "INSERT INTO entries (id, scope, kind, category, authority, status, priority, key_name, created, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertFts = db.prepare(
      "INSERT INTO entries_fts (id, text, key_name, tags, evidence, category, kind, files, applies_when, not_when) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertVector = db.prepare(
      "INSERT INTO entry_vectors (id, status, vector) VALUES (?, ?, ?)",
    );
    for (const e of data.entries) {
      const category = e.category ?? defaultCategory(e.kind);
      const authority = defaultAuthority(e);
      const filesText = (e.files ?? []).join(" ");
      insertEntry.run(e.id, e.scope, e.kind, category, authority, e.status, e.priority, e.key ?? null, e.created, JSON.stringify(e));
      insertFts.run(
        e.id,
        e.text,
        e.key ?? "",
        e.tags.join(" "),
        e.evidence,
        category,
        e.kind,
        filesText,
        e.appliesWhen ?? "",
        e.notWhen ?? "",
      );
      const vec = buildSemanticVector(`${e.text} ${e.key ?? ""} ${e.tags.join(" ")} ${category} ${e.kind} ${filesText} ${e.appliesWhen ?? ""} ${e.evidence}`);
      insertVector.run(e.id, e.status, JSON.stringify(vec));
    }

    const insertSession = db.prepare(
      "INSERT INTO sessions (id, status, outcome, updated, json) VALUES (?, ?, ?, ?, ?)",
    );
    for (const s of data.sessions) {
      insertSession.run(s.id, s.status, s.outcome ?? null, s.updated, JSON.stringify(s));
    }

    const insertEntity = db.prepare("INSERT OR REPLACE INTO entities (id, type, label) VALUES (?, ?, ?)");
    for (const ent of graph.entities) {
      insertEntity.run(ent.id, ent.type, ent.label);
    }

    const insertEdge = db.prepare("INSERT OR REPLACE INTO edges (src, rel, dst, weight) VALUES (?, ?, ?, ?)");
    for (const edge of graph.edges) {
      insertEdge.run(edge.src, edge.rel, edge.dst, edge.weight);
    }

    const upsertMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    upsertMeta.run("schema_version", SCHEMA_VERSION);
    upsertMeta.run("fingerprint", fingerprint);
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

export function syncDatabase(directory: string, data: Document): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dbPath = join(directory, "native-memory.sqlite");
  const db = openDb(dbPath);
  try {
    syncIntoOpenDb(db, data);
  } finally {
    db.close();
  }
  return dbPath;
}

export function ensureDatabaseSynced(directory: string, data: Document): string {
  return syncDatabase(directory, data);
}

export function buildFtsMatchQuery(query: string, expandConcepts = false): string | undefined {
  const terms = expandConcepts ? expandConceptTerms(query, 16) : [...new Set(tokens(query))].slice(0, 12);
  if (!terms.length) return undefined;
  return terms.map(t => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

export interface FtsHit {
  id: string;
  ftsScore: number;
}

function scaleBm25(rank: number): number {
  const r = Number.isFinite(rank) ? rank : 0;
  // Strictly monotonic over (-inf, +inf) into (0.5, 1.5), preserving rank differences on tiny corpora while beating 0.35 graph links.
  return Number((0.5 + 1 / (1 + Math.exp(-r))).toFixed(5));
}

export function queryFtsAndNeighbors(
  directory: string,
  data: Document,
  query: string,
  status: Status,
  limit = 64,
  includeCandidates = false,
): { hits: Map<string, number>; semanticScores: Map<string, number>; graphRelatedIds: Set<string> } {
  const hits = new Map<string, number>();
  const semanticScores = new Map<string, number>();
  const graphRelatedIds = new Set<string>();
  const ftsQuery = buildFtsMatchQuery(query, false);
  const queryVec = buildSemanticVector(query);
  const hasVec = Object.keys(queryVec).length > 0;
  if (!ftsQuery && !hasVec) return { hits, semanticScores, graphRelatedIds };

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dbPath = join(directory, "native-memory.sqlite");
  const db = openDb(dbPath);
  try {
    syncIntoOpenDb(db, data);
    const seedEntryNodes: string[] = [];
    if (ftsQuery) {
      const bm25Expr = "-bm25(entries_fts, 0.0, 2.0, 1.8, 1.3, 0.8, 0.5, 0.5, 1.4, 1.0, 0.8)";
      const rows = (includeCandidates && status === "accepted"
        ? db.prepare(
            `SELECT f.id AS id, ${bm25Expr} AS rank
             FROM entries_fts f
             JOIN entries e ON e.id = f.id
             WHERE entries_fts MATCH ? AND e.status IN ('accepted', 'candidate')
             ORDER BY rank DESC
             LIMIT ?`,
          ).all(ftsQuery, limit)
        : db.prepare(
            `SELECT f.id AS id, ${bm25Expr} AS rank
             FROM entries_fts f
             JOIN entries e ON e.id = f.id
             WHERE entries_fts MATCH ? AND e.status = ?
             ORDER BY rank DESC
             LIMIT ?`,
          ).all(ftsQuery, status, limit)) as unknown as { id: string; rank: number }[];

      for (const r of rows) {
        hits.set(r.id, scaleBm25(Number(r.rank)));
        seedEntryNodes.push(`entry:${r.id}`);
      }
    }

    if (hasVec) {
      const vecRows = (includeCandidates && status === "accepted"
        ? db.prepare("SELECT id, vector FROM entry_vectors WHERE status IN ('accepted', 'candidate')").all()
        : db.prepare("SELECT id, vector FROM entry_vectors WHERE status = ?").all(status)) as unknown as { id: string; vector: string }[];
      for (const row of vecRows) {
        try {
          const vec = JSON.parse(row.vector) as SparseVector;
          const sim = cosineSimilarity(queryVec, vec);
          if (sim >= 0.16) {
            semanticScores.set(row.id, Number(sim.toFixed(5)));
            if (!hits.has(row.id) && sim >= 0.25 && seedEntryNodes.length < 12) {
              seedEntryNodes.push(`entry:${row.id}`);
            }
          }
        } catch { /* ignore malformed vector row */ }
      }
    }

    if (seedEntryNodes.length) {
      const edgeStmt = db.prepare(
        `SELECT dst FROM edges WHERE src = ? AND dst LIKE 'entry:%' AND rel IN ('related_to', 'supersedes', 'contradicts', 'depends_on')
         UNION
         SELECT src FROM edges WHERE dst = ? AND src LIKE 'entry:%' AND rel IN ('related_to', 'supersedes', 'contradicts', 'depends_on')`,
      );
      for (const node of seedEntryNodes.slice(0, 8)) {
        const neighbors = edgeStmt.all(node, node) as unknown as { dst?: string; src?: string }[];
        for (const n of neighbors) {
          const target = n.dst ?? n.src;
          if (target?.startsWith("entry:")) {
            const entryId = target.slice(6);
            if (!hits.has(entryId)) graphRelatedIds.add(entryId);
          }
        }
      }
    }
  } finally {
    db.close();
  }
  return { hits, semanticScores, graphRelatedIds };
}

export interface GraphNeighborhood {
  center?: string;
  entities: GraphEntity[];
  edges: GraphEdge[];
  entries: Entry[];
}

export function queryGraphFromStores(
  stores: { directory: string; data: Document }[],
  opts: { id?: string; entity?: string; query?: string; limit?: number } = {},
): GraphNeighborhood {
  const limit = Math.min(Math.max(1, opts.limit ?? 25), 100);
  const allEntries = new Map<string, Entry>();
  const entityMap = new Map<string, GraphEntity>();
  const edgeMap = new Map<string, GraphEdge>();

  for (const s of stores) {
    if (!s.data.entries.length && !s.data.sessions.length) continue;
    for (const e of s.data.entries) allEntries.set(e.id, e);
    mkdirSync(s.directory, { recursive: true, mode: 0o700 });
    const dbPath = join(s.directory, "native-memory.sqlite");
    const db = openDb(dbPath);
    try {
      syncIntoOpenDb(db, s.data);
      const seedNodes = new Set<string>();
      if (opts.id) seedNodes.add(opts.id.startsWith("entry:") || opts.id.startsWith("session:") ? opts.id : `entry:${opts.id}`);
      if (opts.entity) {
        const pattern = `%${opts.entity.toLowerCase()}%`;
        const matches = db.prepare("SELECT id FROM entities WHERE lower(id) LIKE ? OR lower(label) LIKE ? LIMIT 12").all(pattern, pattern) as unknown as { id: string }[];
        for (const m of matches) seedNodes.add(m.id);
      }
      if (opts.query) {
        const fts = buildFtsMatchQuery(opts.query);
        if (fts) {
          const matches = db.prepare("SELECT id FROM entries_fts WHERE entries_fts MATCH ? LIMIT 8").all(fts) as unknown as { id: string }[];
          for (const m of matches) seedNodes.add(`entry:${m.id}`);
        }
      }

      if (!opts.id && !opts.entity && !opts.query) {
        const ents = db.prepare("SELECT id, type, label FROM entities LIMIT ?").all(limit) as unknown as GraphEntity[];
        const eds = db.prepare("SELECT src, rel, dst, weight FROM edges LIMIT ?").all(limit * 2) as unknown as GraphEdge[];
        for (const ent of ents) entityMap.set(ent.id, ent);
        for (const ed of eds) edgeMap.set(`${ed.src}\0${ed.rel}\0${ed.dst}`, ed);
      } else if (seedNodes.size) {
        const visited = new Set<string>(seedNodes);
        const edgeStmt = db.prepare("SELECT src, rel, dst, weight FROM edges WHERE src = ? OR dst = ? LIMIT ?");
        for (const seed of seedNodes) {
          const eds = edgeStmt.all(seed, seed, limit) as unknown as GraphEdge[];
          for (const ed of eds) {
            edgeMap.set(`${ed.src}\0${ed.rel}\0${ed.dst}`, ed);
            visited.add(ed.src);
            visited.add(ed.dst);
          }
        }
        const entStmt = db.prepare("SELECT id, type, label FROM entities WHERE id = ?");
        for (const nodeId of visited) {
          const ent = entStmt.get(nodeId) as unknown as GraphEntity | undefined;
          if (ent) entityMap.set(ent.id, ent);
        }
      }
    } finally {
      db.close();
    }
  }

  const relatedEntries: Entry[] = [];
  for (const ent of entityMap.values()) {
    if (ent.type === "entry") {
      const entry = allEntries.get(ent.id.slice(6));
      if (entry) relatedEntries.push(entry);
    }
  }

  return {
    ...(opts.id || opts.entity || opts.query ? { center: opts.id ?? opts.entity ?? opts.query } : {}),
    entities: [...entityMap.values()].slice(0, limit),
    edges: [...edgeMap.values()].slice(0, limit * 2),
    entries: relatedEntries.slice(0, limit),
  };
}
