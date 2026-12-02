import { retention } from "./retrieval.ts";
import type { Career, Document, Entry } from "./model.ts";

export const LEVELS = [
  { name: "Intern", min: 0 }, { name: "Junior", min: 50 }, { name: "Mid", min: 250 }, { name: "Senior", min: 800 }, { name: "Staff", min: 2000 },
] as const;

export interface ExperienceProfile {
  level: string;
  xp: number;
  nextLevel: { name: string; xpNeeded: number } | null;
  sessions: { total: number; success: number; partial: number; failure: number };
  successRate: number;
  provenProcedures: number;
  knowledge: number;
  mistakesLearned: number;
  patterns: number;
  topAreas: string[];
  /** Per-area completed-session stats, from sessions' handoff.touchedFiles. */
  areas: { [area: string]: { sessions: number; success: number; failure: number } };
  pitfalls: { id: string; text: string }[];
  stance: string;
  career?: Career;
}

const ROOTS = new Set(["src", "lib", "packages", "apps"]);
export function areaOf(file: string): string | undefined {
  const parts = file.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter(Boolean);
  if (parts.length < 2) return parts.length ? parts[0] : undefined;
  return ROOTS.has(parts[0]) ? `${parts[0]}/${parts[1]}` : parts[0];
}

function stanceFor(level: string): string {
  if (level === "Intern" || level === "Junior") return "Verify assumptions against code and tests; consult memory before acting; ask when a rule is unclear.";
  if (level === "Mid") return "Apply proven procedures; verify non-trivial changes with tests.";
  return "Rely on proven procedures and patterns; flag deviations from recorded decisions and mentor via clear handoffs.";
}

export function computeExperience(folderDoc: Document, userDoc: Document | undefined, nowMs = Date.now()): ExperienceProfile {
  const done = folderDoc.sessions.filter(s => s.status === "completed" && s.outcome);
  const count = (o: string) => done.filter(s => s.outcome === o).length;
  const success = count("success"), partial = count("partial"), failure = count("failure");
  const byId = new Map(folderDoc.entries.map(e => [e.id, e]));
  // A failure teaches when it produced at least one lesson candidate beyond its own episode.
  const failuresTaught = done.filter(s => s.outcome === "failure" &&
    (s.candidateIds ?? []).some(id => { const e = byId.get(id); return !!e && e.kind !== "episodic"; })).length;
  const accepted = folderDoc.entries.filter(e => e.status === "accepted");
  const procedural = accepted.filter(e => e.kind === "procedural").length;
  const semantic = accepted.filter(e => e.kind === "semantic").length;
  const corrections = accepted.filter(e => e.category === "correction").length;
  const patterns = accepted.filter(e => e.tags.includes("generalized")).length;
  const useful = folderDoc.entries.reduce((n, e) => n + e.feedback.filter(f => f.outcome === "useful").length, 0);
  const xp = 10 * success + 4 * partial + 6 * failuresTaught + 15 * procedural + 8 * semantic + 12 * corrections + 20 * patterns + 2 * useful;

  const areaCount = new Map<string, number>();
  const bump = (f: string) => { const a = areaOf(f); if (a) areaCount.set(a, (areaCount.get(a) ?? 0) + 1); };
  for (const e of accepted) (e.files ?? []).forEach(bump);
  for (const s of folderDoc.sessions) (s.handoff?.touchedFiles ?? []).forEach(bump);
  const areas: ExperienceProfile["areas"] = {};
  for (const s of done) {
    const seen = new Set((s.handoff?.touchedFiles ?? []).map(areaOf).filter((a): a is string => !!a));
    for (const a of seen) {
      const st = areas[a] ??= { sessions: 0, success: 0, failure: 0 };
      st.sessions++;
      if (s.outcome === "success") st.success++;
      if (s.outcome === "failure") st.failure++;
    }
  }
  const topAreas = [...areaCount].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([a]) => a);

  let idx = 0;
  LEVELS.forEach((l, i) => { if (xp >= l.min) idx = i; });
  if (idx >= 4 && (topAreas.length < 8 || patterns < 5)) idx = 3;
  if (idx >= 3 && topAreas.length < 4) idx = 2;
  const level = LEVELS[idx].name;
  const next = LEVELS[idx + 1];
  const pitfallPool: Entry[] = folderDoc.entries.filter(e =>
    (e.status === "accepted" && (e.category === "correction" || e.category === "constraint")) ||
    ((e.status === "accepted" || e.status === "candidate") && e.kind === "episodic" && e.tags.includes("recovery")));
  const pitfalls = pitfallPool.map(e => ({ e, r: retention(e, nowMs) })).sort((a, b) => b.r - a.r).slice(0, 3)
    .map(({ e }) => ({ id: e.id, text: e.text.replace(/\s+/g, " ").slice(0, 160) }));
  const career = userDoc?.meta?.career;
  return {
    level, xp,
    nextLevel: next ? { name: next.name, xpNeeded: Math.max(0, next.min - xp) } : null,
    sessions: { total: done.length, success, partial, failure },
    successRate: done.length ? Number((success / done.length).toFixed(2)) : 0,
    provenProcedures: procedural, knowledge: semantic, mistakesLearned: corrections, patterns,
    topAreas: topAreas.slice(0, 5), areas, pitfalls, stance: stanceFor(level),
    ...(career ? { career } : {}),
  };
}

export function formatExperience(p: ExperienceProfile): string {
  const lines = [
    `Experience in this folder: ${p.level} (${p.xp} XP${p.nextLevel ? `, ${p.nextLevel.xpNeeded} to ${p.nextLevel.name}` : ""}) · ${p.sessions.total} sessions, ${Math.round(p.successRate * 100)}% success · ${p.provenProcedures} proven procedures · ${p.mistakesLearned} mistakes learned`,
  ];
  if (p.topAreas.length) lines.push(`Top areas: ${p.topAreas.join(", ")}`);
  if (p.pitfalls.length) lines.push(`Known pitfalls: ${p.pitfalls.map(x => x.text.slice(0, 80)).join(" | ")}`);
  lines.push(`Stance: ${p.stance}`);
  if (p.career) lines.push(`Career: ${p.career.sessions} sessions across ${p.career.folders.length} projects since ${p.career.since.slice(0, 10)}`);
  return lines.join("\n");
}
