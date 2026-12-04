/**
 * Capabilities whose full decision detail (schema variant, catalog entry and
 * guidance) the Execution Agent receives. The canonical catalog-group scope
 * stays the execution authority; this set limits detail only. It lives with
 * the request object and follows the committed scope: groups not yet
 * evaluated, including every group of a resumed request, are admitted before
 * the next decision.
 */
export type CapabilityWorkingSet = Readonly<{
  callId: string;
  /** Scope groups already admitted whole or deferred to loading. */
  evaluatedCatalogGroupIds: readonly string[];
  /** Loaded capability IDs, least recently used first. */
  loadedCapabilityIds: readonly string[];
  /** Capabilities whose full detail exceeds the scope budget even when loaded alone. */
  unfitCapabilityIds: readonly string[];
  /** The previous decision loaded capabilities, so the next decision cannot load again. */
  loadedByPreviousDecision: boolean;
}>;

const workingSetsByRequest = new WeakMap<object, CapabilityWorkingSet>();

export function readCapabilityWorkingSet(
  request: object,
  callId: string,
): CapabilityWorkingSet | undefined {
  const workingSet = workingSetsByRequest.get(request);
  return workingSet?.callId === callId ? workingSet : undefined;
}

export function recordCapabilityWorkingSet(request: object, workingSet: CapabilityWorkingSet): void {
  workingSetsByRequest.set(request, freezeCapabilityWorkingSet(workingSet));
}

export function freezeCapabilityWorkingSet(workingSet: CapabilityWorkingSet): CapabilityWorkingSet {
  return Object.freeze({
    callId: workingSet.callId,
    evaluatedCatalogGroupIds: Object.freeze([...new Set(workingSet.evaluatedCatalogGroupIds)]),
    loadedCapabilityIds: Object.freeze([...new Set(workingSet.loadedCapabilityIds)]),
    unfitCapabilityIds: Object.freeze([...new Set(workingSet.unfitCapabilityIds)]),
    loadedByPreviousDecision: workingSet.loadedByPreviousDecision,
  });
}

/**
 * Records an accepted decision other than a load: invoked capabilities become
 * the most recently used, and the next decision may load again.
 */
export function recordCapabilityWorkingSetDecision(
  request: object,
  callId: string,
  invokedCapabilityIds: readonly string[],
): void {
  const workingSet = readCapabilityWorkingSet(request, callId);
  if (!workingSet) return;
  const invoked = new Set(invokedCapabilityIds);
  recordCapabilityWorkingSet(request, {
    ...workingSet,
    loadedCapabilityIds: [
      ...workingSet.loadedCapabilityIds.filter((capabilityId) => !invoked.has(capabilityId)),
      ...workingSet.loadedCapabilityIds.filter((capabilityId) => invoked.has(capabilityId)),
    ],
    loadedByPreviousDecision: false,
  });
}

export type CapabilityDetailPartition<T> = Readonly<{
  /** Capabilities offered with full detail. */
  loaded: readonly T[];
  /** Authorized capabilities offered by ID and summary for loading. */
  loadable: readonly T[];
  /** Authorized capabilities that cannot be loaded in this request. */
  unfitCapabilityIds: readonly string[];
}>;

/**
 * A capability that no evaluated group contains carries full detail, as
 * before any budgeting; the decision step evaluates every scope group first.
 * Loading is offered only while a deferred capability exists and the previous
 * decision was not a load.
 */
export function partitionCapabilityDetail<
  T extends Readonly<{ capabilityId: string; catalogGroups?: readonly string[] }>,
>(
  authorized: readonly T[],
  workingSet: CapabilityWorkingSet | undefined,
): CapabilityDetailPartition<T> {
  if (!workingSet) {
    return Object.freeze({ loaded: authorized, loadable: Object.freeze([]), unfitCapabilityIds: Object.freeze([]) });
  }
  const evaluatedGroupIds = new Set(workingSet.evaluatedCatalogGroupIds);
  const loadedIds = new Set(workingSet.loadedCapabilityIds);
  const unfitIds = new Set(workingSet.unfitCapabilityIds);
  const carriesFullDetail = (capability: T) =>
    loadedIds.has(capability.capabilityId) || !isInEvaluatedGroup(capability, evaluatedGroupIds);
  const deferred = authorized.filter((capability) => !carriesFullDetail(capability));
  return Object.freeze({
    loaded: Object.freeze(authorized.filter(carriesFullDetail)),
    loadable: canOfferCapabilityLoad(workingSet)
      ? Object.freeze(deferred.filter(({ capabilityId }) => !unfitIds.has(capabilityId)))
      : Object.freeze([]),
    unfitCapabilityIds: Object.freeze(
      deferred.filter(({ capabilityId }) => unfitIds.has(capabilityId)).map(({ capabilityId }) => capabilityId),
    ),
  });
}

function isInEvaluatedGroup(
  capability: Readonly<{ catalogGroups?: readonly string[] }>,
  evaluatedGroupIds: ReadonlySet<string>,
): boolean {
  return (capability.catalogGroups ?? ["other"]).some((groupId) => evaluatedGroupIds.has(groupId));
}

function canOfferCapabilityLoad(workingSet: CapabilityWorkingSet): boolean {
  return !workingSet.loadedByPreviousDecision;
}
