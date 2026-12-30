import { expect } from "vitest";
import { readInvalidOutputCapsules, type InvalidOutputModelInput } from "./invalid-output-request.js";

/** Resolve only receipts actually delivered to the Planner. Compare the result with the Worker's original packet. */
export function restorePlannerWorkerReceipts(input: InvalidOutputModelInput, expectedReferences: string[]) {
  const kind = "runtime_request_tool_results_v1";
  const packets = readInvalidOutputCapsules(input, kind);
  const children = readInvalidOutputCapsules(input, "runtime_child_result");
  expect(packets).toHaveLength(1);
  expect(children).toHaveLength(1);
  const packet = packets[0]!;
  expect(packet.authority).toBe("reference_data");
  const child = children[0]!;
  const evidence = structuredClone(child.evidence.requestToolResults);
  const referenced: string[] = [];
  for (const row of evidence.results) {
    const result = row.adapterResult.result;
    if (!("contentReference" in result)) continue;
    expect(result).not.toHaveProperty("content");
    expect(result.contentReference).toEqual({ kind, executionId: row.executionId, field: "results[].summary" });
    const receipts = packet.results.filter((entry: { executionId: string }) => entry.executionId === row.executionId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      callId: child.childCallId, invocationAttempt: row.invocationAttempt, capabilityId: row.capabilityId,
      outcome: "succeeded", summary: expect.any(String),
    });
    expect(row.callId).toBe(child.childCallId);
    referenced.push(row.capabilityId);
    delete result.contentReference;
    result.content = receipts[0].summary;
  }
  expect(referenced).toEqual(expectedReferences);
  return evidence;
}
