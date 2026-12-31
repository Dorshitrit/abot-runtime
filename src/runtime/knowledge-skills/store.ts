import { snapshotSkillDiscoveryRequirements } from "./discovery-availability.js";

export type KnowledgeSkillMetadata = Readonly<{
  skillId: string;
  name: string;
  description: string;
  source?: "system" | "personal";
}>;

export type KnowledgeSkillDocument = KnowledgeSkillMetadata &
  Readonly<{ content: string; revision?: number }>;

export type KnowledgeSkillOperationReference = Readonly<{ toolName: string; operationId: string }>;

/** Runtime-owned definition policy is separate from model-visible documents and metadata. */
export type KnowledgeSkillDefinition = KnowledgeSkillDocument & Readonly<{
  discoveryName?: string;
  requestRootContracts?: readonly string[];
  discovery?: Readonly<{ requiredOperations: readonly KnowledgeSkillOperationReference[] }>;
}>;

export interface KnowledgeSkillStore {
  list(): readonly KnowledgeSkillMetadata[];
  read(skillId: string): KnowledgeSkillDocument | undefined;
  /** Return the original candidate objects that still match, without issuing tool reads. */
  matchingDocuments?(candidates: readonly KnowledgeSkillDocument[]): readonly KnowledgeSkillDocument[];
  getRequestExcludedSkillIds?(rootContractId: string): readonly string[];
  getDiscoveryName?(skillId: string): string | undefined;
  getDiscoveryRequirements?(skillId: string): readonly KnowledgeSkillOperationReference[] | undefined;
}

export function matchesSkillDocument(candidate: KnowledgeSkillDocument, current?: KnowledgeSkillDocument): boolean {
  return current !== undefined && current.skillId === candidate.skillId && current.name === candidate.name &&
    current.content === candidate.content && current.source === candidate.source && current.revision === candidate.revision &&
    (!current.source || current.description === candidate.description);
}

export const KNOWLEDGE_SKILL_ID_MAX_LENGTH = 128;
export const KNOWLEDGE_SKILL_READ_MAX_ITEMS = 8;

export function isKnowledgeSkillId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > KNOWLEDGE_SKILL_ID_MAX_LENGTH)
    return false;
  return value.trim() === value;
}

function hasKnowledgeSkillDocumentText(document: KnowledgeSkillDocument): boolean {
  if (typeof document.name !== "string" || !document.name.trim()) return false;
  if (typeof document.description !== "string" || !document.description.trim())
    return false;
  return typeof document.content === "string" && document.content.trim().length > 0;
}

/** An immutable document catalog. It has no role, plugin or context lifecycle. */
export function createKnowledgeSkillStore(
  definitions: readonly KnowledgeSkillDefinition[],
): KnowledgeSkillStore {
  const documents = new Map<string, KnowledgeSkillDocument>();
  const metadata: KnowledgeSkillMetadata[] = [];
  const rootContracts = new Map<string, readonly string[] | undefined>();
  const discoveryNames = new Map<string, string>();
  const discovery = new Map<string, readonly KnowledgeSkillOperationReference[] | undefined>();
  for (const definition of definitions) {
    if (!isKnowledgeSkillId(definition.skillId))
      throw new Error("knowledge_skill_id_invalid");
    if (!hasKnowledgeSkillDocumentText(definition))
      throw new Error("knowledge_skill_document_invalid");
    if (documents.has(definition.skillId))
      throw new Error("knowledge_skill_id_duplicate");
    const entry = Object.freeze({
      skillId: definition.skillId,
      name: definition.name,
      description: definition.description,
    });
    metadata.push(entry);
    rootContracts.set(entry.skillId, definition.requestRootContracts
      ? Object.freeze([...definition.requestRootContracts]) : undefined);
    if (definition.discoveryName) discoveryNames.set(entry.skillId, definition.discoveryName);
    discovery.set(entry.skillId, snapshotSkillDiscoveryRequirements(definition.discovery?.requiredOperations));
    documents.set(
      entry.skillId,
      Object.freeze({ ...entry, content: definition.content }),
    );
  }
  const catalog = Object.freeze(metadata);
  return Object.freeze({
    list: () => catalog,
    read: (skillId: string) => documents.get(skillId),
    matchingDocuments: (candidates: readonly KnowledgeSkillDocument[]) =>
      candidates.filter(candidate => matchesSkillDocument(candidate, documents.get(candidate.skillId))),
    getRequestExcludedSkillIds: (rootContractId: string) => [...rootContracts]
      .filter(([, contracts]) => contracts !== undefined && !contracts.includes(rootContractId))
      .map(([skillId]) => skillId),
    getDiscoveryName: (skillId: string) => discoveryNames.get(skillId),
    getDiscoveryRequirements: (skillId: string) => discovery.get(skillId),
  });
}
