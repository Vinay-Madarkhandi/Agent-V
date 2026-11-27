// Professional profile (Phase 4): the ONLY place that knows who the engineer is professionally. The
// orchestration engine never branches on a profession; it consumes a profile through four narrow seams:
//   professions          → which `profession:<id>` memory scopes are visible to tasks
//   technology detection → which technologies a task involves (from verified repository facts), used for
//                          memory applicability and retrieval relevance
//   verification adapters→ which test adapters are expected for this profile's stacks (evidence/tests.ts)
//   conventions          → nothing hardcoded: engineering preferences live in memory (personal/profession scopes)
// Organization policies (org scope + config), project knowledge (project scope + repository facts) and
// execution orchestration (supervisor/orchestration) are separate and profile-independent.
// Deliberately minimal: one profile, no profile switching or multi-profession platform (Phase 4 scope).
import type { Fact } from "../grounding/repo-facts.ts";

export interface ProfessionalProfile {
  id: string;
  title: string;
  /** Memory scopes `profession:<id>` this profile reads. */
  professions: string[];
  /** Deterministic technology detection over verified repository facts and paths. */
  technologies: { id: string; detect: (statements: string, files: string[]) => boolean }[];
  /** Test adapters this profile expects (by adapter name); other stacks fail closed for [test] criteria. */
  verificationAdapters: string[];
}

const has = (re: RegExp) => (st: string) => re.test(st);

export const DEFAULT_PROFILE: ProfessionalProfile = {
  id: "java-backend-applied-ai",
  title: "Java Backend and Applied AI Engineer",
  professions: ["java-backend", "applied-ai"],
  technologies: [
    { id: "java", detect: (st, f) => /Java version|Maven project|Gradle build/.test(st) || f.some((x) => x.endsWith(".java")) },
    { id: "maven", detect: has(/Maven project/) },
    { id: "gradle", detect: has(/Gradle build/) },
    { id: "spring-boot", detect: has(/spring-boot|SpringBootApplication|@RestController/) },
    { id: "python", detect: (st, f) => /Python project/.test(st) || f.some((x) => x.endsWith(".py")) },
    { id: "fastapi", detect: has(/\bfastapi\b/i) },
    { id: "llm-sdk", detect: has(/\b(anthropic|openai|langchain|llama[-_]?index|litellm|spring-ai)\b/i) },
    { id: "pytest", detect: has(/\bpytest\b/i) },
  ],
  verificationAdapters: ["java-junit"],
};

/** Technologies of a task, from the facts discovered at its baseline (never from model text). */
export function taskTechnologies(p: ProfessionalProfile, f: { facts: Pick<Fact, "statement">[]; files: string[] }): string[] {
  const st = f.facts.map((x) => x.statement).join("\n");
  return p.technologies.filter((t) => t.detect(st, f.files)).map((t) => t.id);
}
