import { afterEach, beforeEach, expect, test } from "vitest";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createExecutionAgentDecisionFormat, parseExecutionAgentDecisionOutput } from "../steps/execution-agent/index.js";
import { ownsExecutionDecisionControls } from "../steps/execution-agent/capability-controls-partition.js";
import { EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH } from "../steps/execution-agent/capability-invocation-contract.js";
import { refineExecutionCapabilityInvocations } from "../steps/execution-agent/refinement.js";
import { createWorkerDecisionFormat } from "../steps/worker-decision/format.js";
import { parseWorkerDecisionOutput } from "../steps/worker-decision/parser.js";
import {
  createObservationControlsFixture, observationCapsule, observationDescriptor, observationDecision,
  observationRefinementCall, observedRange,
} from "./support/execution-observation-controls-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function propertySchemas(value: unknown, property: string): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap((entry) => propertySchemas(entry, property));
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const properties = record.properties as Record<string, unknown> | undefined;
  const direct = properties?.[property];
  return [
    ...(direct && typeof direct === "object" ? [direct as Record<string, unknown>] : []),
    ...Object.values(record).flatMap((entry) => propertySchemas(entry, property)),
  ];
}

const parse = (decision: unknown, descriptor = observationDescriptor) =>
  parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), {
    capabilities: [descriptor], maxBatchCapabilityExecutions: 4,
  });

test("EA exposes complete observation controls while the same frozen SUPER descriptor retains its split", () => {
  const original = JSON.stringify(observationDescriptor);
  const options = { capabilities: [observationDescriptor], maxBatchCapabilityExecutions: 4 };
  const ea = createExecutionAgentDecisionFormat(options);
  const worker = createWorkerDecisionFormat(options);
  for (const schema of propertySchemas(ea.schema, "selectionControls")) {
    expect(Object.keys(schema.properties as object).sort()).toEqual(["end_line", "locator", "path", "start_line"]);
    expect(schema.required).toEqual(["path", "start_line", "end_line", "locator"]);
  }
  expect(propertySchemas(ea.schema, "selectionControls").length).toBeGreaterThan(0);
  expect(propertySchemas(ea.schema, "controlsEvidenceExecutionIds")).toEqual([]);
  expect(propertySchemas(ea.schema, "operationObjective")).toEqual([]);
  for (const schema of propertySchemas(worker.schema, "selectionControls")) {
    expect(Object.keys(schema.properties as object)).toEqual(["path"]);
  }
  const pending = { capabilityId: observationDescriptor.capabilityId, intent: "Inspect the next window.",
    operationObjective: "Read lines 241 through 480 from the selected stylesheet.",
    selectionControls: { path: "project/styles.css" } };
  const refined = createWorkerDecisionFormat({ ...options, pendingCapabilitySelection: pending });
  expect(propertySchemas(refined.schema, "controls")).toEqual([expect.objectContaining({
    properties: expect.objectContaining({ start_line: expect.any(Object), end_line: expect.any(Object) }),
  })]);
  const workerParsed = parseWorkerDecisionOutput(JSON.stringify({ decision: {
    action: "invoke_capability", controls: { start_line: 241, end_line: 480 },
  } }), undefined, { availableCapabilities: [observationDescriptor], decisionPhase: "capability_execution",
    pendingCapabilitySelection: pending, maxBatchCapabilityExecutions: 4 });
  expect(workerParsed).toMatchObject({ ok: true, decision: {
    controls: { path: "project/styles.css", start_line: 241, end_line: 480 },
  } });
  expect(JSON.stringify(observationDescriptor)).toBe(original);
  expect(observationDescriptor.selectionControlIds).toEqual(["path"]);
});

test("EA materializes an explicit range and deliberately omits null optional controls", () => {
  expect(parse(observationDecision(observedRange(241, 480)))).toMatchObject({ ok: true, decision: {
    controls: { path: "project/styles.css", start_line: 241, end_line: 480 },
    selectionControls: { path: "project/styles.css", start_line: 241, end_line: 480 },
  } });
  const result = parse(observationDecision({ path: "project/styles.css", start_line: null, end_line: null, locator: null }));
  expect(result).toMatchObject({ ok: true, decision: {
    selectionControls: { path: "project/styles.css" }, controls: { path: "project/styles.css" },
  } });
  if (!result.ok || result.decision.action !== "invoke_capability") throw new Error("expected_observation");
  expect(result.decision.controls).not.toHaveProperty("start_line");
  expect(result.decision.controls).not.toHaveProperty("locator");
  expect(result.decision).not.toHaveProperty("controlsEvidenceExecutionIds");
});

