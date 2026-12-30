import { isRecord } from "../validation/strict-record.js";
import { KnowledgeSkillError, PERSONAL_SKILL_LIMITS } from "./personal-contracts.js";
import { isPersonalSkillRevision } from "./personal-documents.js";
import { createSkillRepository } from "./skill-repository.js";
import { isKnowledgeSkillId, type KnowledgeSkillMetadata, type KnowledgeSkillStore } from "./store.js";

type Preference = Readonly<{ skillId: string; enabled: boolean; revision: number }>;
type Summary = KnowledgeSkillMetadata & Preference & Readonly<{ source: "system" }>;
type Detail = Summary & Readonly<{ content: string }>;

export interface BuiltinSkillManagementService {
  list(): Promise<readonly Summary[]>;
  get(skillId: string): Promise<Detail | undefined>;
  setEnabled(skillId: string, expectedRevision: number, enabled: boolean): Promise<Detail>;
}

function parsePreferences(snapshot: unknown): readonly Preference[] {
  if (!isRecord(snapshot) || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.skills))
    throw new KnowledgeSkillError("knowledge_skill_storage_invalid");
  const seen = new Set<string>();
  return snapshot.skills.map((entry: unknown) => {
    if (!isRecord(entry) || !isKnowledgeSkillId(entry.skillId) || seen.has(entry.skillId))
      throw new KnowledgeSkillError("knowledge_skill_storage_invalid");
    if (typeof entry.enabled !== "boolean" || !isPersonalSkillRevision(entry.revision))
      throw new KnowledgeSkillError("knowledge_skill_storage_invalid");
    seen.add(entry.skillId);
    return { skillId: entry.skillId, enabled: entry.enabled, revision: entry.revision };
  });
}

function preference(rows: readonly Preference[], skillId: string): Preference {
  return rows.find(row => row.skillId === skillId) ?? { skillId, enabled: true, revision: 1 };
}

/** Only preferences are persisted. Management always reads the original packaged catalog. */
export function createBuiltinSkillManagement(directory: string, system: KnowledgeSkillStore) {
  const repository = createSkillRepository(directory, "builtin", 1, parsePreferences);
  const service: BuiltinSkillManagementService = {
    async list() {
      const rows = repository.read();
      return system.list().map(skill => ({
        ...skill, ...preference(rows, skill.skillId), source: "system" as const,
      }));
    },
    async get(skillId) {
      const skill = system.read(skillId);
      if (!skill) return undefined;
      return { ...skill, ...preference(repository.read(), skillId), source: "system" };
    },
    async setEnabled(skillId, expectedRevision, enabled) {
      if (!isKnowledgeSkillId(skillId) || typeof enabled !== "boolean")
        throw new KnowledgeSkillError("knowledge_skill_input_invalid");
      if (!isPersonalSkillRevision(expectedRevision))
        throw new KnowledgeSkillError("knowledge_skill_revision_invalid");
      const skill = system.read(skillId);
      if (!skill) throw new KnowledgeSkillError("knowledge_skill_not_found");
      const saved = await repository.update(rows => {
        const current = preference(rows, skillId);
        if (current.revision !== expectedRevision) throw new KnowledgeSkillError("knowledge_skill_revision_conflict");
        if (current.enabled === enabled) return rows;
        if (current.revision >= PERSONAL_SKILL_LIMITS.revision) throw new KnowledgeSkillError("knowledge_skill_revision_limit");
        return [...rows.filter(row => row.skillId !== skillId), { skillId, enabled, revision: current.revision + 1 }];
      });
      return { ...skill, ...preference(saved, skillId), source: "system" };
    },
  };
  return {
    service: Object.freeze(service),
    disabledIds: () => new Set(repository.read().filter(row => !row.enabled).map(row => row.skillId)),
  };
}
