import type { WorkerCapabilityAdapter } from "../orchestration/worker-capabilities/index.js";
import type { RootNestedOperationAdmission } from "./root-contract.js";

/** Deliver only host-admitted operation IDs and only to their selected consumer. Replays get no stale grant. */
export function bindNestedOperationAdmission<TContext>(
  adapters: readonly WorkerCapabilityAdapter<TContext>[],
  admission: RootNestedOperationAdmission | undefined,
): readonly WorkerCapabilityAdapter<TContext>[] {
  if (!admission) return adapters;
  const admittedOperationIds = Object.freeze([...admission.admittedOperationIds]);
  return Object.freeze(adapters.map(adapter => {
    if (adapter.descriptor.capabilityId !== admission.capabilityId) return adapter;
    const prepare = adapter.prepare?.bind(adapter);
    return Object.freeze<WorkerCapabilityAdapter<TContext>>({
      ...adapter,
      ...(prepare ? { prepare: input => prepare({ ...input, admittedOperationIds }) } : {}),
      execute: input => adapter.execute({ ...input, admittedOperationIds }),
    });
  }));
}
