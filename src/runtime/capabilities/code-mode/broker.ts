import { randomUUID } from "node:crypto";
import type {
  RegisteredToolNormalInvocation, ToolExecutionSharedState, ToolNormalInvocationOperation,
} from "../../../capabilities/tool-types.js";
import { projectRuntimePathBindings } from "../../adapters/registered-tool-normal-invocations/catalog/runtime-path-bindings.js";
import { createRegisteredToolNormalInvocationExecutor } from "../../adapters/registered-tool-normal-invocations/executor.js";
import { requiresRegisteredToolActionApproval } from "../../adapters/registered-tool-normal-invocations/execution/approval.js";
import type { ToolPermissionMode, ToolRegistry } from "../../ports.js";
import type { RequestCapabilityCompositionView } from "../../request/execution-scope.js";

function canInvokeInScript(registration: RegisteredToolNormalInvocation, operation: ToolNormalInvocationOperation,
  mode: ToolPermissionMode): boolean {
  if (operation.directInvocationOnly) return false;
  if (operation.effect !== "read_only") return false;
  if (operation.payload || operation.attachmentInput) return false;
  // Relative targets need the ordinary adapter's canonical working-directory binding.
  if (projectRuntimePathBindings(registration.definition, operation).length) return false;
  const bound = { registration, operation };
  return !requiresRegisteredToolActionApproval(mode, bound, bound);
}

function selectScriptCallableOperations(registration: RegisteredToolNormalInvocation, mode: ToolPermissionMode) {
  if (!registration.definition.pluginName || registration.toolName !== registration.definition.name) return [];
  return registration.contract.operations.filter(operation => canInvokeInScript(registration, operation, mode));
}

/** The request registry owns IDs, schemas and implementations. Approval-requiring actions retain their direct path. */
export function selectCodeModeRegistrations(registry: ToolRegistry, mode: ToolPermissionMode): readonly RegisteredToolNormalInvocation[] {
  const effective = registry.listNormalInvocations?.() ?? [];
  return effective.flatMap(registration => {
    const operations = selectScriptCallableOperations(registration, mode);
    return operations.length ? [{ ...registration, contract: { ...registration.contract, operations } }] : [];
  });
}

type BrokerRequest = Pick<RequestCapabilityCompositionView,
  "requestId" | "abortSignal" | "toolPermissionMode" | "effectPersistence" | "toolResources" | "onEvent">;

export class CodeModeApprovalRequired extends Error {
  constructor(readonly operationId: string) { super("code_mode_approval_required"); }
}

/** The guest receives the read's text and data. Execution authority and receipts stay on the host. */
export function createCodeModeBroker(input: {
  registrations: readonly RegisteredToolNormalInvocation[];
  admittedOperationIds: readonly string[];
  registry: ToolRegistry;
  request: BrokerRequest;
  signal: AbortSignal;
  sharedState: ToolExecutionSharedState;
}) {
  // Intersect the advertised operations with the effective registry; execute its authoritative contracts.
  const advertised = new Map(input.registrations.map(registration => [
    registration.toolName, new Set(registration.contract.operations.map(operation => operation.operationId)),
  ]));
  const admitted = new Set(input.admittedOperationIds);
  const bindings = new Map<string, RegisteredToolNormalInvocation>();
  for (const registration of input.registry.listNormalInvocations?.() ?? []) {
    const offered = advertised.get(registration.toolName);
    if (!offered) continue;
    for (const operation of selectScriptCallableOperations(registration, input.request.toolPermissionMode)) {
      if (!offered.has(operation.operationId) || !admitted.has(operation.operationId)) continue;
      // Exact target resolution and path-binding validation need the tool's complete contract.
      bindings.set(operation.operationId, registration);
    }
  }

  return async (operationId: string, controls: Readonly<Record<string, unknown>>, callSignal?: AbortSignal) => {
    const signals = [input.request.abortSignal, input.signal];
    if (callSignal) signals.push(callSignal);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const registration = bindings.get(operationId);
    if (!registration) throw new Error("code_mode_operation_unavailable");

    const resources = input.request.toolResources;
    const executor = createRegisteredToolNormalInvocationExecutor({
      registrations: [registration],
      toolRegistry: {
        execute: (call, options) => input.registry.execute(call, {
          ...options,
          ...(resources ? { onUnderlyingSettlement(settled) {
            resources.work.trackUntil(settled.then(() => undefined));
          } } : {}),
        }),
      },
      requestId: input.request.requestId,
      toolPermissionMode: input.request.toolPermissionMode,
      abortSignal: signal,
      sharedState: input.sharedState,
      toolResources: resources,
      effectPersistence: input.request.effectPersistence,
      onEvent: input.request.onEvent,
      nextApprovalId: randomUUID,
    });
    const selected = executor.operations.find(entry => entry.operation.operationId === operationId);
    if (!selected) throw new Error("code_mode_operation_unavailable");
    const prepared = await executor.prepare({ handle: selected.handle, controls, requireSelectedOperation: true });
    if (prepared.status === "rejected") throw new Error(prepared.code);
    // Approval waits belong to the ordinary capability path where the kernel can persist and resume them.
    if (prepared.approvalRequest) throw new CodeModeApprovalRequired(operationId);
    signal.throwIfAborted();
    const settled = await prepared.execute(randomUUID());
    signal.throwIfAborted();
    if (settled.status === "rejected") throw new Error(settled.code);
    if (!settled.result.ok) throw new Error(settled.result.errorCode ?? "code_mode_operation_failed");
    const { content, summary, data } = settled.result;
    return { content, ...(summary && summary !== content ? { summary } : {}), data: data ?? null };
  };
}
