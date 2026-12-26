import { expect, test } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError } from "../../model-gateway/protocol/provider-context-overflow.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { includeEarlierLookupEvidence } from "../steps/execution-agent/retained-lookup-projection.js";
import { fitInterventionExcerpts } from "../steps/execution-agent/supervision-lookup.js";
import { createAdmissionController, createAdmissionFixture } from "./support/compaction-admission-fixture.js";

const carrier: ChatMessage = { role: "user", content: "verified checkpoint" };

function excerpt(field: string, text: string): ChatMessage {
  return { role: "user", content: JSON.stringify({
    kind: "runtime_retained_result_lookup_v1", status: "read", resultRef: "result-1",
    field, startLine: 4, endLine: 5, totalLines: 8, text, truncated: true,
  }) };
}

test("a partial supplement keeps exact channels and line offsets without breaking UTF-16 or CRLF", () => {
  const first = excerpt("stdout", "first\r\nline");
  const second = excerpt("stderr", "a🍋b\r\nxy");
  const rows = [first, second];
  expect(fitInterventionExcerpts(rows, 1)).toBe(rows);
  const cut = (limit: number) => {
    const fraction = (first.content.length + (limit + 0.1) * second.content.length / 8) /
      (first.content.length + second.content.length);
    const [full, shorter] = fitInterventionExcerpts(rows, fraction);
    expect(full).toBe(first);
    return JSON.parse(shorter!.content);
  };
  expect(cut(2)).toMatchObject({ field: "stderr", text: "a", startLine: 4, endLine: 4, totalLines: 8, partialLine: 4, truncated: true });
  expect(cut(5)).toMatchObject({ text: "a🍋b", endLine: 4, partialLine: 4 });
  expect(cut(7)).toMatchObject({ text: "a🍋b\r\n", nextStartLine: 5, endLine: 4 });
  expect(fitInterventionExcerpts(rows, 0)).toEqual([]);
});

function decision(count: number) {
  const lookups: ChatMessage[] = Array.from({ length: count }, (_, i) => ({
    role: "user", content: JSON.stringify({
      kind: "runtime_retained_result_lookup_v1", status: "read", resultRef: "result-" + (count - i),
      field: "content", startLine: 0, endLine: 0, totalLines: 1, text: "Found.", truncated: false,
    }),
  }));
  return {
    modelStep: "execution.decision" as const, messages: [carrier], timeoutReason: "lookup_timeout",
    contextCompaction: {
      ...createAdmissionController([]),
      projectOptionalProviderContext: (messages: readonly ChatMessage[]) =>
        includeEarlierLookupEvidence(messages, lookups, undefined, { availableInputTokens: 26_704 }),
    },
    accept: (text: string) => text,
  };
}

function retainedRefs(messages: readonly ChatMessage[]): string[] {
  return messages.slice(1).flatMap(row => {
    const result = JSON.parse(row.content);
    return result.status === "read" ? [result.resultRef] : [];
  });
}

test.each(["over reserve", "counter failed", "estimate fallback"])(
  "supplement cannot displace a passive reference or earlier lookup rows (%s)",
  async failure => {
    const h = createAdmissionFixture({ modelStep: "execution.decision", counts: [1_000, 26_000] });
    const measure = h.countInputTokens.getMockImplementation()!;
    h.countInputTokens.mockImplementationOnce(measure);
    if (failure === "counter failed") h.countInputTokens.mockRejectedValueOnce(new Error("input too large"));
    if (failure === "estimate fallback") h.countInputTokens.mockResolvedValueOnce(undefined);
    const input = decision(2);
    const reference: ChatMessage = { role: "user", content: "existing reference" };
    const extra: ChatMessage = { role: "user", content: "optional excerpt" };
    const contextCompaction = {
      ...input.contextCompaction,
      optionalReference: { after: carrier, message: reference, nextStepReserveTokens: 2_048 },
      projectOptionalProviderContext(messages: readonly ChatMessage[]) {
        return {
          ...input.contextCompaction.projectOptionalProviderContext(messages)!,
          supplement: { after: carrier, render: () => [extra], nextStepReserveTokens: 2_048 },
        };
      },
    };
    await expect(h.invoker.invoke({ ...input, contextCompaction })).resolves.toBe("ok");
    const [base, extended] = h.countInputTokens.mock.calls.map(([call]) => call.messages as ChatMessage[]);
    expect(base![1]).toBe(reference);
    expect(retainedRefs([carrier, ...base!.slice(2)])).toEqual(["result-1", "result-2"]);
    expect(extended).toEqual([carrier, extra, ...base!.slice(1)]);
    expect(h.invoke.mock.calls[0]![0].messages).toEqual(base);
  },
);

