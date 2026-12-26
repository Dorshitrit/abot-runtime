import type { RequestToolResources } from "../../capabilities/request-tool-resources.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { ReviewerFileWrites, ReviewerReviewSnapshot } from "./contracts.js";

/** Resolve only admitted executions, once before the repeated context budget measurements. */
export async function readReviewerFileWrites(
  head: RoleCallLedgerHead,
  snapshot: ReviewerReviewSnapshot,
  read: RequestToolResources["readFileWrites"],
): Promise<ReviewerFileWrites | undefined> {
  if (!read) return;
  const admitted = new Set(snapshot.evidence.map(item => item.evidenceRef));
  const writes = new Map<string, { paths: readonly string[]; omitted: number }>();
  for (const { executionId, exactResult } of head.state.capabilityExecutions) {
    if (!admitted.has(executionId) || exactResult?.kind !== "registered_tool_execution_result_v1") continue;
    const files = await read(exactResult.result.data);
    if (files?.paths.length) writes.set(executionId, files);
  }
  return writes.size ? writes : undefined;
}

/** Reduce optional detail uniformly, preserving whole names and the number left out. */
export function reduceReviewerFileWrites(writes: ReviewerFileWrites): ReviewerFileWrites | undefined {
  const limit = Math.floor(Math.max(...Array.from(writes.values(), entry => entry.paths.length)) / 2);
  if (!limit) return;
  return new Map(Array.from(writes, ([id, { paths, omitted }]) => [
    id, { paths: paths.slice(0, limit), omitted: omitted + Math.max(0, paths.length - limit) },
  ]));
}
