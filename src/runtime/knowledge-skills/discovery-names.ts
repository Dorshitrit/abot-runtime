import type { KnowledgeSkillMetadata, KnowledgeSkillStore } from "./store.js";

/** A discovery label must never shadow an existing ID or canonical name in this request. */
export function skillDiscoveryNames(
  store: KnowledgeSkillStore,
  catalog: readonly KnowledgeSkillMetadata[],
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  if (!store.getDiscoveryName) return names;
  const reserved = new Set(catalog.flatMap(skill => [skill.skillId, skill.name]));
  for (const { skillId } of catalog) {
    const label = store.getDiscoveryName(skillId);
    if (!label || reserved.has(label)) continue;
    names.set(skillId, label);
    reserved.add(label);
  }
  return names;
}
