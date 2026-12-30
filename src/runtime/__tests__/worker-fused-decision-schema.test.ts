import { afterAll, beforeAll, expect, test } from "vitest";
import { projectLlamaCppFormat } from "../../model-gateway/providers/llamacpp/schema-format.js";
import { projectOllamaFormat } from "../../model-gateway/structured-output.js";
import { appendTableRows } from "../capabilities/agent-tables/tool-contract.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createWorkerFusedDecisionFormat, parseWorkerFusedDecision } from "../steps/worker-decision/fused-decision-format.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { parseWorkerDecisionOutput } from "../steps/worker-decision/parser.js";
import { createSuperCompactionSourceFixture } from "./support/super-compaction-source.js";

const refs = ["capability-execution-1"];
const capabilities = Object.freeze(["example.observe", "example.observe.other"].map((capabilityId) => Object.freeze({
  capabilityId, summary: "Observe the assigned source.", effect: "observation" as const,
  catalogGroups: Object.freeze(["read"] as const),
  controls: { type: "object" as const, properties: {}, required: [], additionalProperties: false as const },
})));
let input: ReturnType<typeof buildWorkerDecisionInput>;
let schema: Record<string, unknown>;

beforeAll(async () => {
  configureDebugLogger({ enabled: false });
  const base = await createSuperCompactionSourceFixture("worker-fused-schema");
  input = buildWorkerDecisionInput(base.request, {
    call: base.call, requestToolResults: base.view,
    capabilitySource: {
      ledger: base.ledger, head: base.head,
      binding: Object.freeze({ requestId: base.request.requestId, ledger: base.ledger,
        callId: base.call.callId, invocationAttempt: base.call.activationCount, capabilities }),
    },
  });
  const format = createWorkerFusedDecisionFormat(input.format, refs);
  const wire = projectLlamaCppFormat(format) as { json_schema: { schema: Record<string, unknown> } };
  schema = wire.json_schema.schema;
  expect(projectOllamaFormat(format).format).toBeDefined();
});
afterAll(() => resetDebugLoggerConfig());

function envelope(remaining: string, selection: unknown) {
  return { decision: { assessment: {
    remaining, evidenceRefs: refs,
    established: "The requested tool supplied the source evidence.",
  }, selection } };
}

function expectAccepted(value: unknown, accepted: boolean) {
  expect(validateJsonSchemaValue(schema, value) === undefined).toBe(accepted);
  const result = parseWorkerFusedDecision(JSON.stringify(value), input, refs);
  expect(result.ok).toBe(accepted);
  return result.ok ? result.decision.selection : undefined;
}

// Exact remaining-field snippets from the three rejected 2026-11-23 smoke requests.
test.each([
  "No remaining tasks, the news has been fetched and can now be summarized.",
  "The next step is to summarize the top stories briefly, as per the user's original request.",
  "The results need to be processed to select suitable articles for addition to news.txt.",
])("provider schema rejects the recorded ready-result contradiction: %s", (remaining) => {
  expectAccepted(envelope(remaining, { action: "task_completed" }), false);
});

const observations = capabilities.map(({ capabilityId }) => ({
  capabilityId, intent: "Observe the missing range.",
}));

test("the Worker chooses progress while the runtime receives the original action and fields", () => {
  expect(expectAccepted(envelope("", { action: "task_completed" }), true)).toEqual({ action: "return_result" });
  const reason = "The required source is unavailable.";
  expect(expectAccepted(envelope("Unobservable.", { action: "blocked", reason }), true))
    .toEqual({ action: "return_failure", reason });
  expect(expectAccepted(envelope("Read more.", { action: "continue", ...observations[0] }), true))
    .toEqual({ action: "invoke_capability", ...observations[0] });
  expect(expectAccepted(envelope("Read both.", { action: "continue", invocations: observations }), true))
    .toEqual({ action: "invoke_capabilities", invocations: observations });
});

