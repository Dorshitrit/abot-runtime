import { join } from "node:path";
import { checkProjectSourceRoot } from "../workspace/policy.js";
import { downloadOnlyReason, reviewDirectoryAnchor, verifyDirectory, type Proposal, type ReviewedFile } from "./contracts.js";
import { createReviewDirectory } from "./create-parent.js";
import { recordDirectory, recordedDirectory } from "./persistence.js";

/** Called under the proposal store lock. Missing names must be created exclusively;
 * an existing directory can be reused only by checking its previously recorded identity. */
export async function resolveProjectParent(store: string, id: string, proposal: Proposal, file: ReviewedFile,
  allowed: (path: string) => Promise<boolean>, signal?: AbortSignal): Promise<ReviewedFile> {
  if (file.parent) return file;
  const anchor = reviewDirectoryAnchor(file, proposal);
  if (!anchor || downloadOnlyReason(file, proposal)) throw new Error("sandbox_review_download_only");
  checkProjectSourceRoot(proposal.sourceRoot, proposal);
  await verifyDirectory(proposal.sourceRoot, proposal.rootIdentity);
  let relative = anchor.relative, identity = anchor.identity;
  await verifyDirectory(join(proposal.sourceRoot, relative), identity);
  const parts = file.path.slice(relative ? relative.length + 1 : 0).split("/").slice(0, -1);
  for (const part of parts) {
    signal?.throwIfAborted();
    const parent = join(proposal.sourceRoot, relative);
    relative = relative ? relative + "/" + part : part;
    if (!await allowed(relative + "/")) throw new Error("sandbox_review_ignored");
    const saved = await recordedDirectory(store, id, relative);
    if (saved) {
      await verifyDirectory(join(parent, part), saved);
      identity = saved;
    } else {
      identity = await createReviewDirectory(proposal.sourceRoot, proposal.rootIdentity, parent, identity, part, signal);
      await recordDirectory(store, id, relative, identity);
    }
  }
  if (!await allowed(file.path)) throw new Error("sandbox_review_ignored");
  return {...file, parent: identity};
}
