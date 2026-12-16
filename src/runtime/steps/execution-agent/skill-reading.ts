import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import { CORE_TOOL_CONTRACTS } from "../../capabilities/core-tool-contracts.js";
import { KNOWLEDGE_SKILL_READ_MAX_ITEMS, type KnowledgeSkillMetadata } from "../../knowledge-skills/store.js";
import { canDisplaySkillIdentity } from "../../knowledge-skills/available-skills-projection.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";

export type SkillReadOffer = Readonly<{
  reader: CapabilityDescriptor;
  choices: readonly Pick<KnowledgeSkillMetadata, "name" | "skillId">[];
}>;

/** Use only the request's visible documents and its registered observation adapter. */
export function offerSkillRead(
  skills: readonly KnowledgeSkillMetadata[],
  authorized: readonly CapabilityDescriptor[],
  tools: readonly ToolAvailabilityEntry[] | undefined,
): SkillReadOffer | undefined {
  const operation = tools?.find(tool => tool.toolName === CORE_TOOL_CONTRACTS.skills.name &&
    tool.operationId === "read_skills" && tool.effect === "read_only");
  if (!operation) return undefined;
  const reader = authorized.find(entry => entry.capabilityId === operation.operationId &&
    entry.effect === "observation" && !entry.requiresPayloadAuthoringObjective);
  if (!reader) return undefined;
  const visible = skills.filter(skill => canDisplaySkillIdentity(skill.skillId));
  const reserved = new Set<string>();
  const nextNumber = new Map<string, number>();
  for (const { name } of visible) {
    if (reserved.has(name)) nextNumber.set(name, 1);
    reserved.add(name);
  }
  // Reserve real names first so even a literal "Guide #1" remains selectable.
  const choices = visible.map(({ name, skillId }) => {
    let number = nextNumber.get(name);
    if (number === undefined) return { name, skillId };
    while (reserved.has(`${name} #${number}`)) number++;
    const label = `${name} #${number}`;
    nextNumber.set(name, number + 1);
    reserved.add(label);
    return { name: label, skillId };
  });
  return choices.length ? { reader, choices } : undefined;
}

export function skillReadProperties(offer: SkillReadOffer) {
  return {
    names: {
      type: "array", minItems: 1, maxItems: Math.min(offer.choices.length, KNOWLEDGE_SKILL_READ_MAX_ITEMS),
      items: { type: "string", enum: offer.choices.map(choice => choice.name) },
    },
  };
}

/** Bind before execution so later additions or a name equal to another ID cannot redirect the read. */
export function bindSkillRead(offer: SkillReadOffer | undefined, names: unknown) {
  if (!offer || !Array.isArray(names) || !names.length || names.length > KNOWLEDGE_SKILL_READ_MAX_ITEMS ||
      new Set(names).size !== names.length) return undefined;
  const skillIds: string[] = [];
  for (const name of names) {
    const choice = offer.choices.find(entry => entry.name === name);
    if (!choice) return undefined;
    skillIds.push(choice.skillId);
  }
  return { capabilityId: offer.reader.capabilityId, selectionControls: { skillIds } };
}