test("a mixed batch needs no read-only capability and preserves each target and payload assignment", async () => {
  const base = await createSuperCompactionSourceFixture("worker-fused-mixed-batch");
  const text = { type: "string" as const, minLength: 1, maxLength: 64 };
  const operations = Object.freeze([
    Object.freeze({
      capabilityId: "example.write", summary: "Write a target.", effect: "mutation" as const,
      catalogGroups: ["documents"], requiresPayloadAuthoringObjective: true as const,
      controls: {
        type: "object" as const, additionalProperties: false as const,
        properties: { target: text, mode: text }, required: ["target", "mode"],
      },
      selectionControlIds: ["target"],
    }),
    Object.freeze({
      capabilityId: "example.sync", summary: "Synchronize an independent source.", effect: "mixed" as const,
      catalogGroups: ["sources"], controls: capabilities[0]!.controls,
    }),
  ]);
  const options = {
    call: base.call, requestToolResults: base.view,
    capabilitySource: {
      ledger: base.ledger, head: base.head,
      binding: Object.freeze({ requestId: base.request.requestId, ledger: base.ledger,
        callId: base.call.callId, invocationAttempt: base.call.activationCount, capabilities: operations }),
    },
  };
  const selection = buildWorkerDecisionInput(base.request, options);
  const pending = [
    { capabilityId: "example.write", intent: "Create A.", selectionControls: { target: "A" }, authoringObjective: "Draft A." },
    { capabilityId: "example.sync", intent: "Sync B." },
  ];
  const choice = envelope("Create A and sync B.", { action: "continue", invocations: pending });
  const format = createWorkerFusedDecisionFormat(selection.format, refs);
  expect(validateJsonSchemaValue(format.schema, choice)).toBeUndefined();
  expect(parseWorkerFusedDecision(JSON.stringify(choice), selection, refs)).toMatchObject({
    ok: true, decision: { selection: { action: "invoke_capabilities", invocations: pending } },
  });

  const refinement = buildWorkerDecisionInput(base.request, {
    ...options,
    selectedCapabilityBatchExecution: { invocations: pending.map(item => ({ ...item, guidance: "" })) },
  });
  expect(refinement.pendingCapabilityBatchSelection).toEqual(pending);
  expect(refinement.maxBatchCapabilityExecutions).toBe(2);
  const controls = (first: Record<string, string>) => ({ decision: {
    action: "invoke_capabilities", invocations: { invocation_1: { controls: first }, invocation_2: { controls: {} } },
  } });
  const parse = (value: unknown) => parseWorkerDecisionOutput(JSON.stringify(value), undefined, {
    decisionPhase: "capability_execution", pendingCapabilityBatchSelection: refinement.pendingCapabilityBatchSelection,
    availableCapabilities: refinement.availableCapabilities, maxBatchCapabilityExecutions: refinement.maxBatchCapabilityExecutions,
    allowedActions: refinement.allowedActions,
  });
  expect(validateJsonSchemaValue(refinement.format.schema, controls({ mode: "create" }))).toBeUndefined();
  expect(parse(controls({ mode: "create" }))).toEqual({ ok: true, decision: {
    action: "invoke_capabilities", invocations: [
      { capabilityId: "example.write", intent: "Create A.", authoringObjective: "Draft A.", controls: { target: "A", mode: "create" } },
      { capabilityId: "example.sync", intent: "Sync B.", controls: {} },
    ],
  } });
  expect(parse(controls({ target: "C", mode: "create" })).ok).toBe(false);
});

