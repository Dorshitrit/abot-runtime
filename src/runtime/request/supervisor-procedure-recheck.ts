/** Request-local only. Approval resumes already have a recorded tool attempt. */
export function createSupervisorProcedureRecheck() {
  let requiredAt: number | undefined;
  let spent = false;
  return Object.freeze({
    requireProcedure(steeringVersion: number) {
      requiredAt = steeringVersion;
    },
    take(steeringVersion: number) {
      if (spent || requiredAt !== steeringVersion) return false;
      spent = true;
      return true;
    },
  });
}
