import { expect, test } from "vitest";
import { projectObservationOutput } from "../adapters/registered-tool-worker-capabilities/result-evidence.js";
import { resolveCompactedOperationSupervisionEvidence } from "../context/operation-supervision-compacted-evidence.js";
import { createSemanticCompactionSha256Fingerprint } from "../context/semantic-compaction/contracts.js";
import { compactedSourceFixture } from "./support/compacted-execution-source-fixture.js";

const handle = "range:3848ac20-d14e-461c-a4ee-47d1139cb779";
const references = ["edit_text", "insert_text_after"].map(consumerOperationId => ({
  kind: "operation_input" as const, consumerOperationId, inputParam: "range_ref", value: handle,
}));
const body = Array.from({ length: 115 }, (_, index) => `line ${index} retained in the verified read\n`).join("");

function observe(
  output: string,
  summary: string,
  { hasReferences = true, declaredEffect = "observation" }: {
    hasReferences?: boolean;
    declaredEffect?: "observation" | "mutation";
  } = {},
) {
  const receipt = {
    executionId: "read-1", callId: "call-1", invocationAttempt: 2, capabilityId: "read_text",
    declaredEffect, observedEffect: "observation" as const,
    outcome: "succeeded" as const, summary,
  };
  const adapterResult = {
    kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const,
    status: "executed" as const,
    result: { tool: "read_text", ok: true, output, producedNewInformation: true, data: { range_ref: handle } },
    ...(hasReferences ? { operationInputReferences: references } : {}),
  };
  const acceptedAction = {
    executionId: receipt.executionId, capabilityId: receipt.capabilityId, declaredEffect: receipt.declaredEffect,
    controls: { path: "notes.txt" }, workingDirectory: ".",
  };
  const fixture = compactedSourceFixture([{ ...receipt, adapterResult }]);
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
  ["trimmed output", `\r\n  range_ref: ${handle}\n${body} \t\r\n`],
  ["bounded preview", `range_ref: ${handle}\n${body.repeat(5)}`],
])("EA decision shortens the producer's %s and retains each live operation binding", (_, output) => {
  const { summary } = projectObservationOutput(output);
  expect(summary).not.toBe(output);
  expect(summary).toContain("line 1 retained in the verified read");
  const fixture = observe(output, summary);
  const projected = fixture.project();
  expect(projected?.receipt).toMatchObject({ operationInputReferences: references, observedEffect: "observation" });
  expect(projected?.receipt.summary.length).toBeLessThan(summary.length);
  expect(JSON.stringify(projected)).not.toContain("line 1 retained in the verified read");
  expect(projected).not.toHaveProperty("adapterResult");
  expect(projected?.receipt).not.toHaveProperty("adapterResult");
  expect(fixture.project()).toStrictEqual(projected);
});

test("distinct changes and independent warnings remain explicit in a source-bound observation", () => {
  const output = `status: open\n${body}access: true\n`;
  const summary = `status: open\n${body}access: false\nWarning: the preceding operation was denied.\n`;
  const projected = observe(output, summary).project();
  const text = projected?.receipt.summary;
  expect(text?.length).toBeLessThan(summary.length);
  expect(text).toContain("access: true");
  expect(text).toContain("access: false");
  expect(text).toContain("Warning: the preceding operation was denied.");
  expect(text).not.toContain("line 1 retained in the verified read");
  expect(projected?.receipt).toMatchObject({ operationInputReferences: references });
});

test("a stale fingerprint cannot project the observation or its operation handles", () => {
  const f = observe(body, projectObservationOutput(body).summary);
  const checkpoint = {
    ...f.checkpoint,
    sourceDigests: f.checkpoint.sourceDigests.map(row => ({
      ...row, sourceFingerprint: createSemanticCompactionSha256Fingerprint("different file revision"),
    })),
  };
  expect(f.project("execution.decision", checkpoint)).toBeUndefined();
});

test("legacy observations, response-phase receipts and declared mutations keep their text", () => {
  const output = `range_ref: ${handle}\n${body}\n`;
  const { summary } = projectObservationOutput(output);
  const legacy = observe(output, summary, { hasReferences: false }).project();
  const response = observe(output, summary).project("execution.response");
  const mutation = observe(output, summary, { declaredEffect: "mutation" }).project();
  for (const projected of [legacy, response, mutation]) {
    expect(projected?.receipt.summary).toBe(summary);
    expect(projected?.receipt).not.toHaveProperty("operationInputReferences");
  }
});

test("a short independent observation stays verbatim when a delta would cost more", () => {
  const summary = "access: false";
  const projected = observe("access: true", summary).project();
  expect(projected?.receipt.summary).toBe(summary);
});
