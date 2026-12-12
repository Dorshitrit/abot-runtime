import { expect, test } from "vitest";
import {
  TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT,
  createTurnExecutionReceipt,
  projectExecutedTurnHistoryContent,
  readTurnExecutionReceipt,
} from "./turn-execution-receipt.js";

const receipt = createTurnExecutionReceipt("request-1", [
  { capabilityId: "execute_command", outcome: "succeeded" },
  { capabilityId: "execute_command", outcome: "failed" },
  { capabilityId: "write_complete_file", outcome: "succeeded" },
])!;
const reply = { role: "assistant" as const, content: "31 lines", requestId: "request-1", executionReceipt: receipt };

test("a receipt groups settled outcomes per capability and carries no inputs or results", () => {
  expect(receipt.capabilities).toEqual([
    { capabilityId: "execute_command", succeeded: 1, failed: 1 },
    { capabilityId: "write_complete_file", succeeded: 1, failed: 0 },
  ]);
  expect(Object.keys(receipt).sort()).toEqual(["capabilities", "kind", "omittedCapabilityCount", "requestId"]);
  expect(createTurnExecutionReceipt("request-1", [])).toBeUndefined();
});

test("a receipt declares how many capabilities it left out", () => {
  const outcomes = Array.from({ length: TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT + 3 }, (_, index) =>
    ({ capabilityId: `capability-${index}`, outcome: "succeeded" as const }));
  const bounded = createTurnExecutionReceipt("request-1", outcomes)!;
  expect(bounded.capabilities).toHaveLength(TURN_EXECUTION_RECEIPT_CAPABILITY_LIMIT);
  expect(bounded.omittedCapabilityCount).toBe(3);
  expect(readTurnExecutionReceipt({ ...reply, executionReceipt: bounded })).toBe(bounded);
});

test("a receipt counts only on the assistant reply of its own request", () => {
  expect(readTurnExecutionReceipt(reply)).toBe(receipt);
  expect(readTurnExecutionReceipt({ ...reply, requestId: "request-2" })).toBeUndefined();
  expect(readTurnExecutionReceipt({ ...reply, requestId: undefined })).toBeUndefined();
  expect(readTurnExecutionReceipt({ ...reply, role: "user" })).toBeUndefined();
  const malformed = { ...receipt, capabilities: [{ capabilityId: "execute_command", succeeded: -1, failed: 0 }] };
  expect(readTurnExecutionReceipt({ ...reply, executionReceipt: malformed })).toBeUndefined();
  expect(readTurnExecutionReceipt({ ...reply, executionReceipt: { ...receipt, capabilities: [] } })).toBeUndefined();
});

test("history shows an executed reply with its receipt and leaves every other reply untouched", () => {
  const projected = JSON.parse(projectExecutedTurnHistoryContent(reply));
  expect(projected).toMatchObject({
    authority: "prior_conversation",
    requestId: "request-1",
    assistantResponse: "31 lines",
    executedCapabilities: receipt.capabilities,
    omittedCapabilityCount: 0,
  });
  expect(typeof projected.presenceEffect).toBe("string");
  expect(projectExecutedTurnHistoryContent({ ...reply, executionReceipt: undefined })).toBe("31 lines");
  expect(projectExecutedTurnHistoryContent({ ...reply, requestId: "request-2" })).toBe("31 lines");
});
