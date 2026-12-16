import { expect, test, vi } from "vitest";
import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { invokeStructuredModelStep } from "../model/invoke-structured-step.js";
import { BOUND_REQUEST_MODEL_INVOCATION } from "../request/contracts.js";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError } from "../../model-gateway/protocol/provider-context-overflow.js";
import { executionReference } from "../steps/execution-agent/compaction.js";
import { buildExecutionCapabilityResultMessage } from "../steps/execution-agent/capability-result-context.js";
import { createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import {
  ADMISSION_MESSAGES, createAdmissionController, createAdmissionFixture, createAdmissionStage,
} from "./support/compaction-admission-fixture.js";

const after = ADMISSION_MESSAGES[0]!;
const data = { kind: "optional", value: "🧭".repeat(800) };
const ceiling = 32_000 - 4096 - 1200 - 2048;

test.each([0, 1])("admits the entire reference at the next-decision boundary plus %i tokens", async extra => {
  const f = createAdmissionFixture({ modelStep: "execution.decision", counts: [ceiling + extra, ceiling - 200] });
  const delivery = vi.fn();
  const controller = createAdmissionController([]);
  await f.run({ ...controller, optionalReference: executionReference({ data, onDelivery: delivery }, after) });
  const first = f.countInputTokens.mock.calls[0]![0].messages as readonly ChatMessage[];
  expect(first[1]!.content).toBe(JSON.stringify(data));
  expect(f.countInputTokens).toHaveBeenCalledTimes(extra + 1);
  expect(f.invoke.mock.calls[0]![0].messages).toEqual(extra ? ADMISSION_MESSAGES : first);
  expect(delivery).toHaveBeenCalledExactlyOnceWith(extra === 0);
  expect(controller.getStages).not.toHaveBeenCalled();
});

test("reassesses after compaction without copying passive data into the compactor or its sources", async () => {
  const f = createAdmissionFixture({ modelStep: "execution.decision", counts: [31_000, 30_000, 15_000] });
  const stage = createAdmissionStage("active_request", "checkpoint");
  const delivery = vi.fn();
  await f.run({ ...createAdmissionController([stage]), optionalReference: executionReference({ data, onDelivery: delivery }, after) });
  expect(stage.prepare.mock.calls[0]![0]).toEqual(ADMISSION_MESSAGES);
  expect(stage.commit).toHaveBeenCalledTimes(1);
  const sent = f.invoke.mock.calls[0]![0].messages as readonly ChatMessage[];
  expect(sent).toEqual(f.countInputTokens.mock.calls.at(-1)![0].messages);
  expect(sent.filter(message => message.content === JSON.stringify(data))).toHaveLength(1);
  expect(sent.at(-1)!.content).toBe("checkpoint");
  expect(delivery).toHaveBeenCalledExactlyOnceWith(true);
});

test("a passive reference yields to existing evidence and reserves space with the local estimator", async () => {
  const f = createAdmissionFixture({ modelStep: "execution.response", estimatorOnly: true, contextWindowTokens: 8192 });
  const delivery = vi.fn();
  const evidence = { role: "user" as const, content: "evidence".repeat(45) };
  await f.run({
    ...createAdmissionController([]), optionalReference: executionReference({ data, onDelivery: delivery }, after),
    projectOptionalProviderContext: messages => ({
      rowCount: 1, render: count => count ? [...messages, evidence] : messages,
    }),
  });
  expect(f.invoke.mock.calls[0]![0].messages).toEqual([...ADMISSION_MESSAGES, evidence]);
  expect(delivery).toHaveBeenCalledExactlyOnceWith(false);
});

test("a failed optional measurement cannot bypass counting or prevent a smaller original input", async () => {
  const f = createAdmissionFixture({ modelStep: "execution.decision", counts: [400] });
  f.countInputTokens.mockRejectedValueOnce(new Error("input too large"));
  const controller = { ...createAdmissionController([]), optionalReference: executionReference({ data }, after) };
  await f.run(controller);
  expect(f.countInputTokens).toHaveBeenCalledTimes(2);
  expect(f.invoke.mock.calls[0]![0].messages).toEqual(ADMISSION_MESSAGES);
  f.countInputTokens.mockRejectedValue(new Error("counter unavailable"));
  await expect(f.run(controller)).rejects.toThrow("counter unavailable");
  expect(f.invoke).toHaveBeenCalledTimes(1);
});

test("a provider overflow can retract a previously included reference for the retry", async () => {
  const f = createAdmissionFixture({ modelStep: "execution.decision", counts: [20_000, 20_000, 14_000] });
  const delivery = vi.fn();
  f.invoke.mockRejectedValueOnce(new ModelGatewayInvocationError("http", "window rejection", {
    cause: new ProviderContextOverflowError(),
  }));
  await f.run({ ...createAdmissionController([]), optionalReference: executionReference({ data, onDelivery: delivery }, after) });
  expect(delivery.mock.calls).toEqual([[true], [false]]);
  expect(f.invoke.mock.calls[1]![0].messages).toEqual(ADMISSION_MESSAGES);
});

test("only an intact result in the accepted input counts as delivered, including after a retry", async () => {
  const f = await createControlsEvidenceFixture();
  const id = await f.addResult("Source body");
  const head = f.ledger.current();
  const entry = head.state.capabilityExecutions[0]!;
  const full = buildExecutionCapabilityResultMessage(head, entry, "model");
  if (full.role !== "tool") throw new Error("expected a native tool result");
  const confirmations: boolean[] = [];
  const reference = executionReference({ data, onResultsDelivered: includes => confirmations.push(includes(id)) }, after)!;
  reference.onDelivery(true, [after, full]);
  expect(confirmations).toEqual([]);
  // A provider overflow can replace the first, rejected envelope with a checkpoint.
  reference.onDelivery(true, [after, { role: "user", content: "Compacted summary" }]);
  reference.confirmResults(head, entry.callId);
  reference.onDelivery(true, [after, { ...full, content: full.content.slice(0, 10) }]);
  reference.confirmResults(head, entry.callId);
  reference.onDelivery(true, [after, full]);
  reference.confirmResults(head, entry.callId);
  expect(confirmations).toEqual([false, false, true]);
});

function choiceFormat(...actions: string[]): ModelGatewayJsonSchemaFormat {
  return { type: "json_schema", name: "choice", schema: {
    type: "object", required: ["action"], additionalProperties: false,
    properties: { action: { type: "string", enum: actions } },
  } };
}

const base = choiceFormat("ordinary");
const extended = choiceFormat("ordinary", "extra");
const guidance: ChatMessage = { role: "system", content: "optional-policy" };

function variantController(format = extended) {
  let delivered = false;
  const reference = executionReference({ data, onDelivery(included) { delivered = included; } }, after)!;
  return {
    ...createAdmissionController([]),
    optionalReference: {
      ...reference,
      variant: {
        format,
        project: (messages: ChatMessage[]) => [...messages, guidance],
        wasDelivered: () => delivered,
      },
    },
  };
}

test("a provider retry drops the optional instructions and format together with the reference", async () => {
  const f = createAdmissionFixture({ modelStep: "execution.decision", counts: [20_000, 20_000, 14_000] });
  f.invoke.mockRejectedValueOnce(new ModelGatewayInvocationError("http", "window rejection", {
    cause: new ProviderContextOverflowError(),
  }));
  const controller = variantController();
  await f.invoker.invoke({
    modelStep: "execution.decision", messages: ADMISSION_MESSAGES, format: base,
    timeoutReason: "timeout", contextCompaction: controller, accept: text => text,
  });
  const full = [after, controller.optionalReference.message, ADMISSION_MESSAGES[1], guidance];
  const counted = f.countInputTokens.mock.calls.map(([input]) => [input.format, input.messages]);
  expect(counted).toEqual([[extended, full], [extended, full], [base, ADMISSION_MESSAGES]]);
  expect(f.invoke.mock.calls.map(([input]) => [input.format, input.messages]))
    .toEqual([[extended, full], [base, ADMISSION_MESSAGES]]);
  expect(controller.optionalReference.variant.wasDelivered()).toBe(false);
});

test("the estimator budgets the optional schema before offering its reference", async () => {
  const f = createAdmissionFixture({ modelStep: "execution.decision", estimatorOnly: true });
  const controller = variantController(choiceFormat("ordinary", "x".repeat(200_000)));
  await f.invoker.invoke({
    modelStep: "execution.decision", messages: ADMISSION_MESSAGES, format: base,
    timeoutReason: "timeout", contextCompaction: controller, accept: text => text,
  });
  expect(f.invoke.mock.calls[0]![0]).toMatchObject({ format: base, messages: ADMISSION_MESSAGES });
  expect(controller.getStages).not.toHaveBeenCalled();
});

test.each([true, false])("repairs use the delivered schema, with the reference retained on retry = %s", async retained => {
  const counts = [1_000, 1_000, ...(retained ? [1_000] : [ceiling + 1, 1_000])];
  const f = createAdmissionFixture({ modelStep: "execution.decision", counts });
  const accepted = JSON.stringify({ action: "ordinary" });
  f.invoke.mockResolvedValueOnce({ text: JSON.stringify({ action: "extra" }), meta: {} })
    .mockResolvedValueOnce({ text: "{}", meta: {} })
    .mockResolvedValueOnce({ text: accepted, meta: {} });
  const controller = variantController();
  await invokeStructuredModelStep({
    request: { ...f.request, modelSteps: f.invoker, [BOUND_REQUEST_MODEL_INVOCATION]: true },
    modelStep: "execution.decision", messages: ADMISSION_MESSAGES, format: base, contextCompaction: controller,
    timeoutReason: "timeout", invalidOutputReason: "invalid",
    resolveRepairFormat: (_, format) => ({ kind: "test", subsets: [format.schema] }),
    parse: text => text === accepted ? { ok: true, decision: text } : {
      ok: false, stage: "domain_parser", issues: [{ code: "invalid", path: "action", message: "Choose again." }],
    },
  });
  const sent = f.invoke.mock.calls.map(([input]) => input);
  // The first rejection was a semantic one under the actual, extended schema.
  expect(sent.map(input => input.structuredOutputRepair)).toEqual([undefined, undefined, "json_schema_violation"]);
  const last = retained ? extended : base;
  const repaired = { ...last, enforceableSubsets: [last.schema] };
  expect(sent.map(input => input.format)).toEqual([extended, extended, repaired]);
  expect(f.countInputTokens.mock.calls.at(-1)![0].format).toEqual(repaired);
  expect(controller.optionalReference.variant.wasDelivered()).toBe(retained);
});
