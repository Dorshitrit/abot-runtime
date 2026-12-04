import { isHostIdentifier, isHostRecord } from "./protocol.js";

export const COMPANION_SANDBOX_REVIEW_CAPABILITY = "sandbox_review_v1";
export const reviewChunkBytes = 64 * 1024;
// The stored input is bounded to 16 MiB. Unified diff prefixes and quoted paths add bytes.
export const maxReviewPatchBytes = 48 * 1024 * 1024;
export type CompanionReviewSummary = Readonly<{id: string; createdAt: string; fileCount: number}>;
export type ReviewRequest = {action: "list"} | {action: "open" | "discard"; id: string} |
  {action: "chunk"; transferId: string; offset: number} | {action: "close"; transferId: string};

export function unavailable(): Error { return new Error("companion_review_unavailable"); }

export function reviewDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function readReviewRequest(params: Record<string, unknown>): ReviewRequest {
  const {target, action, ...fields} = params;
  if (target !== "windows" && target !== "linux" && target !== "macos") throw unavailable();
  const keys = Object.keys(fields);
  if (action === "list" && keys.length === 0) return {action};
  if ((action === "open" || action === "discard") && keys.length === 1 && reviewDigest(fields.id))
    return {action, id: fields.id};
  if (action === "close" && keys.length === 1 && isHostIdentifier(fields.transferId))
    return {action, transferId: fields.transferId};
  if (action === "chunk" && keys.length === 2 && isHostIdentifier(fields.transferId) &&
      typeof fields.offset === "number" && Number.isSafeInteger(fields.offset) &&
      fields.offset >= 0 && fields.offset < maxReviewPatchBytes && fields.offset % reviewChunkBytes === 0)
    return {action, transferId: fields.transferId, offset: fields.offset};
  throw unavailable();
}

export function readReviewSummaries(value: unknown): CompanionReviewSummary[] {
  if (!Array.isArray(value) || value.length > 24) throw unavailable();
  const seen = new Set<string>();
  return value.map(item => {
    if (!isHostRecord(item) || !reviewDigest(item.id) || seen.has(item.id) ||
        typeof item.fileCount !== "number" || !Number.isSafeInteger(item.fileCount) || item.fileCount < 1 || item.fileCount > 128 ||
        typeof item.createdAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(item.createdAt)) throw unavailable();
    seen.add(item.id);
    return {id: item.id, createdAt: item.createdAt, fileCount: item.fileCount};
  });
}
