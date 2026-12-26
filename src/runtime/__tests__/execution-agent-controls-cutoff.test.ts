import { afterEach, beforeEach, expect, test } from "vitest";
import { ModelGatewayOutputLimitError } from "../../model-gateway/client/invocation-error.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { SUPERVISION_LIMITS } from "../orchestration/role-calls/supervision-thresholds.js";
import { runRequestRunner } from "../request/runner.js";
import { buildDegradedFinalizationFallback } from "../steps/degraded-finalization/fallback.js";
import { resolveRefinementFailureCause } from "../steps/execution-agent/refinement-reconsideration.js";
import { executionControlsLifecycleFixture } from "./support/execution-controls-lifecycle-fixture.js";
import { readInvalidOutputCapsules } from "./support/invalid-output-request.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

// Even a syntactically valid envelope is untrusted when the provider reports a cutoff.
function cutoff(slot = "invocation_1") {
  return {
    text: JSON.stringify({ decision: { invocations: {
      [slot]: { disposition: "execute", controls: { target: "UNTRUSTED_TARGET" } },
    } } }),
    meta: { providerCompletionReason: "max_tokens" },
  };
}

test.each(["max_tokens", "max_output_tokens", "model_context_window_exceeded"] as const)(
  "a post-discovery cutoff (%s) reopens the same decision and executes the selected action exactly once", async reason => {
    const f = executionControlsLifecycleFixture({});
    const normal = f.invoke.getMockImplementation()!;
    let decisions = 0;
    f.invoke.mockImplementation(async input => {
      if (input.modelStep === "execution.decision" && ++decisions === 2) {
        if (reason !== "max_tokens") throw new ModelGatewayOutputLimitError("private diagnostic", reason);
        return { text: "", meta: { providerCompletionReason: reason } };
      }
      return normal(input);
    });
    await expect(runRequestRunner(f.makeRequest())).resolves.toMatchObject({ output: "The request settled." });
    const calls = f.invoke.mock.calls.map(([call]) => call);
    expect(calls.map(call => call.modelStep)).toEqual([
      "execution.decision", "execution.decision", "execution.decision", "capability.controls",
      "execution.decision", "execution.response",
    ]);
    const notice = /cut off.*output token limit.*shorter.*complete/i;
    expect(calls.map(call => (call.messages as ChatMessage[]).some(m => m.role === "system" && notice.test(m.content))))
      .toEqual([false, false, true, false, false, false]);
    expect(JSON.stringify(calls)).not.toContain("private diagnostic");
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.performed).toHaveBeenCalledExactlyOnceWith("capability-execution-1", {
      scope: "project", target: "chosen/report.txt",
    });
  },
);

test.each([0, 1])("a cut Controls assignment returns to EA with the settled receipt and %i schema repairs", async repairs => {
  const f = executionControlsLifecycleFixture({ boundary: "compaction", approval: true });
  f.countInputTokens.mockResolvedValue({
    inputTokens: 1_000, profileId: "controls-lifecycle", provider: "openai",
    model: "controls-lifecycle-test", contextWindowTokens: 32_000, source: "provider_input_token_count",
  });
  const normal = f.invoke.getMockImplementation()!;
  let attempts = 0;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep !== "capability.controls") return normal(input);
    if (++attempts <= repairs) return { text: "{}", meta: {} };
    return cutoff();
  });
  await expect(runRequestRunner(f.makeRequest())).resolves.toMatchObject({ output: "The request settled." });
  expect(attempts).toBe(repairs + 2);
  expect(f.sourceExecute).toHaveBeenCalledOnce();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.performed).not.toHaveBeenCalled();
  const calls = f.invoke.mock.calls.map(([input]) => input);
  const next = calls.filter(input => input.modelStep === "execution.decision").at(-1)!;
  expect(readInvalidOutputCapsules(next, "runtime_execution_state_v1")).toMatchObject([{
    settledCapabilityExecutionCount: 1,
    capabilitySelectionReconsideration: {
      executionOccurred: false,
      outputLimitExplanation: expect.stringMatching(/output tokens.*tool arguments.*did not run/i),
      cause: {
        kind: "refinement_invalid_output", validationStage: "provider_completion",
        issues: [{ code: "output_incomplete", path: "" }], repairAttempts: repairs, repeatedInvalidOutput: false,
      },
      selection: { invocations: [{ capabilityId: "apply_selected", selectionControls: { scope: "project" } }] },
    },
  }]);
  expect(readInvalidOutputCapsules(next, "runtime_execution_capability_result_v1")).toMatchObject([{
    result: { capabilityId: "read_source", outcome: "succeeded", adapterResult: { payload: { target: "chosen/report.txt" } } },
  }]);
  expect(JSON.stringify(calls.map(input => input.messages))).not.toContain("UNTRUSTED_TARGET");
  expect(JSON.stringify(calls.at(-1)!.messages)).not.toContain("runtime_execution_capability_reconsideration_v1");
});

