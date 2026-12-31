import { join } from "node:path";
import { builtinKnowledgeSkillStore } from "./catalog.js";
import { matchesSkillDocument, type KnowledgeSkillStore } from "./store.js";
import { createBuiltinSkillManagement, type BuiltinSkillManagementService } from "./builtin-management.js";
import { createSkillRepository } from "./skill-repository.js";
import { parsePersonalSkillSnapshot, projectPersonalSkillDocument } from "./personal-documents.js";
import { createPersonalSkillManagement } from "./personal-management.js";
import type { ManagedKnowledgeSkillStore } from "./personal-contracts.js";

/** One Store binds discovery, reads and personal authoring within one Runtime environment. */
export function createRuntimeKnowledgeSkillStore(
  runtimeDirectory: string,
  system: KnowledgeSkillStore = builtinKnowledgeSkillStore,
): ManagedKnowledgeSkillStore & { readonly builtinSkills: BuiltinSkillManagementService } {
  const directory = join(runtimeDirectory, "skills");
  const repository = createSkillRepository(directory, "personal", 2, parsePersonalSkillSnapshot);
  const builtin = createBuiltinSkillManagement(directory, system);
  const personal = createPersonalSkillManagement(repository, system);
  return Object.freeze({
    personalSkills: personal.service,
    builtinSkills: builtin.service,
    getRequestExcludedSkillIds: rootContractId => system.getRequestExcludedSkillIds?.(rootContractId) ?? [],
    getDiscoveryName: skillId => system.getDiscoveryName?.(skillId),
    getDiscoveryRequirements: skillId => system.getDiscoveryRequirements?.(skillId),
    list() {
      const disabled = builtin.disabledIds();
      return [
        ...system.list().filter(skill => !disabled.has(skill.skillId))
          .map((skill) => ({ ...skill, source: "system" as const })),
        ...repository.read().filter((skill) => !skill.archived)
          .map(({ skillId, name, description }) => ({ skillId, name, description, source: "personal" as const })),
      ];
    },
    read(skillId) {
      const packaged = system.read(skillId);
      if (packaged) {
        if (builtin.disabledIds().has(skillId)) return undefined;
        return { ...packaged, source: "system" as const };
      }
      const personal = repository.read().find((skill) => skill.skillId === skillId && !skill.archived);
      return personal ? projectPersonalSkillDocument(personal) : undefined;
    },
    matchingDocuments(candidates) {
      const disabled = builtin.disabledIds();
      const personal = candidates.some(skill => skill.source === "personal")
        ? new Map(repository.read().filter(skill => !skill.archived).map(skill => [skill.skillId, skill]))
        : undefined;
      return candidates.filter(candidate => {
        const packaged = system.read(candidate.skillId);
        if (packaged) return !disabled.has(candidate.skillId) && matchesSkillDocument(candidate, { ...packaged, source: "system" });
        return matchesSkillDocument(candidate, personal?.get(candidate.skillId));
      });
    },
    async create(input) {
      return projectPersonalSkillDocument(await personal.create(input));
    },
    async update(skillId, expectedRevision, changes) {
      return projectPersonalSkillDocument(await personal.update(skillId, expectedRevision, changes));
    },
  } satisfies ManagedKnowledgeSkillStore);
}
