import type {
  RegisteredToolNormalInvocation,
  ToolAvailabilityEntry,
  ToolNormalInvocationOperation,
} from "../../capabilities/tool-types.js";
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

/** A provider may offer passive context separately from tool discovery. */
export type ToolContextReference = Readonly<{
  catalog?: Record<string, unknown>;
  unavailableOperationIds?: readonly string[];
  optional?: Readonly<{
    data: Record<string, unknown>;
    action?: ReferenceTextAction;
    representedWrite?: RepresentedWrite;
    onDelivery?(included: boolean): void;
    /** Only full results in the input of an accepted decision qualify. */
    onResultsDelivered?(includesResult: (executionId: string) => boolean): void;
  }>;
}>;

/** Passive request-effective tool facts, independent of execution services. */
export interface ToolAvailabilitySource {
  /** Omit selected when the consumer needs context only, without a tool catalog. */
  getDecisionReference?(selected?: readonly string[]): Promise<ToolContextReference | undefined>;
  getAvailableTools(): readonly ToolAvailabilityEntry[] | undefined;
  getCodeModeOperationIds?(): readonly string[];
  getCodeModeOperationSpecs?(operationIds: readonly string[]): readonly CodeModeOperationSpec[];
}

export function projectAvailableTools(
  registrations: readonly RegisteredToolNormalInvocation[] | undefined,
): readonly ToolAvailabilityEntry[] | undefined {
  if (registrations === undefined) return undefined;

  const referenceSources = indexAvailableReferenceSources(registrations);
  const entries = registrations.flatMap((registration) =>
    registration.contract.operations.map((operation) =>
      Object.freeze({
        toolName: registration.toolName,
        ...(registration.definition.pluginName !== undefined
          ? { pluginName: registration.definition.pluginName }
          : {}),
        ...(registration.definition.pluginDescription !== undefined
          ? { pluginDescription: registration.definition.pluginDescription }
          : {}),
        operationId: operation.operationId,
        summary: operation.summary,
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