test("only the complete controls for a newly selected operation can execute after the handback", async () => {
  const f = executionControlsLifecycleFixture({});
  const normal = f.invoke.getMockImplementation()!;
  let attempts = 0;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "capability.controls" && ++attempts <= 2) return cutoff();
    if (input.modelStep === "execution.decision") {
      const [state] = readInvalidOutputCapsules(input, "runtime_execution_state_v1");
      if (state?.capabilitySelectionReconsideration) {
        return { text: JSON.stringify({ decision: {
          action: "invoke_capability", capabilityId: "apply_selected", workingDirectory: ".",
          selectionControls: { scope: "reselected" }, operationObjective: "Apply the new selection.",
          controlsEvidenceExecutionIds: [],
        } }), meta: {} };
      }
    }
    return normal(input);
  });
  await expect(runRequestRunner(f.makeRequest())).resolves.toMatchObject({ output: "The request settled." });
  expect(attempts).toBe(3);
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.performed).toHaveBeenCalledExactlyOnceWith("capability-execution-1", {
    scope: "reselected", target: "chosen/report.txt",
  });
});

test("a source-free cut batch returns even its ready operation and stays bounded by selection supervision", async () => {
  const f = executionControlsLifecycleFixture({});
  const normal = f.invoke.getMockImplementation()!;
  let decisions = 0;
  let controls = 0;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "capability.controls") {
      controls++;
      return cutoff("invocation_2");
    }
    if (input.modelStep !== "execution.decision" || ++decisions === 1) return normal(input);
    return { text: JSON.stringify({ decision: {
      action: "invoke_capabilities", workingDirectory: ".", invocations: [
        { capabilityId: "read_source" },
        { capabilityId: "apply_selected", selectionControls: { scope: "project" },
          operationObjective: "Apply the selected target.", controlsEvidenceExecutionIds: [] },
      ],
    } }), meta: {} };
  });
  const result = await runRequestRunner(f.makeRequest());
  expect(result.output).toBe(buildDegradedFinalizationFallback({
    problem: { stage: "capability_selection_supervision", code: "capability_selection_supervision_limit_exceeded" },
    progress: null,
  }));
  expect(controls).toBe(2 * SUPERVISION_LIMITS.repeat.terminalAt);
  const next = f.invoke.mock.calls.map(([input]) => input).filter(input => input.modelStep === "execution.decision").at(-1)!;
  expect(readInvalidOutputCapsules(next, "runtime_execution_state_v1")).toMatchObject([{
    capabilitySelectionReconsideration: {
      executionOccurred: false,
      supervision: { stage: "intervened", trigger: "repeat_identity" },
      selection: { action: "invoke_capabilities", invocations: [
        { capabilityId: "read_source" }, { capabilityId: "apply_selected" },
      ] },
    },
  }]);
  expect(f.sourceExecute).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.performed).not.toHaveBeenCalled();
});

test("a foreign cutoff or a matching error message cannot reconsider a Controls selection", () => {
  const diagnostic = { outputLength: 0, providerCompletionReason: "length" };
  expect(resolveRefinementFailureCause(new ModelOutputIncompleteError(diagnostic, "context.compact"))).toBeUndefined();
  expect(resolveRefinementFailureCause(new ModelOutputIncompleteError(diagnostic))).toBeUndefined();
  expect(resolveRefinementFailureCause(new Error("output_incomplete"))).toBeUndefined();
});
