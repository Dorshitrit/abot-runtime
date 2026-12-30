import {
  normalizeRoleCallResultReceipt,
  ROLE_CALL_REVIEWER_VERDICT_RECEIPT_KIND,
  type RoleCallReviewerVerdictReceipt,
} from "../../orchestration/role-calls/index.js";

/** Build historical fixtures through the same reader used by approval restore. */
export function createRoleCallReviewerVerdictReceipt(
  input: Omit<RoleCallReviewerVerdictReceipt, "kind">,
): RoleCallReviewerVerdictReceipt {
  const receipt = normalizeRoleCallResultReceipt({
    kind: ROLE_CALL_REVIEWER_VERDICT_RECEIPT_KIND,
    ...input,
  });
  if (receipt?.kind !== ROLE_CALL_REVIEWER_VERDICT_RECEIPT_KIND) throw new Error("reviewer_verdict_receipt_invalid");
  return receipt;
}
