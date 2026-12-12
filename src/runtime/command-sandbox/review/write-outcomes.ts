import { isSandboxReceiptPath, sandboxPathsPerOutcome, type SandboxRemainingChanges, type SandboxWriteOutcome } from "../../../plugin-contract/sandbox-writeback.js";
import { protectedWorkspaceText } from "../workspace/policy.js";
import { downloadOnlyReason, type Proposal } from "./contracts.js";

/** Only explicitly reviewed changes enter the pending list. */
export function summarizeReviewedWrites(proposal: Proposal): SandboxRemainingChanges {
  const paths: Partial<Record<SandboxWriteOutcome, string[]>> = {};
  let patchOnly = 0;
  for (const file of proposal.files) {
    const outcome = downloadOnlyReason(file, proposal) ? "patch-only" : "pending";
    if (outcome === "patch-only") patchOnly++;
    if (file.ignored || !isSandboxReceiptPath(file.path) || protectedWorkspaceText(file.path)) continue;
    const names = paths[outcome] ??= [];
    if (names.length < sandboxPathsPerOutcome) names.push(file.path);
  }
  return {patchOnly, other: proposal.files.length - patchOnly, unconfirmed: 0, paths};
}
