import { expect, test } from "vitest";
import { projectAnthropicFormat } from "../../model-gateway/structured-output/projection.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { invokeStructuredModelStep } from "../model/invoke-structured-step.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { createExecutionAgentDecisionFormat, parseExecutionAgentDecisionOutput } from "../steps/execution-agent/index.js";
import { resolveExecutionDecisionRepairFormat } from "../steps/execution-agent/decision-repair-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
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

test("an unreadable decision can be repaired in a single complete provider response", async () => {
  const f = await createControlsEvidenceFixture();
  const offered = { ...contract, maxBatchCapabilityExecutions: 2 };
  const initial = createExecutionAgentDecisionFormat(offered);
  const rejected = JSON.stringify({ decision: '{"action":"invoke_capability","capabilityId":"' });
  f.invoke.mockResolvedValueOnce({ text: rejected, meta: {} })
    .mockResolvedValueOnce({ text: wire(selection), meta: {} });
  const result = await invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", format: initial,
    messages: [{ role: "user", content: "Inspect the selected range." }],
    timeoutReason: "decision timeout", invalidOutputReason: "invalid decision",
    parse: (text, _signal, repair) => parseExecutionAgentDecisionOutput(text, offered, repair === "json_schema_violation"),
    resolveRepairFormat: resolveExecutionDecisionRepairFormat,
  });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const attempt = f.invoke.mock.calls[1]![0].format as ModelGatewayJsonSchemaFormat;
  const projected = projectAnthropicFormat(attempt);
  if (projected.transport !== "json_output") throw new Error("expected a projected repair");
  expect(projected.subsetIndex).toBe(0);
  expect(validateJsonSchemaValue(projected.schema, { decision: selection })).toBeUndefined();
  expect(validateJsonSchemaValue(projected.schema, { decision: {
    action: selection.action, capabilityId: reader.capabilityId,
  } })).toBeDefined();
  expect(projectAnthropicFormat(attempt, { isRefusedResponseSchema: schema =>
    JSON.stringify(schema) === JSON.stringify(projected.schema),
  })).toMatchObject({ transport: "json_output", subsetIndex: 1 });
  expect(result).toMatchObject(selection);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(0);
});

test.each(["stable", "standard"])("%s batch repair restores order only on the repair attempt", mode => {
  const offered = { ...contract, maxBatchCapabilityExecutions: 2 };
  const stable = projectStableExecutionDecisionFormat(offered, offered.capabilities);
  const parse = (invocations: unknown, repair = true) => {
    const text = wire({ action: "invoke_capabilities", invocations });
    return mode === "stable" ? parseStableExecutionAgentDecisionOutput(text, offered, stable, repair)
      : parseExecutionAgentDecisionOutput(text, offered, repair);
  };
  const first = { capabilityId: reader.capabilityId, selectionControls: selection.selectionControls };
  const second = { ...first, selectionControls: { ...first.selectionControls, start_line: 50 } };
  const batch = { first, remaining: [second] };
  const canonical = parse([first, second], false);
  expect(canonical.ok).toBe(true);
  expect(parse(batch)).toEqual(canonical);
  expect(parse(batch, false).ok).toBe(false);
  expect(parse({ first, remaining: [] }).ok).toBe(false);
  expect(parse({ first, remaining: [second, first] }).ok).toBe(false);
  expect(parse({ ...batch, extra: first }).ok).toBe(false);
  expect(parse({ first, remaining: [{ ...second, capabilityId: "unknown" }] }).ok).toBe(false);
});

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

test("unused null fields do not spend a repair call or replace a required selection", async () => {
  const f = await createControlsEvidenceFixture();
  const proposed = { ...selection, invocations: null, decision_note: null };
  f.invoke.mockResolvedValueOnce({ text: wire(proposed), meta: {} });
  const accepted = await invokeStructuredModelStep({
    request: f.request, modelStep: "execution.decision", format,
    messages: [{ role: "user", content: "Inspect the selected range." }],
    timeoutReason: "decision timeout", invalidOutputReason: "invalid decision",
    parse: text => parseStableExecutionAgentDecisionOutput(text, contract, format),
  });
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(accepted).toMatchObject(selection);
  expect(accepted).not.toHaveProperty("invocations");
  expect(accepted).not.toHaveProperty("decision_note");
  expect(parseExecutionAgentDecisionOutput(wire({ ...proposed, selectionControls: null }), contract).ok).toBe(false);
});

test("only absent values disappear from the explanation of a rejected proposal", () => {
  for (const value of [false, 0, "", "null", [], {}, { path: "other.txt" }]) {
    const rejected = parseExecutionAgentDecisionOutput(wire({ ...selection, unused: null, constraint: value }), contract);
    if (rejected.ok) throw new Error("unexpected_selection");
    expect(JSON.parse(rejected.repairReference!)).toMatchObject({ unexpectedFields: ["constraint"] });
  }
});

test("a later null cannot hide a duplicate constraint or a competing decision", () => {
  const duplicate = wire({ ...selection, constraint: null }).replace('"constraint":null', '"constraint":1,"constraint":null');
  for (const text of [duplicate, wire({ ...selection, decision: null }), JSON.stringify({ decision: selection, extra: null })]) {
    expect(parseExecutionAgentDecisionOutput(text, contract).ok).toBe(false);
    expect(parseStableExecutionAgentDecisionOutput(text, contract, format).ok).toBe(false);
  }
});

test("unwrapping interaction must not turn an overflowing constraint into an absent field", () => {
  const options = { ...contract, allowUserInteraction: true };
  const text = wire({ ...selection, interaction: null, constraint: 1 }).replace('"constraint":1', '"constraint":1e400');
  expect(parseExecutionAgentDecisionOutput(text, options).ok).toBe(false);
  expect(parseStableExecutionAgentDecisionOutput(text, options, createExecutionAgentDecisionFormat(options)).ok).toBe(false);
});

test("repair exposes the previous valid selection once and still validates every proposed correction", async () => {
  const f = await createControlsEvidenceFixture();
  const invalid = { ...selection, ...extras, selectionControls: { path: 42, start_line: 25 } };
  f.invoke.mockResolvedValueOnce({ text: wire({ ...selection, ...extras, unused: null }), meta: {} })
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
