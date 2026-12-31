import type {
  RegisteredToolNormalInvocation,
  ToolAvailabilityEntry,
  ToolDefinition,
  ToolNormalInvocationOperation,
} from "../../capabilities/tool-types.js";
import { coreToolDelegationDescription, coreToolRelatedRead, coreToolSearchTerms } from "./core-tool-contracts.js";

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
  /** Native, fixed guidance for the initial procedure decision only. Never include stored or user-supplied text. */
  procedureGateText?: string;
  /** Fixed lookup guidance for initial routing, bound to an offered native Worker read. */
  supervisorRouting?: Readonly<{
    toolName: string;
    operationId: string;
    groupId: ToolAvailabilityEntry["catalogGroups"][number];
    text: string;
  }>;
  catalog?: Record<string, unknown>;
  search?: ToolSearchReference;
  unavailableOperationIds?: readonly string[];
  optional?: Readonly<{
    requiredProfileId?: string;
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
export type DiscoveryTool = ToolAvailabilityEntry & Readonly<Pick<ToolDefinition, "description"> & {
  /** Operation-specific aliases, distinct from keywords shared by the entire tool. */
  operationSearchTerms?: string;
}>;
type CatalogPurpose = "delegation" | "search";

/** A native reference is visible only to the controls author for one selected operation. */
export type ToolControlsReference = Readonly<{
  data: Readonly<Record<string, unknown>>;
  onDelivery(included: boolean): void;
}>;

/** Passive request-effective tool facts, independent of execution services. */
export interface ToolAvailabilitySource {
  /** Optional reference for the root answer only, scoped to one model profile. */
  getAnswerReference?(): Promise<{ profileId: string; data: Record<string, unknown> } | undefined>;
  getControlsReference?(
    capabilityId: string, selection: Readonly<Record<string, unknown>>,
  ): Promise<ToolControlsReference | undefined>;
  /** Omit selected when the consumer needs context only, without a tool catalog. */
  getDecisionReference?(selected?: readonly string[]): Promise<ToolContextReference | undefined>;
  getAvailableTools(purpose?: CatalogPurpose): readonly DiscoveryTool[] | undefined;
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
function catalogSearchMetadata(
  { toolName, definition }: RegisteredToolNormalInvocation,
  operation: ToolNormalInvocationOperation,
  purpose?: CatalogPurpose,
): Pick<DiscoveryTool, "summary" | "operationSearchTerms"> {
  if (purpose !== "search") return { summary: operation.summary };
  const operationSearchTerms = definition.pluginName ? undefined : coreToolSearchTerms(toolName, operation.operationId);
  const summary = [operation.summary, ...(definition.searchKeywords ?? [])].join(" ");
  return { summary, ...(operationSearchTerms ? { operationSearchTerms } : {}) };
}

export function projectAvailableTools(
  registrations: readonly RegisteredToolNormalInvocation[] | undefined,
  purpose?: CatalogPurpose,
): readonly DiscoveryTool[] | undefined {
  if (registrations === undefined) return undefined;

  const entries = registrations.flatMap((registration) =>
    registration.contract.operations.filter(operation => !operation.protocol).map((operation) =>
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
        ...catalogSearchMetadata(registration, operation, purpose),
        ...(operation.priority !== undefined ? { priority: operation.priority } : {}),
        catalogGroups: Object.freeze([
          ...(registration.definition.catalogGroups ?? ["other"]),
        ]),
        ...(operation.effect ? { effect: operation.effect } : {}),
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
