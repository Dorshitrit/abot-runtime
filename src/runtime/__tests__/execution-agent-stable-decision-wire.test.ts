import { describe, expect, test } from "vitest";
import type { ExecutionAgentDecisionContractOptions } from "../steps/execution-agent/contracts.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { createStableExecutionAgentDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { stableFormatOptions, stableReadCapability, stableWriteCapability } from "./support/stable-decision-fixture.js";
import { observationDescriptor } from "./support/execution-observation-controls-fixture.js";

const optionalWorkPlan = { workPlan: null };
const liveContract: ExecutionAgentDecisionContractOptions = {
  capabilities: [stableReadCapability, stableWriteCapability], allowToolSearch: true,
  maxBatchCapabilityExecutions: 2,
  eligibleControlsEvidenceExecutionIds: ["execution-one"], allowUserInteraction: true,
};
const read = { action: "invoke_capability", capabilityId: "read_file", selectionControls: { path: "note.txt" } };
const write = { action: "invoke_capability", capabilityId: "write_file", selectionControls: { path: "note.txt" },
  operationObjective: "Write the requested content.", controlsEvidenceExecutionIds: ["execution-one"] };

function parse(decision: object, contract: ExecutionAgentDecisionContractOptions = liveContract) {
  const format = createStableExecutionAgentDecisionFormat({ ...stableFormatOptions,
  });
  return parseStableExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract, format);
}