test.each([
  { path: null, start_line: 241 },
  { path: "project/styles.css", start_line: 0 },
  { path: "project/styles.css", end_line: 10001 },
  { path: "project/styles.css", start_line: 1.5 },
  { path: "project/styles.css", locator: "" },
  { path: "project/styles.css", unknown: true },
])("invalid observation controls are rejected before refinement: %j", (controls) => {
  expect(parse(observationDecision(controls))).toMatchObject({ ok: false });
});

test("only unused null observations and inactive null objectives are equivalent to omission", () => {
  const base = observationDecision(observedRange(10, 12));
  expect(parse({ ...base, operationObjective: null })).toEqual(parse(base));
  expect(parse({ ...base, operationObjective: "Read only the range requested." }).ok).toBe(false);
  expect(parse(observationDecision({ ...base.selectionControls, extra: null }))).toEqual(parse(base));
  expect(parse(observationDecision({ extra: null })).ok).toBe(false);
  const mutator = { ...observationDescriptor, effect: "mutation" as const, requiresPayloadAuthoringObjective: true as const };
  const change = { ...observationDecision({ path: "project/styles.css" }),
    operationObjective: "Apply the change.", controlsEvidenceExecutionIds: [] };
  expect(parse(change, mutator).ok).toBe(true);
  expect(parse({ ...change, operationObjective: null }, mutator).ok).toBe(false);
  expect(parse({ ...change, selectionControls: { ...change.selectionControls, extra: null } }, mutator).ok).toBe(false);
});

test("a field misspelled at decision scope gets the offered controls without accepting a broader read", () => {
  const result = parse({ ...observationDecision({ path: "project/styles.css" }), startLine: 10 });
  expect(result).toMatchObject({ ok: false, issues: [expect.objectContaining({
    path: "decision", message: expect.stringContaining("startLine"),
  })] });
  if (result.ok) throw new Error("expected_rejection");
  expect(result.issues[0]!.message).toContain("start_line");
});

test("an empty control name with a value produces repair guidance before any read", () => {
  const rejected = parse(observationDecision({ path: "project/styles.css", "": 10 }));
  expect(rejected).toMatchObject({ ok: false, issues: [expect.objectContaining({
    code: "execution_agent_capability_controls_unknown", path: "decision.selectionControls",
    message: expect.stringContaining('""'),
  })] });
  if (rejected.ok) throw new Error("expected_rejection");
  expect(rejected.issues[0]!.message).toContain("start_line");
});

test("a malformed field list stays out of repair instructions", () => {
  const longName = "x".repeat(2049);
  for (const decision of [
    { ...observationDecision({ path: "project/styles.css" }), [longName]: 1 },
    observationDecision({ path: "project/styles.css", [longName]: 1 }),
    { ...observationDecision({ path: "project/styles.css" }),
      ...Object.fromEntries(Array.from({ length: 1000 }, (_, index) => ["extra" + index, 1])) },
  ]) {
    const result = parse(decision);
    if (result.ok) throw new Error("expected_rejection");
    expect(JSON.stringify(result.issues).length).toBeLessThan(512);
    expect(result.repairReference).toBeUndefined();
  }
});

test("a batch-level selector can belong only to an entry that offers it", () => {
  const other: CapabilityDescriptor = {
    ...observationDescriptor, capabilityId: "source.other", selectionControlIds: ["key"],
    controls: { type: "object", additionalProperties: false, properties: { key: { type: "string", minLength: 1, maxLength: 50 } }, required: ["key"] },
  };
  const batch = { action: "invoke_capabilities", invocations: [
    { capabilityId: other.capabilityId, selectionControls: { key: "a" } },
    { capabilityId: observationDescriptor.capabilityId, selectionControls: { path: "project/styles.css" } },
  ], start_line: 10 };
  const result = parseExecutionAgentDecisionOutput(JSON.stringify({ decision: batch }), {
    capabilities: [other, observationDescriptor], maxBatchCapabilityExecutions: 2,
  });
  if (result.ok) throw new Error("expected_rejection");
  const correction = result.issues.find(issue => issue.path === "decision.start_line");
  expect(correction?.message).toContain("decision.invocations.1.selectionControls");
  expect(correction?.message).not.toContain("decision.invocations.0.selectionControls");
});

test.each([
  { effect: "mutation" as const, requiresPayloadAuthoringObjective: true as const },
  { effect: "mixed" as const, requiresPayloadAuthoringObjective: true as const },
  { effect: "observation" as const, requiresPayloadAuthoringObjective: true as const },
])("payload contracts retain their controls/evidence stage: %j", (override) => {
  const descriptor: CapabilityDescriptor = { ...observationDescriptor, ...override };
  const format = createExecutionAgentDecisionFormat({ capabilities: [descriptor] });
  expect(propertySchemas(format.schema, "selectionControls")).toEqual([expect.objectContaining({
    properties: { path: expect.any(Object) },
  })]);
  expect(propertySchemas(format.schema, "controlsEvidenceExecutionIds")).toHaveLength(1);
  expect(propertySchemas(format.schema, "operationObjective")).toHaveLength(1);
  const decision = { ...observationDecision({ path: "project/styles.css" }),
    operationObjective: "Complete the selected operation.", controlsEvidenceExecutionIds: [] };
  expect(parse(decision, descriptor)).toMatchObject({ ok: true });
  expect(parse({ ...decision, selectionControls: observedRange(241, 480) }, descriptor)).toMatchObject({ ok: false });
});

