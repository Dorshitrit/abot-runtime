import type { RoleOperationSupervisionSettlement } from "./operation-supervision.js";
import { SUPERVISION_LIMITS } from "./supervision-thresholds.js";

const MAX_OPERATION_PERIOD = 3;

type Action = Readonly<{ capabilityId: string; actionFingerprint?: string }>;
type SettledDecision = readonly RoleOperationSupervisionSettlement[];

// Invocation order matters between decisions, never between parallel members.
// Admission and candidate validation reject duplicate action identities.
export function matchesOperationDecision(
  expected: readonly Action[],
  attempts: readonly Action[],
): boolean {
  return (
    expected.length > 0 &&
    expected.length === attempts.length &&
    expected.every(
      (entry) =>
        !!entry.actionFingerprint &&
        attempts.some(
          (attempt) =>
            entry.capabilityId === attempt.capabilityId &&
            entry.actionFingerprint === attempt.actionFingerprint,
        ),
    )
  );
}

function sameOutcomes(left: SettledDecision, right: SettledDecision): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry) =>
        !!entry.actionFingerprint &&
        !!entry.outcomeFingerprint &&
        right.some(
          (other) =>
            entry.capabilityId === other.capabilityId &&
            entry.actionFingerprint === other.actionFingerprint &&
            entry.outcomeFingerprint === other.outcomeFingerprint,
        ),
    )
  );
}

// After AB AB AB, A is the next decision to guard. Its own last receipt
// remains the evidence, even though B finished the cycle.
function nextRepetition(
  window: readonly SettledDecision[],
): SettledDecision | undefined {
  const { warningAt } = SUPERVISION_LIMITS.repeat;
  for (let period = 1; period <= MAX_OPERATION_PERIOD; period++) {
    const start = window.length - period * warningAt;
    if (start < 0) break;
    let index = start + period;
    while (
      index < window.length &&
      sameOutcomes(window[index]!, window[index - period]!)
    ) {
      index++;
    }
    if (index === window.length) return window.at(-period);
  }
  return undefined;
}

export function replayOperationDecisions(
  settlements: readonly RoleOperationSupervisionSettlement[],
) {
  const { repeat } = SUPERVISION_LIMITS;
  const window: SettledDecision[] = [];
  let expected: SettledDecision | undefined;
  for (let start = 0; start < settlements.length; ) {
    const first = settlements[start]!;
    let end = start + 1;
    while (
      end < settlements.length &&
      settlements[end]!.callId === first.callId &&
      settlements[end]!.invocationAttempt === first.invocationAttempt
    )
      end++;
    const decision = settlements.slice(start, end);
    // No execution can follow a warning for this entire decision.
    if (expected && matchesOperationDecision(expected, decision))
      return undefined;
    window.push(decision);
    if (window.length > MAX_OPERATION_PERIOD * repeat.warningAt) window.shift();
    expected = nextRepetition(window);
    start = end;
  }
  if (expected) return { decision: expected, count: repeat.warningAt };
  const decision = window.at(-1) ?? [];
  let count = 1;
  while (
    count < window.length &&
    sameOutcomes(decision, window.at(-1 - count)!)
  )
    count++;
  return { decision, count };
}