test.each(["abort", "count failed", "estimate fallback", "reserve full"])(
  "keeps the measured base intact or cancels during a smaller intervention count (%s)",
  async mode => {
    const h = createAdmissionFixture({ modelStep: "execution.decision",
      counts: [mode === "reserve full" ? 25_000 : 22_475, 25_632, 23_000] });
    const measure = h.countInputTokens.getMockImplementation()!;
    const reason = new Error("cancelled_supplement_count");
    h.countInputTokens.mockImplementationOnce(measure).mockImplementationOnce(measure).mockImplementationOnce(async input => {
      if (mode === "abort") h.abort.abort(reason);
      if (mode === "count failed") throw new Error("count unavailable");
      if (mode === "estimate fallback") return undefined;
      return measure(input);
    });
    const input = decision(1);
    const rows = [excerpt("content", "A".repeat(200))];
    const contextCompaction = {
      ...input.contextCompaction,
      projectOptionalProviderContext(messages: readonly ChatMessage[]) {
        return {
          ...input.contextCompaction.projectOptionalProviderContext(messages)!,
          supplement: { after: carrier, nextStepReserveTokens: 2_048,
            render: (_: readonly ChatMessage[], fraction: number) => fitInterventionExcerpts(rows, fraction) },
        };
      },
    };
    const result = h.invoker.invoke({ ...input, contextCompaction });
    if (mode === "abort") {
      await expect(result).rejects.toBe(reason);
      expect(h.invoke).not.toHaveBeenCalled();
      return;
    }
    await expect(result).resolves.toBe("ok");
    expect(h.countInputTokens).toHaveBeenCalledTimes(mode === "reserve full" ? 1 : 3);
    expect(h.invoke.mock.calls[0]![0].messages).toEqual(h.countInputTokens.mock.calls[0]![0].messages);
  },
);

test.each([192, 3, 0])("sends the measured set of recent lookup rows under pressure (fit=%i)", async retained => {
  const h = createAdmissionFixture({ modelStep: "execution.decision" });
  const original = h.countInputTokens.getMockImplementation()!;
  h.countInputTokens.mockImplementation(async input => {
    const measured = await original(input);
    const count = retainedRefs(input.messages as ChatMessage[]).length;
    return { ...measured!, inputTokens: 26_704 - retained * 50 + count * 50 };
  });
  await expect(h.invoker.invoke(decision(192))).resolves.toBe("ok");
  const counted = h.countInputTokens.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  expect(retainedRefs(counted[0]!)).toHaveLength(192);
  const sent = h.invoke.mock.calls[0]![0].messages as ChatMessage[];
  expect(counted).toContainEqual(sent);
  expect(counted.length).toBeLessThanOrEqual(10);
  expect(sent[0]).toBe(carrier);
  expect(retainedRefs(sent)).toEqual(Array.from({ length: retained }, (_, i) => "result-" + (193 - retained + i)));
  if (retained === 192) expect(counted).toHaveLength(1);
  else expect(JSON.parse(sent.at(-1)!.content)).toMatchObject({ omittedLookupCount: 192 - retained });
});

test("an estimator fallback cannot authorize omitting lookup rows from an oversized counted input", async () => {
  const h = createAdmissionFixture({ modelStep: "execution.decision", counts: [30_000] });
  const original = h.countInputTokens.getMockImplementation()!;
  h.countInputTokens.mockImplementationOnce(original).mockResolvedValueOnce(undefined);
  await expect(h.invoker.invoke(decision(2))).rejects.toThrow("context_compaction_projection_not_reduced");
  expect(h.invoke).not.toHaveBeenCalled();
});

test("a provider overflow retries the exact checkpoint with only the fitting recent lookup", async () => {
  const h = createAdmissionFixture({ modelStep: "execution.decision" });
  const original = h.countInputTokens.getMockImplementation()!;
  h.countInputTokens.mockImplementation(async input => {
    const measured = await original(input);
    const rows = retainedRefs(input.messages as ChatMessage[]).length;
    return { ...measured!, inputTokens: 7_000 + 500 * rows };
  });
  h.invoke.mockRejectedValueOnce(new ModelGatewayInvocationError("http", "test window rejection", {
    cause: new ProviderContextOverflowError(),
  }));
  await expect(h.invoker.invoke(decision(6))).resolves.toBe("ok");
  const sent = h.invoke.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  expect(sent).toHaveLength(2);
  expect(retainedRefs(sent[0]!)).toHaveLength(6);
  expect(retainedRefs(sent[1]!)).toEqual(["result-6"]);
  expect(sent[1]![0]).toBe(carrier);
  expect(h.countInputTokens.mock.calls.map(([input]) => input.messages)).toContainEqual(sent[1]);
});
