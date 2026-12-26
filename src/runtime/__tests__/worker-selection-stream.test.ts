import { expect, test, vi } from "vitest";
import { StreamArrayRepetition } from "../model/stream-array-repetition.js";
import type { WorkerCapabilityDescriptor } from "../orchestration/worker-capabilities/index.js";
import { workerSelectionStreamPolicy } from "../steps/worker-decision/selection-stream.js";

const capability: WorkerCapabilityDescriptor = {
  capabilityId: "sample.observe", summary: "Observe a source.", effect: "observation",
  controls: {
    type: "object", additionalProperties: false,
    properties: {
      resource: { type: "string", minLength: 1, maxLength: 100 },
      offset: { type: "integer", minimum: 0, maximum: 1000 },
    },
    required: ["resource"],
  },
  selectionControlIds: ["resource"], runtimePathControlIds: ["resource"],
};
const selection = {
  diagnostic: { decisionPhase: "capability_selection" },
  allowedActions: ["invoke_capabilities"],
  availableCapabilities: [capability],
} as const;
const item = {
  capabilityId: capability.capabilityId, intent: 'Check the source with "quoted" text } ] {.',
  operationObjective: "Read the first section of the selected source.",
  selectionControls: { resource: 'אבוט\\"{}' },
};
const copies = (entry: unknown, n = 8) => Array.from({ length: n }, () => entry);
const direct = (invocations: unknown[]) => JSON.stringify({ decision: { action: "invoke_capabilities", invocations } });

test.each([1, 7, 4096])("direct selections are compared as complete objects across %i-character chunks", size => {
  const notify = vi.fn();
  const detector = new StreamArrayRepetition(workerSelectionStreamPolicy(selection, "direct")!, notify);
  const reordered = { selectionControls: item.selectionControls, operationObjective: item.operationObjective,
    intent: item.intent, capabilityId: item.capabilityId };
  const prefix = direct([...copies(item, 7), reordered]).slice(0, -4);
  for (let i = 0; i < prefix.length; i += size) detector.accept(prefix.slice(i, i + size));
  expect(notify).not.toHaveBeenCalled();
  detector.accept("}");
  expect(notify).toHaveBeenCalledExactlyOnceWith(8, true);
});

test("different targets, objectives or intents and lookalike text outside the selected array pass", () => {
  const notify = vi.fn();
  const detector = new StreamArrayRepetition(workerSelectionStreamPolicy(selection, "fused")!, notify);
  const invocations = [
    ...Array.from({ length: 100 }, (_, i) => ({ ...item, selectionControls: { resource: String(i) } })),
    ...copies(item, 7), { ...item, intent: "Check a different section." }, ...copies(item, 7),
    { ...item, operationObjective: "Read the next section of the selected source." }, ...copies(item, 7),
  ];
  detector.accept(JSON.stringify({
    extra: { selection: { invocations: copies(item) } },
    decision: {
      assessment: { text: direct(copies(item)), invocations: copies(item) },
      selection: { action: "continue", invocations },
    },
  }));
  expect(notify).not.toHaveBeenCalled();
});

test("observe repeated intent without a bound target, then still detect a later bound loop", () => {
  const notify = vi.fn();
  const deferred = { ...capability, capabilityId: "sample.deferred", selectionControlIds: [] };
  const policy = workerSelectionStreamPolicy({ ...selection, availableCapabilities: [capability, deferred] }, "direct")!;
  const detector = new StreamArrayRepetition(policy, notify);
  const unbound = { capabilityId: deferred.capabilityId, intent: item.intent, operationObjective: item.operationObjective };
  detector.accept(direct([...copies(unbound, 94), ...copies(item)]));
  expect(notify.mock.calls).toEqual([[8, false], [8, true]]);
});

test("missing, invalid, unrecognized and partly deferred targets cannot abort a stream", () => {
  const partial = { ...capability, controls: { ...capability.controls, required: ["resource", "offset"] } };
  for (const descriptor of [capability, partial]) {
    const policy = workerSelectionStreamPolicy({ ...selection, availableCapabilities: [descriptor] }, "direct")!;
    expect(policy.hasBoundTarget({ ...item, selectionControls: {} })).toBe(false);
    expect(policy.hasBoundTarget({ ...item, selectionControls: { resource: " " } })).toBe(false);
    expect(policy.hasBoundTarget({ ...item, capabilityId: "unknown" })).toBe(false);
    expect(policy.hasBoundTarget(item)).toBe(descriptor === capability);
  }
});

test("single-only selection and controls refinement do not register observers", () => {
  expect(workerSelectionStreamPolicy({ ...selection, allowedActions: ["invoke_capability"] }, "direct")).toBeUndefined();
  expect(workerSelectionStreamPolicy({ ...selection, diagnostic: { decisionPhase: "capability_execution" } }, "direct")).toBeUndefined();
});