describe("stable EA wire keeps exact live acceptance", () => {
  const format = createStableExecutionAgentDecisionFormat(stableFormatOptions);
  const wire = (value: unknown, contract = liveContract) =>
    parseStableExecutionAgentDecisionOutput(JSON.stringify(value), contract, format);

  test("a flat, quoted or twice-wrapped explicit decision keeps its selected tool and arguments", () => {
    const accepted = wire({ decision: write });
    expect(accepted.ok).toBe(true);
    for (const value of [write, { decision: JSON.stringify(write) }, { decision: { decision: write } }]) {
      expect(wire(value)).toEqual(accepted);
    }
  });

  test("a tool name alone, competing decisions and extra envelope fields still require repair", () => {
    const { action: _action, ...implicitWrite } = write;
    for (const value of [implicitWrite, { decision: implicitWrite }, { decision: { decision: implicitWrite } },
      { ...write, decision: read }, { decision: { ...write, decision: read } },
      { decision: { decision: write }, selectionControls: { path: "different.txt" } },
      { decision: { decision: { decision: write } } }]) {
      expect(wire(value).ok).toBe(false);
    }
  });

  test("only structured decision fields decode JSON text, including per-invocation controls", () => {
    const path = '{"keep":"as text"}';
    const objective = '["not a list"]';
    const decision = { ...write, operationObjective: objective, selectionControls: { path } };
    const accepted = wire({ decision });
    expect(accepted.ok).toBe(true);
    expect(wire({ ...decision, selectionControls: JSON.stringify({ path }),
      controlsEvidenceExecutionIds: JSON.stringify(write.controlsEvidenceExecutionIds), workPlan: "null", interaction: "null" }))
      .toEqual(accepted);

    const invocation = { capabilityId: "read_file", selectionControls: { path } };
    const batch = { action: "invoke_capabilities", invocations: [invocation, invocation] };
    const expectedBatch = wire({ decision: batch });
    expect(expectedBatch.ok).toBe(true);
    expect(wire({ ...batch, invocations: JSON.stringify([
      { ...invocation, selectionControls: JSON.stringify({ path }) }, invocation,
    ]) })).toEqual(expectedBatch);

    const located = { ...liveContract, includeWorkingDirectory: true };
    expect(wire({ ...read, workingDirectory: "null" }, located))
      .toMatchObject({ ok: true, decision: { workingDirectory: "null" } });
  });

  test("normalizing a decision never loses a filter or bypasses scope, evidence or a required objective", () => {
    for (const value of [
      { ...read, selectionControls: '{"path":"note.txt","lineTypo":3}' },
      { ...read, selectionControls: "[]", lineTypo: 3 },
      { ...read, selectionControls: "{broken" },
      { ...write, unknownSelector: 3 },
      { ...write, controlsEvidenceExecutionIds: '["foreign-execution"]' },
      { ...write, operationObjective: null },
    ]) expect(wire(value).ok).toBe(false);
    expect(wire(write, { ...liveContract, capabilities: [] }).ok).toBe(false);
  });

  test("duplicate names or unrepresentable bounds cannot select a different action or widen a read", () => {
    const localContract = { ...liveContract, capabilities: [observationDescriptor] };
    const localFormat = createStableExecutionAgentDecisionFormat({ ...stableFormatOptions, capabilities: [observationDescriptor] });
    const prefix = '{"action":"invoke_capability","capabilityId":"source.observe_window","selectionControls":';
    const parseText = (text: string) => parseStableExecutionAgentDecisionOutput(text, localContract, localFormat);
    expect(parseText(prefix + '{"path":"note","end_line":4}}')).toMatchObject({
      ok: true, decision: { selectionControls: { path: "note", end_line: 4 } },
    });
    for (const invalid of [
      '{"path":"note","end_line":4,"end_line":null}',
      '{"path":"note","end_line":1e400}',
    ]) {
      const flat = prefix + invalid + "}";
      for (const raw of [flat, '{"decision":' + flat + "}", JSON.stringify({ decision: flat }),
        prefix + JSON.stringify(invalid) + "}"]) {
        expect(parseText(raw).ok).toBe(false);
      }
    }
    for (const text of ['{"action":"blocked","action":"respond"}',
      '{"decision":{"action":"blocked"},"decision":{"action":"respond"}}']) {
      expect(parseText(text).ok).toBe(false);
      expect(parseText(JSON.stringify({ decision: text })).ok).toBe(false);
    }
  });

  test.each([read, write])("normalizes only declared null absence slots for $capabilityId", (decision) => {
    expect(parse({ ...decision, ...optionalWorkPlan, workingDirectory: null, interaction: null }))
      .toEqual(parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), liveContract));
  });

  test("retains the meaning of null when a working-directory selection is required", () => {
    const contract = { ...liveContract, includeWorkingDirectory: true };
    const decision = { ...read, workingDirectory: null };
    expect(parse({ ...decision, ...optionalWorkPlan, interaction: null }, contract))
      .toEqual(parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract));
    expect(parse({ ...read, ...optionalWorkPlan, workingDirectory: "another-project", interaction: null })).toMatchObject({ ok: false });
  });

  test.each(["acknowledgement", "title"] as const)("requires non-null %s exactly when live contract requests it", (field) => {
    const contract = { ...liveContract, [field === "title" ? "includeTitle" : "includeAcknowledgement"]: true };
    expect(parse({ action: "respond", ...optionalWorkPlan }, contract)).toMatchObject({ ok: false });
    expect(parse({ action: "respond", ...optionalWorkPlan, [field]: "Valid title" }, contract)).toMatchObject({ ok: true });
    expect(parse({ action: "respond", ...optionalWorkPlan, [field]: "Forbidden extra" })).toMatchObject({ ok: false });
  });

  test.each([
    { ...write, controlsEvidenceExecutionIds: ["foreign-execution"] },
    { ...write, controlsEvidenceExecutionIds: ["execution-one", "execution-one"] },
    { ...write, controlsEvidenceExecutionIds: ["execution-one", "another-execution"] },
    { ...read, capabilityId: "unoffered-capability" },
  ])("rejects unavailable or invalid live capability evidence %#", (decision) => {
    expect(parse({ ...decision, ...optionalWorkPlan, workingDirectory: null, interaction: null })).toMatchObject({ ok: false });
  });

  test("retains closed scope and exhausted budget rejection", () => {
    const decision = { ...read, ...optionalWorkPlan, workingDirectory: null, interaction: null };
    expect(parse(decision, { ...liveContract, capabilities: [] })).toMatchObject({ ok: false });
    expect(parse(decision, { ...liveContract, capabilities: [], maxBatchCapabilityExecutions: 0 })).toMatchObject({ ok: false });
    const invocation = { capabilityId: "read_file", selectionControls: { path: "note.txt" } };
    expect(parse({ action: "invoke_capabilities", invocations: [invocation, invocation], ...optionalWorkPlan, workingDirectory: null, interaction: null },
      { ...liveContract, maxBatchCapabilityExecutions: 1 })).toMatchObject({ ok: false });
  });

  test.each([
    { action: "recall_memory", query: "Remembered preference" },
    { action: "invoke_planner", objective: "Plan requested work" },
    { action: "invoke_auditor", criterionIds: ["criterion"] },
    { action: "open_capability_scope", catalogGroupIds: ["read"] },
    { action: "extend_capability_scope", catalogGroupIds: ["read"] },
  ])("rejects dynamically unavailable $action", (decision) => {
    expect(parse({ ...decision, ...optionalWorkPlan, interaction: null })).toMatchObject({ ok: false });
  });

  test("keeps direct response and memory-authoring gates", () => {
    const decision = { action: "respond", response: "Complete answer", ...optionalWorkPlan };
    expect(parse(decision)).toMatchObject({ ok: false });
    expect(parse(decision, { ...liveContract, directResponseMaxLength: 32 })).toMatchObject({ ok: true, decision: { response: "Complete answer" } });
    expect(parse({ ...decision, memoryCandidates: [] }, { ...liveContract, directResponseMaxLength: 32 })).toMatchObject({ ok: false });
    expect(parse({ ...decision, response: "x".repeat(33) }, { ...liveContract, directResponseMaxLength: 32 })).toMatchObject({ ok: false });
  });

  test("checks exact work-plan identities after wire normalization", () => {
    const workPlan = { mode: "adopt", sourceResultRef: "plan-current", itemUpdates: [{ itemId: "item-current", status: "pending" }] };
    const decision = { ...read, ...optionalWorkPlan, workingDirectory: null, interaction: null, workPlan };
    const contract = { ...liveContract, workPlan: { sources: [{ sourceResultRef: "plan-current", itemIds: ["item-current"] }] } };
    expect(parse(decision, contract)).toMatchObject({ ok: true });
    expect(parse({ ...decision, workPlan: { ...workPlan, sourceResultRef: "plan-stale" } }, contract)).toMatchObject({ ok: false });
    expect(parse({ ...decision, workPlan: { ...workPlan, itemUpdates: [{ itemId: "foreign-item", status: "done" }] } }, contract)).toMatchObject({ ok: false });
    expect(parse(decision)).toMatchObject({ ok: false });
  });

  test.each([null, "non-null"])("never erases unknown fields with value %s", (value) => {
    expect(parse({ action: "respond", ...optionalWorkPlan, unknown: value })).toMatchObject({ ok: false });
    expect(parse({ action: "respond", ...optionalWorkPlan, workingDirectory: value })).toMatchObject({ ok: false });
  });

  test("only recognizes null slots actually declared by the action format", () => {
    const noPlanFormat = createStableExecutionAgentDecisionFormat({ ...stableFormatOptions, allowWorkPlan: false });
    expect(parseStableExecutionAgentDecisionOutput(JSON.stringify({ decision: { action: "respond", workPlan: null } }), liveContract, noPlanFormat)).toMatchObject({ ok: false });
  });
});
