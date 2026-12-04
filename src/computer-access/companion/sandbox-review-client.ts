import { createHash } from "node:crypto";
import { executeHostOperation, readHostStatus } from "./broker-client.js";
import { isHostIdentifier } from "./protocol.js";
import { COMPANION_SANDBOX_REVIEW_CAPABILITY, maxReviewPatchBytes, readReviewSummaries,
  reviewChunkBytes, reviewDigest, unavailable, type ReviewRequest } from "./sandbox-review-protocol.js";

type Binding = {hostId: string; connectionId: string};

/** User-facing operations stay bound to the connection observed by the local Runtime. */
export async function connectCompanionSandboxReviews(rootDir: string, expected?: Binding) {
  const status = await readHostStatus(rootDir);
  if (!status.paired || !status.connected || !isHostIdentifier(status.hostId) || !status.identity)
    throw new Error("companion_review_disconnected");
  const {hostId, connectionId, identity} = status;
  if (expected && (hostId !== expected.hostId || connectionId !== expected.connectionId))
    throw new Error("companion_review_connection_changed");
  if (!Array.isArray(status.capabilities) || !status.capabilities.includes(COMPANION_SANDBOX_REVIEW_CAPABILITY))
    throw new Error("companion_review_update_required");

  const send = async (request: ReviewRequest, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const result = await executeHostOperation(rootDir, {hostId, connectionId, operation: "sandbox_review",
      params: {target: identity.os, ...request}, abortSignal: signal});
    if (!result.ok || !result.data) {
      if (result.errorCode === "companion_review_busy") throw new Error("companion_review_busy");
      throw unavailable();
    }
    return result.data;
  };
  return {
    hostId, connectionId,
    async list(signal?: AbortSignal) {
      const data = await send({action: "list"}, signal);
      return readReviewSummaries(data.reviews);
    },
    async discard(id: string, signal?: AbortSignal) {
      if (!reviewDigest(id)) throw unavailable();
      const data = await send({action: "discard", id}, signal);
      if (data.discarded !== id) throw unavailable();
    },
    async download(id: string, signal?: AbortSignal): Promise<Buffer> {
      if (!reviewDigest(id)) throw unavailable();
      const deadline = AbortSignal.timeout(10 * 60_000);
      const bound = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const {id: observedId, transferId, size, sha256} = await send({action: "open", id}, bound);
      if (!isHostIdentifier(transferId)) throw unavailable();
      try {
        if (id !== observedId || !reviewDigest(sha256) || typeof size !== "number" ||
            !Number.isSafeInteger(size) || size < 1 || size > maxReviewPatchBytes) throw unavailable();
        const patch = Buffer.alloc(size);
        for (let offset = 0; offset < size; offset += reviewChunkBytes) {
          const chunk = await send({action: "chunk", transferId, offset}, bound);
          const length = Math.min(reviewChunkBytes, size - offset);
          if (chunk.transferId !== transferId || chunk.offset !== offset ||
              typeof chunk.bytes !== "string" || chunk.bytes.length !== Math.ceil(length / 3) * 4) throw unavailable();
          const bytes = Buffer.from(chunk.bytes, "base64");
          if (bytes.length !== length || bytes.toString("base64") !== chunk.bytes) throw unavailable();
          bytes.copy(patch, offset);
        }
        if (createHash("sha256").update(patch).digest("hex") !== sha256) throw unavailable();
        return patch;
      } finally {
        // An interrupted read releases only this connection's transient buffer. The proposal remains.
        await send({action: "close", transferId}, AbortSignal.timeout(3_000)).catch(() => undefined);
      }
    },
  };
}