test.each([{ start_line: 1 }, { path: "other.css" }, { locator: "reset" }])(
  "ordinary observation has no second control author even if its reply would replace arguments: %j", async (refinementControls) => {
    const fixture = createObservationControlsFixture({ guidance: "Use the selected source window.", refinementControls });
    const parsed = parse(observationDecision(observedRange(241, 480)));
    if (!parsed.ok || parsed.decision.action !== "invoke_capability") throw new Error("expected_observation");
    await expect(refineExecutionCapabilityInvocations(fixture.request, {
      ...await observationRefinementCall(), capabilities: [observationDescriptor], eligibleSessionArtifactPaths: [],
      steeringSnapshot: fixture.steering.snapshot(), invocations: [parsed.decision],
    })).resolves.toMatchObject({ disposition: "execute", invocations: [{
      controls: { path: "project/styles.css", start_line: 241, end_line: 480 },
    }] });
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.invoke).not.toHaveBeenCalled();
  },
);

test("only unselected free text beyond the operation objective belongs in refinement", () => {
  const text = { type: "string", minLength: 1 } as const;
  const bounded = { ...text, maxLength: EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH };
  const descriptor: CapabilityDescriptor = {
    capabilityId: "example.lookup", summary: "Look up a value.", catalogGroups: ["example"],
    controls: { type: "object", additionalProperties: false, properties: { key: text }, required: ["key"] },
  };
  const owns = (key: CapabilityDescriptor["controls"]["properties"][string]) =>
    ownsExecutionDecisionControls({ ...descriptor, controls: { ...descriptor.controls, properties: { key } } });
  expect(owns(bounded)).toBe(true);
  expect(owns({ ...bounded, maxLength: bounded.maxLength + 1 })).toBe(false);
  expect(owns(text)).toBe(false);
  expect(owns({ type: "string", enum: ["first", "next"] })).toBe(true);
  expect(owns({ type: "array", items: text, minItems: 1, maxItems: 2 })).toBe(false);
  expect(ownsExecutionDecisionControls({ ...descriptor, selectionControlIds: ["key"] })).toBe(true);
  expect(ownsExecutionDecisionControls({ ...descriptor, preparedPayloadSource: true })).toBe(true);
});

test("EA refines just the large input in a mixed batch and preserves the selected window", async () => {
  const large: CapabilityDescriptor = {
    capabilityId: "example.submit", summary: "Submit a document.", catalogGroups: ["example"],
    controls: { type: "object", additionalProperties: false,
      properties: { document: { type: "string", minLength: 1, maxLength: 16_384 } }, required: ["document"] },
  };
  const capabilities = [observationDescriptor, large];
  const document = "a".repeat(12_000);
  const guidance = "LONG_INPUT_GUIDANCE";
  const fixture = createObservationControlsFixture({ additionalDescriptors: [large],
    guidanceByCapability: { [large.capabilityId]: guidance }, refinementControls: { document } });
  const parsed = parseExecutionAgentDecisionOutput(JSON.stringify({ decision: {
    action: "invoke_capabilities", invocations: [
      { capabilityId: observationDescriptor.capabilityId, selectionControls: observedRange(241, 480) },
      { capabilityId: large.capabilityId, operationObjective: "Submit the document.", controlsEvidenceExecutionIds: [] },
    ],
  } }), { capabilities, maxBatchCapabilityExecutions: 4 });
  if (!parsed.ok || parsed.decision.action !== "invoke_capabilities") throw new Error("expected_capability_batch");
  const result = await refineExecutionCapabilityInvocations(fixture.request, {
    ...await observationRefinementCall(), capabilities, eligibleSessionArtifactPaths: [],
    steeringSnapshot: fixture.steering.snapshot(), invocations: parsed.decision.invocations,
  });
  expect(result.invocations).toMatchObject([
    { controls: { path: "project/styles.css", start_line: 241, end_line: 480 } },
    { capabilityId: large.capabilityId, controls: { document } },
  ]);
  expect(fixture.calls.map(call => call.step)).toEqual(["capability.controls"]);
  const messages = fixture.calls[0]!.messages;
  expect(JSON.stringify(messages)).toContain(guidance);
  const assignment = observationCapsule(messages, "runtime_execution_capability_refinement_v1");
  expect(assignment?.selectedCapabilityAffordances).toEqual([
    { capabilityId: large.capabilityId, summary: large.summary },
  ]);
  expect(assignment?.invocations)
    .toEqual([expect.objectContaining({ slot: "invocation_2", capabilityId: large.capabilityId })]);
});

