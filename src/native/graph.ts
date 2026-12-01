import { normalized, type Document, type EdgeRelation, type Entry } from "./model.ts";

export interface GraphEntity {
  id: string;
  type: "entry" | "session" | "subject" | "tag" | "file" | "symbol";
  label: string;
}

export interface GraphEdge {
  src: string;
  rel: EdgeRelation;
  dst: string;
  weight: number;
}

export interface KnowledgeGraph {
  entities: GraphEntity[];
  edges: GraphEdge[];
}

const FILE_EXT_RE = /\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|json|toml|ya?ml|md|sql|sh|css|html)\b/g;
const REL_PATH_RE = /\b(?:[A-Za-z0-9_.-]+\/){1,5}[A-Za-z0-9_.-]+\b/g;
const CAMEL_SYMBOL_RE = /\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g;

export function extractReferencedFiles(text: string, explicitFiles?: string[]): string[] {
  const out = new Set<string>(explicitFiles ?? []);
  for (const m of text.match(REL_PATH_RE) ?? []) {
    if (!m.startsWith("http") && !/^\d+\/\d+$/.test(m)) out.add(m.replace(/^\.\//, ""));
  }
  for (const m of text.match(FILE_EXT_RE) ?? []) {
    out.add(m);
  }
  return [...out].slice(0, 24);
}

export function extractSymbols(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.match(CAMEL_SYMBOL_RE) ?? []) out.add(m);
  for (const m of text.match(/`([A-Za-z0-9_.:/-]{3,48})`/g) ?? []) {
    const clean = m.slice(1, -1);
    if (!clean.includes(" ")) out.add(clean);
  }
  return [...out].slice(0, 20);
}

export function extractEntryGraph(entry: Entry): { entities: GraphEntity[]; edges: GraphEdge[] } {
  const entities: GraphEntity[] = [];
  const edges: GraphEdge[] = [];
  const entryNode = `entry:${entry.id}`;
  const addEntity = (id: string, type: GraphEntity["type"], label: string, rel: EdgeRelation, weight = 1) => {
    entities.push({ id, type, label });
    edges.push({ src: entryNode, rel, dst: id, weight });
  };

  entities.push({ id: entryNode, type: "entry", label: entry.key ?? entry.text.slice(0, 80) });

  if (entry.key) {
    const cleanKey = normalized(entry.key);
    if (!cleanKey.startsWith("session:")) {
      addEntity(`subject:${cleanKey}`, "subject", cleanKey, "about", 1.5);
    }
  }

  for (const tag of entry.tags) {
    const clean = normalized(tag);
    addEntity(`tag:${clean}`, "tag", clean, "about", 0.8);
  }

  for (const file of extractReferencedFiles(`${entry.text} ${entry.evidence}`, entry.files)) {
    addEntity(`file:${file}`, "file", file, "applies_to_file", 1.2);
  }

  for (const sym of extractSymbols(entry.text)) {
    addEntity(`symbol:${sym}`, "symbol", sym, "about", 0.9);
  }

  const sessionIds = new Set<string>();
  for (const s of entry.support) {
    if (s.sessionId) sessionIds.add(s.sessionId);
  }
  for (const sid of sessionIds) {
    addEntity(`session:${sid}`, "session", sid, "derived_from_session", 1.0);
  }

  if (entry.supersedes) {
    edges.push({ src: entryNode, rel: "supersedes", dst: `entry:${entry.supersedes}`, weight: 1.5 });
  }
  for (const depId of entry.dependsOn ?? []) {
    edges.push({ src: entryNode, rel: "depends_on", dst: `entry:${depId}`, weight: 1.3 });
  }
  for (const otherId of entry.contradicts ?? []) {
    edges.push({ src: entryNode, rel: "contradicts", dst: `entry:${otherId}`, weight: 1.4 });
  }

  return { entities, edges };
}

export function buildKnowledgeGraph(doc: Pick<Document, "entries" | "sessions">): KnowledgeGraph {
  const entityMap = new Map<string, GraphEntity>();
  const edgeMap = new Map<string, GraphEdge>();

  const putEntity = (entity: GraphEntity) => {
    if (!entityMap.has(entity.id)) entityMap.set(entity.id, entity);
  };
  const putEdge = (edge: GraphEdge) => {
    const k = `${edge.src}\0${edge.rel}\0${edge.dst}`;
    const prev = edgeMap.get(k);
    if (!prev || edge.weight > prev.weight) edgeMap.set(k, edge);
  };

  for (const session of doc.sessions) {
    const sid = `session:${session.id}`;
    putEntity({ id: sid, type: "session", label: session.title });
    for (const file of session.handoff?.touchedFiles ?? []) {
      const fid = `file:${file}`;
      putEntity({ id: fid, type: "file", label: file });
      putEdge({ src: sid, rel: "applies_to_file", dst: fid, weight: 1.0 });
    }
  }

  const subjectToEntries = new Map<string, Entry[]>();
  const fileToEntries = new Map<string, Entry[]>();

  for (const entry of doc.entries) {
    const { entities, edges } = extractEntryGraph(entry);
    for (const entity of entities) putEntity(entity);
    for (const edge of edges) {
      putEdge(edge);
      if (edge.dst.startsWith("subject:")) {
        subjectToEntries.set(edge.dst, [...(subjectToEntries.get(edge.dst) ?? []), entry]);
      } else if (edge.dst.startsWith("file:")) {
        fileToEntries.set(edge.dst, [...(fileToEntries.get(edge.dst) ?? []), entry]);
      }
    }
  }

  const linkShared = (bucket: Map<string, Entry[]>, weight: number) => {
    for (const group of bucket.values()) {
      if (group.length < 2 || group.length > 16) continue;
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i], b = group[j];
          if (a.supersedes === b.id || b.supersedes === a.id) continue;
          putEdge({ src: `entry:${a.id}`, rel: "related_to", dst: `entry:${b.id}`, weight });
          putEdge({ src: `entry:${b.id}`, rel: "related_to", dst: `entry:${a.id}`, weight });
        }
      }
    }
  };

  linkShared(subjectToEntries, 1.1);
  linkShared(fileToEntries, 0.8);

  return {
    entities: [...entityMap.values()],
    edges: [...edgeMap.values()],
  };
}
