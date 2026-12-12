import type { RegisteredToolNormalInvocation, ToolNormalInvocationOperation } from "../../capabilities/tool-types.js";

type Operation = ToolNormalInvocationOperation;

/** Resolve references inside the effective plugin, or within one native tool's own registration. */
export function indexAvailableReferenceSources(
  registrations: readonly RegisteredToolNormalInvocation[],
): ReadonlyMap<Operation, readonly string[]> {
  const result = new Map<Operation, readonly string[]>();
  const owners = new Map<string | RegisteredToolNormalInvocation, Operation[]>();
  for (const registration of registrations) {
    const owner = registration.definition.pluginName ?? registration;
    const operations = owners.get(owner);
    if (operations) operations.push(...registration.contract.operations);
    else owners.set(owner, [...registration.contract.operations]);
  }
  for (const operations of owners.values()) indexOwnerSources(operations, result);
  return result;
}

function indexOwnerSources(operations: readonly Operation[], result: Map<Operation, readonly string[]>): void {
  if (!operations.some(operation => operation.resultReferences?.length)) return;
  const byId = new Map(operations.map(operation => [operation.operationId, operation]));
  const needsReference = new Set<Operation>();
  const producers = new Map<Operation, Set<Operation>>();
  for (const producer of operations) {
    for (const { consumerOperationId, inputParam } of producer.resultReferences ?? []) {
      const consumer = byId.get(consumerOperationId);
      if (consumer?.input.properties[inputParam]?.type !== "string") continue;
      if (consumer.input.required.includes(inputParam)) needsReference.add(consumer);
      if (producer.effect !== "read_only" || producer === consumer) continue;
      const sources = producers.get(consumer);
      if (sources) sources.add(producer);
      else producers.set(consumer, new Set([producer]));
    }
  }
  // A read that itself needs a reference cannot supply a starting point.
  for (const [consumer, sources] of producers) {
    const ids = [...sources].filter(source => !needsReference.has(source)).map(source => source.operationId).sort();
    if (ids.length) result.set(consumer, Object.freeze(ids));
  }
}
