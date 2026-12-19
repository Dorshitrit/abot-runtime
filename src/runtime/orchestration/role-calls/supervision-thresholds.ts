// Matching operations (EA and SUPER) and repeated selections (EA).
const REPEAT_STOP_AT = 5;
// All EA selection reconsiderations since the last progress.
const SELECTION_TOTAL_STOP_AT = 9;

// A warning precedes one intervention. The following attempt stops the loop.
function thresholds(terminalAt: number) {
  return Object.freeze({
    warningAt: terminalAt - 2,
    intervenedAt: terminalAt - 1,
    terminalAt,
  });
}

export const SUPERVISION_LIMITS = Object.freeze({
  repeat: thresholds(REPEAT_STOP_AT),
  total: thresholds(SELECTION_TOTAL_STOP_AT),
});

export const ROLE_OPERATION_INTERVENTION_LIMIT = 1 as const;

// Only for reading evidence saved before the extra attempt was allowed.
export const PREVIOUS_OPERATION_WARNING_COUNT = 2;

export function isRecordedOperationWarningCount(
  count: unknown,
): count is number {
  return (
    count === SUPERVISION_LIMITS.repeat.warningAt ||
    count === PREVIOUS_OPERATION_WARNING_COUNT
  );
}
