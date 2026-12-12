import { describe, expect, test, vi } from "vitest";
import { resolveExecutionCapabilityScope } from "../steps/execution-agent/capability-scope.js";
import { commitToolSearch } from "./support/execution-tool-search.js";
import { isExecutionMemoryAuthoringDeferred, shouldDeferExecutionMemoryAuthoring } from "../steps/execution-agent/decision-context-pressure.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";
import { createMemoryRecallHarness } from "./support/memory-recall-runner.js";

async function fixture(stablePrefix = false) {
  const base = await createControlsEvidenceFixture({
    historyMessages: [{ id: "history", requestId: "previous", createdAt: "2026-01-01", role: "assistant", content: "Historical marker" }],
    ...(stablePrefix ? { modelPolicy: executionPrefixCachePolicy } : {}),
  });
  const head = base.ledger.current();
  const call = activeEvidenceCall(head);
  const scope = resolveExecutionCapabilityScope(base.request, { head, call });
  const input = buildExecutionAgentInput(base.request, {
    head, call, capabilityScope: scope, steeringSnapshot: base.steering.snapshot(),
    includeAcknowledgement: false, includeTitle: false, allowPlanner: false, allowAuditor: false,
  });
  // Model the full authoring offer; the runner integration separately covers how it is made.
  const offered = { ...input, contract: { ...input.contract, directResponseMemoryAuthoring: {} } };
  const choose = (nextScope = scope, candidate = offered) =>
    shouldDeferExecutionMemoryAuthoring(base.request, call.callId, nextScope, candidate, () => {});
  return { ...base, call, scope, input, offered, choose };
}

describe("EA fixed-context memory authoring pressure", () => {
  test.each([false, true])("the fixed wire excludes changing request content (stable prefix: %s)", async stable => {
    const f = await fixture(stable);
    const fixed = f.input.fixedContextMessages();
    const text = fixed.map(message => message.content).join("\n");
    expect(fixed).toContainEqual({ role: "user", content: "." });
    expect(text).toContain("runtime_tool_search_results_v1");
    expect(text).not.toContain(f.request.prompt);
    expect(text).not.toContain("Historical marker");
    expect(runtimeCapsule(fixed, "runtime_execution_state_v1")).toBeUndefined();
    expect(runtimeCapsule(fixed, "runtime_decision_contract_v1")).toBeUndefined();
    await f.choose();
    const [measurement] = f.countInputTokens.mock.calls;
    expect(measurement?.[0].format).toEqual(f.input.format);
  });

  test("an unchanged scope is counted once; crossing half after opening a group defers for the call", async () => {
    const f = await fixture();
    // This fixture reserves 1,200 of 32,000 tokens, leaving a usable 30,800 tokens.
    f.counts.push(15_400, 15_401);
    expect(await f.choose()).toBe(false);
    expect(await f.choose({ ...f.scope, capabilities: [...f.scope.capabilities].reverse() })).toBe(false);
    expect(f.countInputTokens).toHaveBeenCalledTimes(1);
    expect(await f.choose({ ...f.scope, capabilities: [] })).toBe(true);
    expect(await f.choose()).toBe(true);
    expect(f.countInputTokens).toHaveBeenCalledTimes(2);
    expect(isExecutionMemoryAuthoringDeferred(f.request, f.call.callId)).toBe(true);
    expect(isExecutionMemoryAuthoringDeferred(f.request, "other-call")).toBe(false);
    const fresh = await fixture();
    expect(await fresh.choose()).toBe(false);
  });

  test("loading different capabilities in the same group triggers a fresh measurement", async () => {
    const f = await fixture();
    f.counts.push(12_303, 16_814);
    expect(await f.choose({ ...f.scope, capabilities: [] })).toBe(false);
    expect(await f.choose()).toBe(true);
    expect(f.countInputTokens).toHaveBeenCalledTimes(2);
  });

  test("settled tool work suppresses the optional count even if the capability scope subsequently changes", async () => {
    const { memory } = createMemoryRecallHarness({ policy: "execution-agent-v1", decide: () => undefined });
    const f = await createControlsEvidenceFixture({ longTermMemory: memory });
    async function choose() {
      const head = f.ledger.current();
      const call = activeEvidenceCall(head);
      const capabilityScope = resolveExecutionCapabilityScope(f.request, { head, call });
      const input = buildExecutionAgentInput(f.request, {
        head, call, capabilityScope, steeringSnapshot: f.steering.snapshot(),
        includeAcknowledgement: false, includeTitle: false, allowPlanner: false, allowAuditor: false,
        memoryContext: { authoringEnabled: true, memoryMessage: undefined, authoringContext: undefined },
      });
      await shouldDeferExecutionMemoryAuthoring(f.request, call.callId, capabilityScope, input, () => {});
      return input.contract.directResponseMemoryAuthoring;
    }
    expect(await choose()).toBeDefined();
    await f.addResult("First observed file");
    await commitToolSearch(f.request, f.ledger, "evidence.read");
    expect(await choose()).toBeUndefined();
    expect(f.countInputTokens).toHaveBeenCalledTimes(1);
  });

  test("an absent or failed provider measurement preserves the original offer", async () => {
    const f = await fixture();
    f.countInputTokens.mockRejectedValueOnce(new Error("provider unavailable"));
    expect(await f.choose()).toBe(false);
    expect(await f.choose()).toBe(false);
    expect(f.countInputTokens).toHaveBeenCalledTimes(1);
    const withoutCount = await createControlsEvidenceFixture({
      modelGatewayClient: { invoke: vi.fn(), invokeRaw: vi.fn() },
    });
    const estimateOnly = { ...f.offered, fixedContextMessages: () => [{ role: "system" as const, content: "lorem ".repeat(80_000) }] };
    expect(await shouldDeferExecutionMemoryAuthoring(withoutCount.request, f.call.callId, f.scope, estimateOnly, () => {})).toBe(false);
  });

  test("an unavailable authoring path is never probed; superseded steering cannot commit deferral", async () => {
    const f = await fixture();
    expect(await shouldDeferExecutionMemoryAuthoring(f.request, f.call.callId, f.scope, f.input, () => {})).toBe(false);
    expect(f.countInputTokens).not.toHaveBeenCalled();
    f.counts.push(24_000, 2_000);
    await expect(shouldDeferExecutionMemoryAuthoring(f.request, f.call.callId, f.scope, f.offered, () => {
      throw new Error("superseded");
    })).rejects.toThrow("superseded");
    expect(isExecutionMemoryAuthoringDeferred(f.request, f.call.callId)).toBe(false);
    expect(await f.choose()).toBe(false);
    expect(f.countInputTokens).toHaveBeenCalledTimes(2);
  });

  test("cancellation during an optional measurement propagates to the runner", async () => {
    const f = await fixture();
    const controller = new AbortController();
    f.countInputTokens.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled"));
      throw new Error("provider interrupted");
    });
    const request = { ...f.request, abortSignal: controller.signal };
    await expect(shouldDeferExecutionMemoryAuthoring(request, f.call.callId, f.scope, f.offered, () => {}))
      .rejects.toThrow("cancelled");
    expect(isExecutionMemoryAuthoringDeferred(request, f.call.callId)).toBe(false);
  });
});
