import type {
  RegisteredToolNormalInvocation,
  ToolAvailabilityEntry,
  ToolDefinition,
  ToolNormalInvocationOperation,
} from "../../capabilities/tool-types.js";
import { coreToolDelegationDescription, coreToolRelatedRead, coreToolSearchTerms } from "./core-tool-contracts.js";
import { indexAvailableReferenceSources } from "./reference-source-operations.js";

export type CodeModeOperationSpec = Pick<ToolNormalInvocationOperation, "operationId" | "input" | "resultDataSchema">;

/** A native request extension may bind one bounded text edit to its own operation.
 * Only the field value comes from the model. The binding never comes from stored data. */
export type ReferenceTextAction = Readonly<{
  name: string;
  toolName: string;
  operationId: string;
  field: string;
  maxCharacters: number;
  description: string;
  guidance: string;
  controls(text: string): Readonly<Record<string, unknown>>;
}>;

/** Only the reference owner can attest that a delivered field represents a particular write. */
export type RepresentedWrite = Readonly<{
  operationId: string;
  toolName: string;
  field: string;
  control: string;
  matches(controls: Readonly<Record<string, unknown>>, output: string): boolean;
}>;

/** Discovery can preselect a target for the next decision without executing the tool. */
export type ToolSearchReference = Readonly<{
  operationId: string;
  relatedRead: string;
  targetDescription?: string;
  selectTarget(name: string): void;
}>;

/** Request-local and native companions share one discovery and retention rule. */
export function relatedToolReads(
  entries: readonly ToolAvailabilityEntry[] = [],
  search?: ToolSearchReference,
): ReadonlyMap<string, string> {
  const reads = new Map<string, string>();
  if (search) reads.set(search.operationId, search.relatedRead);
  const byId = new Map(entries.map(entry => [entry.operationId, entry]));
  for (const entry of entries) {
    if (entry.pluginName) continue;
    const id = coreToolRelatedRead(entry.toolName, entry.operationId);
    if (!id) continue;
    const read = byId.get(id);
    if (read?.effect !== "read_only" || read.pluginName || read.toolName !== entry.toolName) continue;
    reads.set(entry.operationId, id);
  }
  return reads;
}

/** A provider may offer passive context separately from tool discovery. */
export type ToolContextReference = Readonly<{
  catalog?: Record<string, unknown>;
  search?: ToolSearchReference;
  unavailableOperationIds?: readonly string[];
  optional?: Readonly<{
    data: Record<string, unknown>;
    action?: ReferenceTextAction;
    representedWrite?: RepresentedWrite;
    onDelivery?(included: boolean): void;
    onCatalogDelivery?(included: boolean): void;
    /** Only full results in the input of an accepted decision qualify. */
    onResultsDelivered?(includesResult: (executionId: string) => boolean): void;
  }>;
}>;

/** Native tools can describe their purpose once in the delegation brief, independently of operation summaries. */
export type DiscoveryTool = ToolAvailabilityEntry & Readonly<Pick<ToolDefinition, "description">>;
type CatalogPurpose = "delegation" | "search";

/** Passive request-effective tool facts, independent of execution services. */
export interface ToolAvailabilitySource {
  /** Omit selected when the consumer needs context only, without a tool catalog. */
  getDecisionReference?(selected?: readonly string[]): Promise<ToolContextReference | undefined>;
  getAvailableTools(purpose?: CatalogPurpose): readonly DiscoveryTool[] | undefined;
  getCodeModeOperationIds?(): readonly string[];
  getCodeModeOperationSpecs?(operationIds: readonly string[]): readonly CodeModeOperationSpec[];
}

function projectNativeDelegationMetadata(
  { toolName, definition }: RegisteredToolNormalInvocation,
  operationId: string,
  purpose?: CatalogPurpose,
): Pick<DiscoveryTool, "description"> {
  if (purpose !== "delegation") return {};
  if (definition.pluginName) return {};
  const description = coreToolDelegationDescription(toolName, operationId);
  if (description) return { description };
  if (!definition.requiresRequestBinding || !definition.description) return {};
  return { description: definition.description };
}

/** Enrich only the search index. Descriptors, delegation and execution keep the original summary. */
function catalogSummary(
  { toolName, definition }: RegisteredToolNormalInvocation,
  operation: ToolNormalInvocationOperation,
  purpose?: CatalogPurpose,
): string {
  if (purpose !== "search") return operation.summary;
  const action = definition.pluginName ? undefined : coreToolSearchTerms(toolName, operation.operationId);
  return [operation.summary, ...(definition.searchKeywords ?? []), action].filter(Boolean).join(" ");
}

export function projectAvailableTools(
  registrations: readonly RegisteredToolNormalInvocation[] | undefined,
  purpose?: CatalogPurpose,
): readonly DiscoveryTool[] | undefined {
  if (registrations === undefined) return undefined;

  const referenceSources = indexAvailableReferenceSources(registrations);
  const entries = registrations.flatMap((registration) =>
    registration.contract.operations.map((operation) =>
      Object.freeze({
        toolName: registration.toolName,
        ...projectNativeDelegationMetadata(registration, operation.operationId, purpose),
        ...(registration.definition.pluginName !== undefined
          ? { pluginName: registration.definition.pluginName }
          : {}),
        ...(registration.definition.pluginDescription !== undefined
          ? { pluginDescription: registration.definition.pluginDescription }
          : {}),
        operationId: operation.operationId,
        summary: catalogSummary(registration, operation, purpose),
        ...(operation.priority !== undefined ? { priority: operation.priority } : {}),
        catalogGroups: Object.freeze([
          ...(registration.definition.catalogGroups ?? ["other"]),
        ]),
        effect: operation.effect,
        ...(referenceSources.has(operation) ? { referenceSourceOperationIds: referenceSources.get(operation)! } : {}),
      }),
    ),
  );
  entries.sort(compareAvailableTools);
  return Object.freeze(entries);
}

function compareAvailableTools(
  left: ToolAvailabilityEntry,
  right: ToolAvailabilityEntry,
): number {
  const byOperation = compareAscii(left.operationId, right.operationId);
  return byOperation !== 0
    ? byOperation
    : compareAscii(left.toolName, right.toolName);
}

function compareAscii(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
