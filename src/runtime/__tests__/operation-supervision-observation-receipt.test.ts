import { expect, test } from "vitest";
import { resolveCompactedOperationSupervisionEvidence } from "../context/operation-supervision-compacted-evidence.js";
import { createSemanticCompactionSha256Fingerprint } from "../context/semantic-compaction/contracts.js";
import { compactedSourceFixture } from "./support/compacted-execution-source-fixture.js";

const handle = "range:3848ac20-d14e-461c-a4ee-47d1139cb779";
const body = Array.from({ length: 115 }, (_, index) => `line ${index} retained in the verified read\n`).join("");

function observe(
  content: string,
  summary?: string,
  { legacy = false, declaredEffect = "observation", outcome = "succeeded" }: {
    legacy?: boolean;
    declaredEffect?: "observation" | "mutation";
    outcome?: "succeeded" | "failed";
  } = {},
) {
  const receipt = {
    executionId: "read-1", callId: "call-1", invocationAttempt: 2, capabilityId: "read_text",
    declaredEffect, outcome,
  };
  const adapterResult = {
    kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const,
    status: "executed" as const,
    result: { tool: "read_text", ok: true, content, ...(summary ? { summary } : {}), producedNewInformation: true, data: { range_ref: handle } },
  };
  const saved = legacy ? {
    ...adapterResult, operationInputReferences: [
      { kind: "operation_input" as const, consumerOperationId: "edit_text", inputParam: "range_ref", value: handle },
    ],
  } : adapterResult;
  const acceptedAction = {
    executionId: receipt.executionId, capabilityId: receipt.capabilityId, declaredEffect: receipt.declaredEffect,
    controls: { path: "notes.txt" }, workingDirectory: ".",
  };
  const fixture = compactedSourceFixture([{ ...receipt, adapterResult: saved }]);
  const evidence = { kind: "embedded_exact_result" as const, receipt, acceptedAction, adapterResult };
  return {
    checkpoint: fixture.checkpoint,
    project(consumer: "execution.decision" | "execution.response" = "execution.decision",
      checkpoint = fixture.checkpoint) {
      return resolveCompactedOperationSupervisionEvidence(receipt.executionId, evidence, {
        requestId: fixture.request.requestId, call: { roleId: "supervisor", callId: receipt.callId },
        sourceRevision: 8, consumer,
      }, { store: fixture.store, checkpoint });
    },
  };
}

test.each([
  ["short", "OK"],
  ["untrimmed", `\r\n  range_ref: ${handle}\n${body} \t\r\n`],
  ["large", `range_ref: ${handle}\n${body.repeat(5)}`],
])("EA decision keeps a compact receipt without copying handles or summarizing a %s result", (_, content) => {
  const fixture = observe(content);
  const projected = fixture.project();
  expect(projected?.receipt).toMatchObject({ outcome: "succeeded" });
  expect(JSON.stringify(projected)).not.toContain(handle);
  expect(projected?.receipt).not.toHaveProperty("summary");
  expect(JSON.stringify(projected)).not.toContain(content);
  expect(projected).not.toHaveProperty("adapterResult");
  expect(projected?.receipt).not.toHaveProperty("adapterResult");
  expect(fixture.project()).toStrictEqual(projected);
});

test("a producer's independent warning remains explicit in a source-bound observation", () => {
  const output = `status: open\n${body}access: true\n`;
  const summary = "access: false\nWarning: the preceding operation was denied.";
  const projected = observe(output, summary).project();
  expect(projected?.receipt.summary).toBe(summary);
  expect(JSON.stringify(projected)).not.toContain(handle);
  expect(JSON.stringify(projected)).not.toContain("line 1 retained in the verified read");
});

test("a stale fingerprint cannot project the observation", () => {
  const f = observe(body);
  const checkpoint = {
    ...f.checkpoint,
    sourceDigests: f.checkpoint.sourceDigests.map(row => ({
      ...row, sourceFingerprint: createSemanticCompactionSha256Fingerprint("different file revision"),
    })),
  };
  expect(f.project("execution.decision", checkpoint)).toBeUndefined();
});

test("compaction omits input handles even from legacy receipts and keeps producer warnings", () => {
  const output = `range_ref: ${handle}\n${body}\n`;
  const summary = "An independent producer warning.";
  const legacy = observe(output, summary, { legacy: true }).project();
  const response = observe(output, summary).project("execution.response");
  const mutation = observe(output, summary, { declaredEffect: "mutation" }).project();
  const failure = observe(output, summary, { outcome: "failed" }).project();
  for (const projected of [legacy, response, mutation, failure]) {
    expect(projected?.receipt.summary).toBe(summary);
    expect(projected?.receipt).not.toHaveProperty("operationInputReferences");
    expect(JSON.stringify(projected)).not.toContain(handle);
  }
});
