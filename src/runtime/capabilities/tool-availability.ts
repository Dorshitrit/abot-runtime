import type {
  RegisteredToolNormalInvocation,
  ToolAvailabilityEntry,
  ToolNormalInvocationOperation,
} from "../../capabilities/tool-types.js";
import { indexAvailableReferenceSources } from "./reference-source-operations.js";

export type CodeModeOperationSpec = Pick<ToolNormalInvocationOperation, "operationId" | "input" | "resultDataSchema">;

/** Passive request-effective tool facts, independent of execution services. */
export interface ToolAvailabilitySource {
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
