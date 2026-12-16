import { expect, test, vi } from "vitest";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { projectCompactionSourceInput } from "../context/compaction-source-input.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { projectSuperContinuation } from "../context/super-compaction/continuation-projection.js";
import { generateSuperCompactionCandidate } from "../context/super-compaction/run.js";
import type { ModelGatewayClient } from "../ports.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { readModelMessages } from "./support/semantic-compaction-model-fixture.js";

test("two complete Worker sources each take one model call and keep their own evidence and the latest handoff", async () => {
  const sources = ["north", "south"].map((label, index) => {
    const reading = index === 0 ? "7 °C" : "12 °C";
    const output = `Reading ${label}: ${reading}.\n`.repeat(400);
    return createCapabilityResultCompactionSource({
      executionId: `capability-execution-${index + 1}`,
      invocationAttempt: 1,
      callId: "call-2",
      capabilityId: "read",
      declaredEffect: "observation",
      outcome: "succeeded",
      observedEffect: "observation",
      adapterResult: {
        kind: "registered_tool_execution_result_v1",
        authority: "registered_plugin",
        status: "executed",
        result: {
          ok: true,
          tool: "read",
          content: output,
          summary: `Read ${label}.`,
          data: { eventMeta: { outputPreview: output.slice(0, 80) } },
          producedNewInformation: true,
        },
      },
    });
  });
  const replies = [
    {
      digest: "North recorded a reading of 7 °C.",
      continuation: "North has been inspected.",
    },
    {
      digest: "South recorded a reading of 12 °C.",
      continuation:
        "Both inspections are complete. Comparison remains pending.",
    },
  ];
  let nextSource = 0;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
    expect(input.modelStep).toBe("super.compact.whole_source");
    const index = nextSource++;
    const capsule = JSON.parse(
      readModelMessages(input.messages).at(-1)!.content,
    );
    const source = sources[index]!;
    const projected = projectCompactionSourceInput(source);
    expect(projected.sourceFingerprint).not.toBe(source.sourceFingerprint);
    const bytes = Buffer.byteLength(projected.content, "utf8");
    expect(capsule.sourceSlice).toMatchObject({
      sourceRef: source.sourceRef,
      sourceFingerprint: projected.sourceFingerprint,
      range: { startByte: 0, endByteExclusive: bytes, totalBytes: bytes },
      content: projected.content,
    });
    expect(capsule.previousContinuation?.content).toBe(
      index === 0 ? undefined : replies[0]!.continuation,
    );
    return { text: JSON.stringify(replies[index]), meta: {} };
  });
  const base = createCompactionRequest({
    requestId: "two-source-reads",
    prompt: "Compare the readings.",
    invoke,
  });
  const request = deriveTestRequestExecutionScope(
    base,
    projectSuperCompactionConfiguration(base, base.executionPolicy.authority),
  );
  const candidate = await generateSuperCompactionCandidate({
    request,
    scopeId: "worker:call-2:request-tool-results",
    sourceRevision: 5,
    consumer: "worker.result",
    preservationObjective: request.prompt,
    sources,
    binding: {
      requestId: request.requestId,
      currentRequestFingerprint: hash(request.prompt),
      roleId: "worker",
      callId: "call-2",
      objectiveFingerprint: hash(request.prompt),
      contextLane: "role_continuation",
      allowedConsumers: ["worker.result"],
    },
  });

  expect(invoke).toHaveBeenCalledTimes(2);
  const view = JSON.parse(
    buildCheckpointMessage(candidate, {
      projectContinuation: projectSuperContinuation,
    }).content,
  );
  expect(view.coveredSources).toEqual(
    sources.map((source, index) => ({
      sourceRef: source.sourceRef,
      sourceFingerprint: source.sourceFingerprint,
      digest: expect.stringContaining(replies[index]!.digest),
    })),
  );
  expect(view.coveredSources[0].digest).not.toContain(replies[1]!.digest);
  expect(view.coveredSources[1].digest).not.toContain(replies[0]!.digest);
  expect(view.continuation.text).toContain(replies[1]!.continuation);
  expect(view.continuation.text).not.toContain(replies[0]!.continuation);
  for (const [index, source] of sources.entries()) {
    const bytes = Buffer.byteLength(projectCompactionSourceInput(source).content);
    expect(view.coveredSources[index].digest).toContain(`[0,${bytes})/${bytes}`);
    expect(
      request.contextCompactionStore!.materializeSource(
        source.sourceRef,
        source.sourceFingerprint,
      ),
    ).toEqual(source);
  }
});