test("a standalone selection is offered only as a single operation even beside a batchable peer with identical controls", async () => {
  const base = await createSuperCompactionSourceFixture("worker-fused-standalone");
  const text = { type: "string" as const, minLength: 1, maxLength: 64 };
  const standalone = Object.freeze({
    capabilityId: appendTableRows.operationId, summary: appendTableRows.summary, effect: appendTableRows.effect,
    catalogGroups: ["tables"], selectionControlIds: appendTableRows.selectionControlIds,
    controls: {
      type: "object" as const, additionalProperties: false as const,
      properties: { table: text, rowsJson: text }, required: ["table", "rowsJson"],
    },
  });
  const peer = Object.freeze({ ...standalone, capabilityId: "example.import" });
  function options(operations: readonly (typeof standalone | typeof peer)[]) {
    return {
      call: base.call, requestToolResults: base.view,
      capabilitySource: {
        ledger: base.ledger, head: base.head,
        binding: Object.freeze({ requestId: base.request.requestId, ledger: base.ledger,
          callId: base.call.callId, invocationAttempt: base.call.activationCount, capabilities: Object.freeze(operations) }),
      },
    };
  }
  const only = buildWorkerDecisionInput(base.request, options([standalone]));
  expect(only.allowedActions).not.toContain("invoke_capabilities");
  expect(JSON.stringify(only.format.schema)).not.toContain("invocations");
  const mixed = options([standalone, peer]);
  const selection = buildWorkerDecisionInput(base.request, mixed);
  expect(selection.allowedActions).toContain("invoke_capabilities");
  const format = createWorkerFusedDecisionFormat(selection.format, refs);
  const append = {
    capabilityId: standalone.capabilityId, intent: "Add rows.", selectionControls: { table: "A" },
    operationObjective: "Add rows to A.",
  };
  const other = { ...append, capabilityId: peer.capabilityId };
  const second = { ...other, selectionControls: { table: "B" }, operationObjective: "Add rows to B." };
  function check(value: unknown, expected: boolean) {
    const choice = envelope("Add rows.", value);
    expect(validateJsonSchemaValue(format.schema, choice) === undefined).toBe(expected);
    expect(parseWorkerFusedDecision(JSON.stringify(choice), selection, refs).ok).toBe(expected);
  }
  check({ action: "continue", ...append }, true);
  check({ action: "continue", invocations: [other, second] }, true);
  check({ action: "continue", invocations: [append, append] }, false);
  const pending = [second, append];
  check({ action: "continue", invocations: pending }, false);
  expect(() => buildWorkerDecisionInput(base.request, {
    ...mixed, selectedCapabilityBatchExecution: { invocations: pending.map(item => ({ ...item, guidance: "" })) },
  })).toThrow("worker_pending_capability_batch_selection_invalid");
  expect(() => parseWorkerDecisionOutput("{}", undefined, {
    decisionPhase: "capability_execution", pendingCapabilityBatchSelection: pending,
    availableCapabilities: selection.availableCapabilities, maxBatchCapabilityExecutions: 2,
  })).toThrow("worker_pending_capability_batch_selection_invalid");
});

test("provider schema and parser reject mismatched progress and assessment", () => {
  expectAccepted(envelope("Observe the missing range.", { action: "task_completed" }), false);
  expectAccepted(envelope("", { action: "blocked", reason: "Missing source." }), false);
  expectAccepted(envelope("", { action: "continue", ...observations[0] }), false);
});

test("continue requires an unambiguous permitted selection and blocked requires a reason", () => {
  for (const selection of [
    { action: "continue" },
    { action: "continue", ...observations[0], invocations: observations },
    { action: "continue", invocations: [observations[0]] },
    { action: "continue", ...observations[0], capabilityId: "not.offered" },
    { action: "blocked" },
  ]) expectAccepted(envelope("Read more.", selection), false);
});

test("internal action names are not alternate model decisions", () => {
  expectAccepted(envelope("", { action: "return_result" }), false);
  expectAccepted(envelope("Missing.", { action: "return_failure", reason: "Missing." }), false);
  expectAccepted(envelope("Read more.", { action: "invoke_capability", ...observations[0] }), false);
  expectAccepted(envelope("Read both.", { action: "invoke_capabilities", invocations: observations }), false);
});
