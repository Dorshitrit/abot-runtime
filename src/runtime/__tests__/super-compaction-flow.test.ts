import { describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { SemanticCompactionSourceSlice } from "../context/semantic-compaction/chunking.js";
import type { ModelGatewayClient } from "../ports.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { prepareSuperCheckpointBudget } from "../context/super-compaction/checkpoint-budget.js";
import { generateSuperCompactionCandidate } from "../context/super-compaction/run.js";
import { createSuperSessionMemoryCompactor } from "../context/super-compaction/history.js";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionSource,
} from "../context/semantic-compaction/contracts.js";
import {
  captureRequestContextCompaction,
  restoreRequestContextCompaction,
} from "../context/semantic-compaction/snapshot.js";
import type { SemanticCompactionGenerationParams } from "../context/semantic-compaction/generation-contracts.js";

function fixture(
  options: {
    incomplete?: boolean;
    measuredWindows?: boolean;
    coverageOutput?: string;
    contentOutput?: string;
    mergeOutput?: string;
    continuationOutput?: string;
    wholeSourceOutput?: string;
  } = {},
) {
  const calls: Array<{
    step: string;
    capsule: string;
    data: {
      sourceSlice: SemanticCompactionSourceSlice;
      authority: string;
      currentRequest: string;
      sourceAuthority?: string;
    };
  }> = [];
  const measuredWholeSources: Array<{ format: unknown; inputTokens: number }> = [];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
    const envelope = (input.messages as readonly ChatMessage[]).find(
      (message) => message.role === "user",
    )!;
    const payload = JSON.parse(envelope.content);
    const capsule = JSON.stringify(payload.baseCapsule ?? payload);
    const step = input.modelStep!;
    calls.push({ step, capsule, data: JSON.parse(capsule) });
    const coverage = options.coverageOutput ?? "Read lines14-21/84; next22; incomplete.";
    const content = options.contentOutput ??
      "ttl=0 gives Infinity; selected tests1 failed2 passed; full suite not run.";
    const merged = options.mergeOutput ?? `${coverage} ${content}`;
    const continuation = options.continuationOutput ??
      "The observed zero-TTL case fails; no mutation or full-suite pass is evidenced.";
    const outputs: Record<string, string> = {
      "super.compact.whole_source": options.wholeSourceOutput ?? JSON.stringify({ digest: merged, continuation }),
      "super.compact.coverage": coverage,
      "super.compact.content": content,
      "super.compact.merge": merged,
      "super.compact.continuation": continuation,
    };
    if (!(step in outputs)) throw new Error(`Unexpected compaction step: ${step}`);
    return {
      text: outputs[step]!,
      meta: options.incomplete ? { providerCompletionReason: "length" } : {},
    };
  });
  const original = createCompactionRequest({
    requestId: "super-flow",
    prompt: "Investigate TTL behavior",
    invoke,
    ...(options.measuredWindows ? { countInputTokens: async (input) => {
      const invocation = resolveModelInvocation(input);
      const inputTokens = input.modelStep === "super.compact.whole_source"
        ? invocation.profile.contextWindowTokens
        : Math.ceil(Buffer.byteLength(JSON.stringify(input.messages)) / 2);
      if (input.modelStep === "super.compact.whole_source") {
        measuredWholeSources.push({ format: input.format, inputTokens });
      }
      return { inputTokens,
        profileId: invocation.profile.id, provider: invocation.profile.provider,
        model: invocation.model, contextWindowTokens: invocation.profile.contextWindowTokens,
        source: "provider_input_token_count" as const };
    } } : {}),
  });
  const configuration = projectSuperCompactionConfiguration(
    original,
    original.executionPolicy.authority,
  );
  const request = deriveTestRequestExecutionScope(original, configuration);
  const content =
    JSON.stringify({ lines: [14, 21], totalLines: 84, nextLine: 22 }) +
    "\nObserved ttl=0 yields Infinity; partial test failed. עברית🙂\n".repeat(
      180,
    );
  const source: SemanticCompactionSource = {
    sourceRef: "receipt-1",
    content,
    sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
  };
  const objective = "Preserve the observed development evidence";
  const params: SemanticCompactionGenerationParams = {
    request,
    scopeId: "role:worker:flow",
    sourceRevision: 1,
    preservationObjective: objective,
    binding: {
      requestId: request.requestId,
      currentRequestFingerprint: createSemanticCompactionSha256Fingerprint(
        request.prompt,
      ),
      roleId: "worker",
      callId: "worker-flow",
      objectiveFingerprint:
        createSemanticCompactionSha256Fingerprint(objective),
      contextLane: "role_continuation",
      allowedConsumers: ["worker.result"],
    },
    consumer: "worker.result",
    sources: [source],
  };
  return { request, source, params, calls, invoke, measuredWholeSources };
}

