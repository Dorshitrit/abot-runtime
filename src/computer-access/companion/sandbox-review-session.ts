import { createHash, randomUUID } from "node:crypto";
import { failureResult, successResult, type ToolImplementation } from "../../plugin-sdk/index.js";
import type { Proposal } from "../../runtime/command-sandbox/review/contracts.js";
import type { SessionSnapshot } from "../../runtime/command-sandbox/review/persistence.js";
import { renderSandboxPatch } from "../../runtime/command-sandbox/review/patch.js";
import { lockReviews, readProposal, readSummary, removeProposal, reviewRoot, storedIds } from "../../runtime/command-sandbox/review/persistence.js";
import { pairedSandboxDirectories } from "./command-sandbox.js";
import { isHostIdentifier } from "./protocol.js";
import { maxReviewPatchBytes, readReviewRequest, readReviewSummaries, reviewChunkBytes, unavailable, type ReviewRequest } from "./sandbox-review-protocol.js";

type Transfer = {hostId: string; id: string; transferId: string; bytes: Buffer; timer: NodeJS.Timeout};

/** One bounded transfer per authenticated connection. Historical proposals stay in the paired store. */
export class CompanionSandboxReviewSession {
  private transfer?: Transfer;
  private opening = false;
  private closed = false;

  constructor(private readonly directory: string, private readonly getHostId: () => string | undefined) {}

  hasTransfer() { return this.opening || this.transfer !== undefined; }

  private release() {
    if (this.transfer) clearTimeout(this.transfer.timer);
    this.transfer = undefined;
  }

  close() { this.closed = true; this.release(); }

  private check(hostId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed || this.getHostId() !== hostId) throw unavailable();
  }

  readonly handle: ToolImplementation = async (params, context) => {
    try {
      const request = readReviewRequest(params);
      const hostId = this.getHostId();
      if (!isHostIdentifier(hostId)) throw unavailable();
      this.check(hostId, context?.abortSignal);
      const data = await this.execute(request, hostId, context?.abortSignal);
      this.check(hostId, context?.abortSignal);
      return successResult({content: "Companion sandbox review.", data});
    } catch (error) {
      const busy = error instanceof Error && error.message === "companion_review_busy";
      return failureResult({message: busy ? "A Companion patch download is in progress." : "The Companion proposal is unavailable.",
        errorCode: busy ? "companion_review_busy" : "companion_review_unavailable"});
    }
  };

  private async execute(request: ReviewRequest, hostId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (request.action === "chunk" || request.action === "close") {
      const transfer = this.transfer;
      if (!transfer || transfer.hostId !== hostId || transfer.transferId !== request.transferId) throw unavailable();
      if (request.action === "close") { this.release(); return {closed: request.transferId}; }
      if (request.offset >= transfer.bytes.length) throw unavailable();
      const bytes = transfer.bytes.subarray(request.offset, request.offset + reviewChunkBytes);
      return {transferId: transfer.transferId, offset: request.offset, bytes: bytes.toString("base64")};
    }
    const open = request.action === "open";
    if (open) {
      if (this.hasTransfer()) throw new Error("companion_review_busy");
      this.opening = true;
    }
    try {
      let workspace: string, root: string;
      try {
        const directories = await pairedSandboxDirectories(this.directory, hostId);
        workspace = directories.workspace;
        root = await reviewRoot(directories.stateDir);
      } catch (error) {
        if (request.action === "list" && (error as NodeJS.ErrnoException)?.code === "ENOENT") return {reviews: []};
        throw error;
      }
      const authorize = (proposal: Proposal | SessionSnapshot) => {
        this.check(hostId, signal);
        if (proposal.sourceRoot !== workspace || "sessionKey" in proposal || proposal.automatic) throw unavailable();
      };
      return await lockReviews(root, async () => {
        this.check(hostId, signal);
        if (request.action === "list") {
          const reviews = [];
          for (const id of await storedIds(root)) {
            const summary = await readSummary(root, id);
            if (summary.sourceRoot === workspace && !summary.sessionKey)
              reviews.push({id, createdAt: summary.createdAt, fileCount: summary.count});
          }
          return {reviews: readReviewSummaries(reviews).sort((a, b) => b.createdAt.localeCompare(a.createdAt))};
        }
        if (request.action === "discard") {
          await removeProposal(root, request.id, authorize);
          if (this.transfer?.id === request.id) this.release();
          return {discarded: request.id};
        }
        const proposal = await readProposal(root, request.id);
        authorize(proposal);
        const patch = renderSandboxPatch(proposal.files);
        const size = Buffer.byteLength(patch);
        if (!size || size > maxReviewPatchBytes) throw unavailable();
        const bytes = Buffer.from(patch), transferId = randomUUID();
        const timer = setTimeout(() => this.release(), 10 * 60_000);
        timer.unref();
        this.transfer = {transferId, bytes, id: request.id, hostId, timer};
        return {id: request.id, transferId, size, sha256: createHash("sha256").update(bytes).digest("hex")};
      });
    } finally {
      if (open) this.opening = false;
    }
  }
}