test("EA passes each pending operation description once without merging calls or exposing other tools", async () => {
  const draft: CapabilityDescriptor = {
    capabilityId: "example.draft", summary: "Draft a document using the current template.", catalogGroups: ["example"],
    controls: { type: "object", additionalProperties: false,
      properties: { document: { type: "string", minLength: 1 } }, required: ["document"] },
  };
  const review = { ...draft, capabilityId: "example.review", summary: "Review a document in the selected workspace." };
  const unused = { ...draft, capabilityId: "example.publish", summary: "Publish the final draft." };
  const capabilities = [unused, review, draft];
  const fixture = createObservationControlsFixture({
    additionalDescriptors: capabilities, refinementControls: { document: "text" },
  });
  const invocations = [draft, review, draft].map(({ capabilityId }, index) => ({
    capabilityId, operationObjective: `Process document ${index + 1}.`, controlsEvidenceExecutionIds: [],
  }));
  const result = await refineExecutionCapabilityInvocations(fixture.request, {
    ...await observationRefinementCall(), capabilities, eligibleSessionArtifactPaths: [],
    steeringSnapshot: fixture.steering.snapshot(), invocations,
  });
  expect(fixture.calls.map(call => call.step)).toEqual(["capability.controls"]);
  const messages = fixture.calls[0]!.messages;
  const assignment = observationCapsule(messages, "runtime_execution_capability_refinement_v1");
  expect(assignment?.selectedCapabilityAffordances).toEqual([
    { capabilityId: draft.capabilityId, summary: draft.summary },
    { capabilityId: review.capabilityId, summary: review.summary },
  ]);
  expect(assignment?.invocations).toMatchObject(invocations);
  expect(result.invocations.map(call => call.capabilityId)).toEqual(invocations.map(call => call.capabilityId));
  const input = JSON.stringify(messages);
  expect(input.split(draft.summary)).toHaveLength(2);
  expect(input).not.toContain(unused.summary);
  expect(input).not.toContain(unused.capabilityId);
});

test.each(["observation", "mutation", "mixed"] as const)("a read and independent %s keep separate control and payload ownership", async effect => {
  const payloadDescriptor: CapabilityDescriptor = { ...observationDescriptor, capabilityId: "source.extract_payload", effect,
    requiresPayloadAuthoringObjective: true };
  const fixture = createObservationControlsFixture({ additionalDescriptors: [payloadDescriptor],
    guidance: "Ordinary observations choose their own complete window.",
    guidanceByCapability: { [payloadDescriptor.capabilityId]: "Materialize the selected payload operation." },
    refinementControls: { start_line: 481, end_line: 720 } });
  const parsed = parseExecutionAgentDecisionOutput(JSON.stringify({ decision: {
    action: "invoke_capabilities", invocations: [
      { capabilityId: observationDescriptor.capabilityId,
        selectionControls: observedRange(241, 480) },
      { capabilityId: payloadDescriptor.capabilityId,
        operationObjective: "Extract the following source window into the requested payload.",
        controlsEvidenceExecutionIds: [], selectionControls: { path: "project/other.css" } },
    ],
  } }), { capabilities: [observationDescriptor, payloadDescriptor], maxBatchCapabilityExecutions: 4 });
  if (!parsed.ok || parsed.decision.action !== "invoke_capabilities") throw new Error("expected_capability_batch");
  const result = await refineExecutionCapabilityInvocations(fixture.request, {
    ...await observationRefinementCall(), capabilities: [observationDescriptor, payloadDescriptor],
    eligibleSessionArtifactPaths: [], steeringSnapshot: fixture.steering.snapshot(), invocations: parsed.decision.invocations,
  });
  expect(result.invocations).toMatchObject([
    { capabilityId: observationDescriptor.capabilityId,
      controls: { path: "project/styles.css", start_line: 241, end_line: 480 } },
    { capabilityId: payloadDescriptor.capabilityId,
      controls: { path: "project/other.css", start_line: 481, end_line: 720 },
      authoringObjective: "Extract the following source window into the requested payload." },
  ]);
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0]!.step).toBe("capability.controls");
  const assignment = observationCapsule(fixture.calls[0]!.messages, "runtime_execution_capability_refinement_v1");
  expect(assignment?.invocations).toEqual([expect.objectContaining({
    slot: "invocation_2", capabilityId: payloadDescriptor.capabilityId,
  })]);
  expect(fixture.execute).not.toHaveBeenCalled();
});
