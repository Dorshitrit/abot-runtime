import { projectDiscoverableSkills } from "../../knowledge-skills/discovery-availability.js";
import type { KnowledgeSkillMetadata } from "../../knowledge-skills/store.js";
import { isKnowledgeSkillStorageFailure } from "../../knowledge-skills/personal-contracts.js";
import type { RoleSkillRead } from "../../orchestration/role-calls/skill-read.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { collectSuccessfulSkillReadIdentities } from "./skill-read-state.js";

/** One selection-call snapshot; only captured successful documents establish prior reads. */
export function snapshotSupervisorSkillCandidates(
  request: RequestExecutionScope,
  reads: readonly RoleSkillRead[],
) {
  const successfulReads = collectSuccessfulSkillReadIdentities(reads);
  const loadedIds = new Set(successfulReads.map(({ skillId }) => skillId));
  const candidates = readCandidateMetadata(request)
    .filter(({ skillId }) => !loadedIds.has(skillId))
    .map(skill => Object.freeze(skill));
  return Object.freeze({
    candidates: Object.freeze(candidates),
    skillIds: Object.freeze(candidates.map(({ skillId }) => skillId)),
    successfulReads: Object.freeze(successfulReads),
  });
}

function readCandidateMetadata(request: RequestExecutionScope): readonly KnowledgeSkillMetadata[] {
  const store = request.knowledgeSkillStore;
  if (!store) return [];
  try {
    // Only declared dependencies need request tools. Supervisor reads use their own core budget.
    const tools = store.getDiscoveryRequirements ? request.capabilities.provider.getAvailableTools?.() : undefined;
    return projectDiscoverableSkills(store, tools);
  } catch (error) {
    if (isKnowledgeSkillStorageFailure(error)) return [];
    throw error;
  }
}
