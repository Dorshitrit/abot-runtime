export function modelStepSteeringDisposition(
  boundSteeringVersion: number | undefined,
  ownsRequestSteering: boolean,
): string {
  if (ownsRequestSteering) return "supervisor_owned";
  if (boundSteeringVersion !== undefined) return "yield_to_caller";
  return "deferred_to_supervisor";
}

/** Legacy unbound roles retain their policy; bound Worker outputs never defer. */
export function isUnboundSteeringDeferred(
  ownsRequestSteering: boolean,
  boundSteeringVersion: number | undefined,
): boolean {
  if (ownsRequestSteering) return false;
  return boundSteeringVersion === undefined;
}