describe("independent SUPER compaction flow", () => {
  test("extracts contiguous independent windows and shares each unit context between its stages", async () => {
    const f = fixture({ measuredWindows: true });
    const candidate = await generateSuperCompactionCandidate(f.params);
    expect(f.measuredWholeSources).toEqual([{
      inputTokens: 16_000, format: expect.objectContaining({ type: "json_schema" }),
    }]);
    expect(f.calls.some(({ step }) => step === "super.compact.whole_source")).toBe(false);
    expect(f.calls.length).toBeGreaterThan(3);
    const slices: SemanticCompactionSourceSlice[] = [];
    const extractionCalls = f.calls.filter(
      (call) =>
        call.step === "super.compact.coverage" ||
        call.step === "super.compact.content",
    );
    for (let index = 0; index < extractionCalls.length; index += 2) {
      const stages = extractionCalls.slice(index, index + 2);
      expect(stages.map((call) => call.step)).toEqual([
        "super.compact.coverage",
        "super.compact.content",
      ]);
      expect(new Set(stages.map((call) => call.capsule)).size).toBe(1);
      const slice = stages[0]!.data.sourceSlice;
      expect(slice.range.endByteExclusive).toBeGreaterThan(slice.range.startByte);
      expect(slice.range.startByte).toBe(
        slices.at(-1)?.range.endByteExclusive ?? 0,
      );
      slices.push(slice);
    }
    expect(slices.length).toBeGreaterThan(1);
    expect(
      f.calls.filter((call) => call.step === "super.compact.continuation"),
    ).toHaveLength(1);
    expect(f.calls.filter((call) => call.step === "super.compact.merge")).toHaveLength(0);
    const continuationInput = f.invoke.mock.calls.at(-1)![0];
    const continuationEnvelope = JSON.parse((continuationInput.messages as readonly ChatMessage[])[1]!.content);
    expect(continuationEnvelope.baseCapsule.source).toMatchObject({
      sourceRef: f.source.sourceRef, sourceFingerprint: f.source.sourceFingerprint,
      range: { startByte: 0, endByteExclusive: Buffer.byteLength(f.source.content) },
    });
    expect(continuationEnvelope.baseCapsule.children).toHaveLength(2);
    const digest = candidate.sourceDigests[0]!.digest;
    expect(continuationEnvelope.derivedStageOutputs.outputs.content).toBe(digest.slice(digest.indexOf("\n") + 1));
    expect(
      extractionCalls.every(
        (call) => !Object.hasOwn(call.data, "previousFold"),
      ),
    ).toBe(true);
    expect(slices.map((slice) => slice.content).join("")).toBe(
      f.source.content,
    );
    expect(slices.at(-1)!.range.endByteExclusive).toBe(
      Buffer.byteLength(f.source.content),
    );
    expect(candidate.sourceDigests[0]!.digest).toContain("next22");
    expect(candidate.sourceDigests[0]!.digest.length).toBeLessThan(
      f.source.content.length,
    );
    expect(
      f.request.contextCompactionStore!.get(f.params.scopeId),
    ).toBeUndefined();
    f.request.contextCompactionStore!.commit(candidate);
    const restored = restoreRequestContextCompaction(
      captureRequestContextCompaction(f.request.contextCompactionStore!),
    );
    expect(restored.get(f.params.scopeId)).toEqual(candidate);
    expect(
      restored.materializeSource(
        f.source.sourceRef,
        f.source.sourceFingerprint,
      ),
    ).toEqual(f.source);
  });

  test("admits an oversized writing draft when the complete checkpoint fits", async () => {
    const coverageOutput = "Partial coverage; ".repeat(24);
    const contentOutput = "Observed evidence. ".repeat(108);
    const f = fixture({
      coverageOutput,
      contentOutput,
      mergeOutput: `${coverageOutput}\n${contentOutput}`,
    });
    const planned = await prepareSuperCheckpointBudget(f.params, [f.source]);
    const candidate = await generateSuperCompactionCandidate(f.params);
    const digest = candidate.sourceDigests[0]!.digest;
    expect(digest.length).toBeGreaterThan(planned.sourceCharacterLimits[0]!);
    expect(digest).toContain(coverageOutput.trim());
    expect(digest).toContain(contentOutput.trim());
    expect(
      f.request.contextCompactionStore!.get(f.params.scopeId),
    ).toBeUndefined();
    f.request.contextCompactionStore!.commit(candidate);
    expect(f.request.contextCompactionStore!.get(f.params.scopeId)).toEqual(
      candidate,
    );
  });

  test("retains old checkpoint sources while adding fresh evidence", async () => {
    const f = fixture();
    const previous = await generateSuperCompactionCandidate(f.params);
    f.request.contextCompactionStore!.commit(previous);
    const content = "Selected TTL test now passes. Full suite still not run.\n";
    const fresh = {
      sourceRef: "receipt-2",
      content,
      sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
    };
    const candidate = await generateSuperCompactionCandidate({
      ...f.params,
      previous,
      sourceRevision: 2,
      sources: [fresh],
    });
    expect(candidate.sourceDigests.map(({ sourceRef }) => sourceRef)).toEqual([
      "receipt-1",
      "receipt-2",
    ]);
    expect(candidate.sourceDigests[0]).toEqual(previous.sourceDigests[0]);
    expect(candidate.sourceDigests[1]!.digest).toContain(content);
    expect(f.request.contextCompactionStore!.get(f.params.scopeId)).toEqual(
      previous,
    );
  });

  test("an incomplete provider output leaves the checkpoint untouched without retries", async () => {
    const f = fixture({ incomplete: true });
    await expect(generateSuperCompactionCandidate(f.params)).rejects.toThrow(
      "output_incomplete",
    );
    expect(f.calls.map(({ step }) => step)).toEqual(["super.compact.whole_source"]);
    expect(
      f.request.contextCompactionStore!.get(f.params.scopeId),
    ).toBeUndefined();
  });

  test.each([
    ["not JSON", "context_compaction_output_not_json"],
    [JSON.stringify({ digest: "One source.", continuation: " " }), "context_compaction_output_shape_invalid"],
    [JSON.stringify({ digest: " ", continuation: "Work remains." }), "context_compaction_output_shape_invalid"],
    [JSON.stringify({ digest: "One source.", continuation: "Work remains.", sourceRef: "other" }), "context_compaction_output_shape_invalid"],
  ])("rejects an unusable whole-source response without staging or committing a fallback: %s", async (wholeSourceOutput, code) => {
    const f = fixture({ wholeSourceOutput });
    await expect(generateSuperCompactionCandidate(f.params)).rejects.toMatchObject({
      modelStep: "super.compact.whole_source", validationStage: "super_compaction_whole_source",
      repairAttempts: 0, issues: [expect.objectContaining({ code })],
    });
    expect(f.calls.map(({ step }) => step)).toEqual(["super.compact.whole_source"]);
    expect(f.request.contextCompactionStore!.get(f.params.scopeId)).toBeUndefined();
  });

  test("history uses independent coverage/content stages and stays prior conversation", async () => {
    const f = fixture();
    const summary = await createSuperSessionMemoryCompactor().compact({
      request: f.request,
      previousSummary: "Earlier work remained unverified.",
      turns: [
        {
          userMessages: [
            {
              id: "user-1",
              role: "user",
              createdAt: "2026-10-24T00:00:00Z",
              content: "Explain TTL behavior. ".repeat(180),
            },
          ],
          assistant: {
            id: "assistant-1",
            role: "assistant",
            createdAt: "2026-10-24T00:00:01Z",
            content: "A partial test failed.",
          },
        },
      ],
    });
    expect(summary).toContain("full suite not run");
    expect(new Set(f.calls.map((call) => call.step))).toEqual(
      new Set([
        "super.compact.coverage",
        "super.compact.content",
      ]),
    );
    expect(
      f.calls.every(
        (call) =>
          (call.data.sourceAuthority ?? call.data.authority) ===
          "prior_conversation",
      ),
    ).toBe(true);
    expect(f.calls.every((call) => call.data.currentRequest === "")).toBe(true);
    const historyWindows = f.calls.filter(
      (call) => call.step !== "super.compact.merge",
    );
    for (let index = 0; index < historyWindows.length; index += 2)
      expect(historyWindows[index]!.capsule).toBe(
        historyWindows[index + 1]!.capsule,
      );
  });
});


test("a long folded RAW handoff changes neither model inputs nor stage count", async () => {
  const control = fixture();
  await generateSuperCompactionCandidate(control.params);
  const handoff = "Observed fact; pending verification. ".repeat(70).trim();
  expect(handoff.length).toBeGreaterThan(2_000);
  const changed = fixture({ continuationOutput: handoff });
  const candidate = await generateSuperCompactionCandidate(changed.params);
  expect(candidate.continuation.currentState).toBe(handoff);
  expect(changed.calls).toEqual(control.calls);
  changed.request.contextCompactionStore!.commit(candidate);
  const restored = restoreRequestContextCompaction(JSON.parse(JSON.stringify(
    captureRequestContextCompaction(changed.request.contextCompactionStore!),
  )));
  expect(restored.get(candidate.scopeId)).toEqual(candidate);
});
