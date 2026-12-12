import { isProjectRelativePath } from "../shared/project-files/relative-path.js";

export const sandboxWriteOutcomes = ["applied", "pending", "patch-only", "unconfirmed"] as const;
export type SandboxWriteOutcome = typeof sandboxWriteOutcomes[number];
export const sandboxPathsPerOutcome = 2;

export type SandboxRemainingChanges = Readonly<{
  patchOnly: number;
  other: number;
  /** Absent on older receipts, where "other" does not distinguish review from an uncertain write. */
  unconfirmed?: number;
  paths?: Readonly<Partial<Record<SandboxWriteOutcome, readonly string[]>>>;
}>;

/** Keep an exact, printable relative name or leave it for the request-bound file panel. */
export function isSandboxReceiptPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && isProjectRelativePath(value) &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value);
}
