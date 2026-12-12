import { expect, test } from "vitest";
import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { invokeStructuredModelStep } from "../model/invoke-structured-step.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { createExecutionAgentDecisionFormat, parseExecutionAgentDecisionOutput } from "../steps/execution-agent/index.js";
import { resolveExecutionDecisionRepairFormat } from "../steps/execution-agent/decision-repair-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";

const reader = {
  capabilityId: "read_range", summary: "Read the selected range.", effect: "observation",
  controls: {
    type: "object", additionalProperties: false,
    properties: {
      path: { type: "string", minLength: 1, maxLength: 4096 },
      start_line: { type: "integer", minimum: 1, maximum: 20_000 },
    },
    required: ["path", "start_line"],
  },
  selectionControlIds: ["path", "start_line"],
} as const satisfies CapabilityDescriptor;
const contract = { capabilities: [reader] };
const format = createExecutionAgentDecisionFormat(contract);
const selection = {
  action: "invoke_capability", capabilityId: reader.capabilityId,
  selectionControls: { path: "AbotMarketSmoke/app.js", start_line: 25 },
};
const extras = { controlsEvidenceExecutionIds: [], operationObjective: "discard this free-form value" };
const wire = (decision: Record<string, unknown>) => JSON.stringify({ decision });

test("accepts unused evidence on the first decision and returns the original selection", async () => {
  const f = await createControlsEvidenceFixture();
  f.invoke.mockResolvedValueOnce({ text: wire({ ...selection, controlsEvidenceExecutionIds: ["unused"] }), meta: {} });
  const accepted = await invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", format,
    messages: [{ role: "user", content: "Inspect the existing file." }],
    timeoutReason: "decision timeout", invalidOutputReason: "invalid decision",
    parse: text => parseStableExecutionAgentDecisionOutput(text, contract, format),
  });
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(accepted).toMatchObject(selection);
  expect(accepted).not.toHaveProperty("controlsEvidenceExecutionIds");
});

test("repair exposes the previous valid selection once and still validates every proposed correction", async () => {
  const f = await createControlsEvidenceFixture();
  const invalid = { ...selection, ...extras, selectionControls: { path: 42, start_line: 25 } };
  f.invoke.mockResolvedValueOnce({ text: wire({ ...selection, ...extras }), meta: {} })
    .mockResolvedValueOnce({ text: wire(invalid), meta: {} })
    .mockResolvedValueOnce({ text: wire(selection), meta: {} });
  const messages: ChatMessage[] = [{ role: "user", content: "Inspect the existing file." }];
  const result = await invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", format, messages,
    timeoutReason: "decision timeout", invalidOutputReason: "invalid decision",
    parse: text => parseStableExecutionAgentDecisionOutput(text, contract, format),
  });
  expect(result).toMatchObject(selection);
  const attempts = f.invoke.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  expect(attempts).toHaveLength(3);
  const references = attempts.map(batch => batch.filter(m => m.content?.includes("runtime_execution_decision_repair_reference_v1")));
  expect(references.map(r => r.length)).toEqual([0, 1, 0]);
  const ref = references[1]![0]!;
  expect(ref.role).toBe("user");
  expect(JSON.parse(ref.content!)).toMatchObject({
    source: "previous_model_proposal",
    unexpectedFields: ["operationObjective"],
    previousSelection: selection,
  });
  expect(JSON.stringify(attempts)).not.toContain(extras.operationObjective);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(0);
});

test("repair of a misplaced selector carries the valid file and working directory into the next model call", async () => {
  const f = await createControlsEvidenceFixture();
  const optionalRangeReader = { ...reader, selectionControlIds: ["path"], controls: { ...reader.controls, required: ["path"] } };
  const located = { capabilities: [optionalRangeReader], includeWorkingDirectory: true };
  const locatedFormat = createExecutionAgentDecisionFormat(located);
  const chosen = { action: "invoke_capability", capabilityId: reader.capabilityId,
    workingDirectory: "project/docs", selectionControls: { path: "selected.txt" } };
  const misplaced = { ...chosen, start_line: 10 };
  const corrected = { ...chosen, selectionControls: { ...chosen.selectionControls, start_line: 10 } };
  f.invoke.mockResolvedValueOnce({ text: wire(misplaced), meta: {} })
    .mockResolvedValueOnce({ text: wire({ ...misplaced, workingDirectory: "../outside" }), meta: {} })
    .mockResolvedValueOnce({ text: wire(corrected), meta: {} });

  const result = await invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", format: locatedFormat,
    messages: [{ role: "user", content: "Inspect the requested lines." }],
    timeoutReason: "decision timeout", invalidOutputReason: "invalid decision",
    parse: text => parseStableExecutionAgentDecisionOutput(text, located, locatedFormat),
    resolveRepairFormat: resolveExecutionDecisionRepairFormat,
  });
  expect(result).toMatchObject(corrected);
  const attempts = f.invoke.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  const references = attempts.map(batch => batch.filter(m => m.content?.includes("runtime_execution_decision_repair_reference_v1")));
  expect(references.map(refs => refs.length)).toEqual([0, 1, 0]);
  expect(JSON.parse(references[1]![0]!.content!)).toMatchObject({
    unexpectedFields: ["start_line"], previousSelection: chosen,
  });
  expect(attempts[1]!.some(m => m.role === "system" && m.content?.includes("decision.start_line")
    && m.content.includes("decision.selectionControls"))).toBe(true);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(0);
});

test("a capability named without its action is rejected, and the decision its repair form asks for is accepted", async () => {
  const f = await createControlsEvidenceFixture();
  const { action: _action, ...unlabelled } = selection;
  f.invoke.mockResolvedValueOnce({ text: JSON.stringify(unlabelled), meta: {} })
    .mockResolvedValueOnce({ text: wire(selection), meta: {} });
  const result = await invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", format,
    messages: [{ role: "user", content: "Inspect the existing file." }],
    timeoutReason: "decision timeout", invalidOutputReason: "invalid decision",
    parse: text => parseStableExecutionAgentDecisionOutput(text, contract, format),
    resolveRepairFormat: resolveExecutionDecisionRepairFormat,
  });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  // The repair form is the named capability's whole variant, so a decision that fills it is one the parser accepts.
  const [repairForm] = (f.invoke.mock.calls[1]![0].format as ModelGatewayJsonSchemaFormat).enforceableSubsets!;
  const offered = (repairForm as { properties: { decision: { properties: Record<string, { enum?: string[] }>; required: string[] } } }).properties.decision;
  expect(offered.properties.capabilityId!.enum).toEqual([reader.capabilityId]);
  expect(offered.required).toEqual(expect.arrayContaining(["action", "capabilityId", "selectionControls"]));
  expect(result).toMatchObject(selection);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(0);
});

test.each([
  { ...selection, ...extras, selectionControls: { start_line: 25 } },
  { ...selection, ...extras, capabilityId: "unavailable" },
  { ...selection, ...extras, selectionControls: { path: "p".repeat(3000), start_line: 25 } },
])("omits unusable or oversized repair evidence", decision => {
  const rejected = parseExecutionAgentDecisionOutput(wire(decision), contract);
  expect(rejected.ok).toBe(false);
  expect(rejected).not.toHaveProperty("repairReference");
});
