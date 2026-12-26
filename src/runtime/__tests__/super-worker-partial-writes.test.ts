import { afterEach, beforeEach, expect, onTestFinished, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test.each([
  { failed: true, available: true, tightBudget: false },
  { failed: true, available: true, tightBudget: true },
  { failed: true, available: false, tightBudget: false },
  { failed: false, available: true, tightBudget: false },
  { failed: false, available: true, tightBudget: true },
  { failed: false, available: false, tightBudget: false },
])("SUPER Worker controls retain partial writes only when applicable ($failed, $available, $tightBudget)", async ({ failed, available, tightBudget }) => {
  const capability = { ...STAGED_CAPABILITY, capabilityId: "fixture.export", effect: "mixed" as const };
  const writes = { paths: ["archive/one", "archive/two", "backup/one", "backup/two"], omitted: 0 };
  const f = await createWorkerControlsFixture([capability], async input => {
    const { profile, model } = resolveModelInvocation(input);
    const includesWrites = input.modelStep === "capability.controls" &&
      JSON.stringify(input.messages).includes(writes.paths[0]!);
    return {
      inputTokens: tightBudget && includesWrites ? 33_000 : 1_000,
      source: "provider_input_token_count", profileId: profile.id, provider: profile.provider,
      model, contextWindowTokens: profile.contextWindowTokens,
    };
  }, 32_768);
  const toolResources = new RequestToolResources();
  onTestFinished(() => toolResources.dispose());
  toolResources.readFileWrites = async () => available ? writes : undefined;
  const request = deriveTestRequestExecutionScope(f.request, { toolResources });
  const firstResult = failed ? "Stopped during export." : "Exported the first part.";
  f.execute.mockResolvedValueOnce({
    ...(failed ? { outcome: "failed", failureOutcomeFingerprint: null } : { outcome: "succeeded" }),
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: {
        tool: capability.capabilityId, ok: !failed, producedNewInformation: true, content: firstResult,
        ...(failed ? { error: firstResult, errorCode: "export_failed" } : {}),
        data: { receipt: "host-record" },
      },
    },
  });
  const selection = {
    action: "invoke_capability", capabilityId: capability.capabilityId, intent: "Export items.",
    operationObjective: "Export the next part.",
  };
  const controls = (query: string) => ({
    text: JSON.stringify({ decision: { action: "invoke_capability", controls: { query } } }), meta: {},
  });
  f.invoke
    .mockImplementationOnce(async input => workerFusedReply(input, selection))
    .mockResolvedValueOnce(controls("first"))
    .mockImplementationOnce(async input => workerFusedReply(input, selection, "", "Export the second part."))
    .mockResolvedValueOnce(controls("second"))
    .mockImplementationOnce(async input => workerFusedReply(input, { action: "return_result" }, "Export finished."));

  const callerCall = f.ledger.current().state.calls[0]!;
  await request.executionPolicy.roleExecutors.invokeChild({
    requestId: request.requestId, context: request, callerCall, ledger: f.ledger,
    expectedHead: f.ledger.current(), roleId: "worker", objective: "Export both parts.",
    workerSteeringVersion: 0, turnCount: 1,
  });
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(input => input.modelStep)).toEqual([
    "worker.decision", "capability.controls", "worker.decision", "capability.controls", "worker.decision",
  ]);
  const results = (index: number) => (calls[index]!.messages as readonly ChatMessage[]).flatMap(message => {
    if (message.role !== "user" || !message.content.startsWith("{")) return [];
    const packet = JSON.parse(message.content);
    return packet.kind === "runtime_request_tool_results_v1" ? packet.results : [];
  });
  expect(results(1)).toEqual([]);
  const first = f.ledger.current().state.capabilityExecutions[0]!;
  for (const index of [2, 3]) {
    const rows = results(index);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ executionId: first.executionId, outcome: failed ? "failed" : "succeeded" });
    const visible = available && (index === 2 || !tightBudget);
    expect(rows[0].appliedFileWrites).toEqual(visible ? writes : undefined);
    const messages = calls[index]!.messages as readonly ChatMessage[];
    expect(messages[0]!.content.includes("Omitted paths are unknown")).toBe(visible);
    expect(rows[0].adapterResult.result.content).toBe(firstResult);
  }
  expect(f.execute.mock.calls.map(([input]) => input.controls)).toEqual([{ query: "first" }, { query: "second" }]);
  expect(JSON.stringify(f.ledger.current().state)).not.toContain(writes.paths[0]);
});
