import { afterEach, beforeEach, expect, test } from "vitest";
import type { ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createWorkerCapabilityBinding, type WorkerCapabilityDescriptor } from "../orchestration/worker-capabilities/index.js";
import { parseWorkerFusedDecision } from "../steps/worker-decision/fused-decision-format.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { GENERIC_WORKER_EXECUTOR } from "../steps/worker-decision/run.js";
import { applySteeringFixtureCommand, createSuperWorkerSteeringFixture } from "./support/super-worker-steering-fixture.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const other: WorkerCapabilityDescriptor = {
  ...STAGED_CAPABILITY, capabilityId: "fixture.publish", catalogGroups: ["write"], effect: "mutation",
};
const reason = "Publishing the draft requires a delivery capability.";
const change = { action: "change_tools", reason };
const blocked = { action: "blocked", reason };

function envelope(selection: unknown, evidenceRefs: readonly string[] = []) {
  return { decision: {
    selection, assessment: { established: "", remaining: "Deliver the draft.", evidenceRefs },
  } };
}

async function fixture(options: { unscoped?: boolean; legacyPlanner?: boolean; alternative?: WorkerCapabilityDescriptor } = {}) {
  const f = await createWorkerControlsFixture([STAGED_CAPABILITY, options.alternative ?? other], undefined, 32_768);
  const planner = options.legacyPlanner ? await createSuperWorkerSteeringFixture("planner") : undefined;
  const ledger = planner?.ledger ?? f.ledger;
  await applySteeringFixtureCommand(ledger, {
    type: "open_child", authority: "active_role", roleId: "worker",
    callerCallId: planner?.callerCall.callId ?? ledger.current().state.rootCallId!,
    ...(planner?.workerInvocation ?? { objective: "Deliver the draft." }),
    workerSteeringVersion: 0,
    ...(options.unscoped ? {} : { workerCapabilityScope: { catalogGroupIds: ["read"] } }),
  });
  function current() {
    const head = ledger.current();
    const call = head.state.calls.at(-1)!;
    const binding = createWorkerCapabilityBinding({
      requestId: f.request.requestId, context: f.request.workerCapabilities.executionContext,
      call, ledger, adapters: f.request.workerCapabilities.provider.getAdapters(),
    });
    return { call, binding, head };
  }
  async function run(selection: unknown, executionId?: string) {
    f.invoke.mockResolvedValueOnce({ text: JSON.stringify(envelope(selection, executionId ? [executionId] : [])), meta: {} });
    const result = await GENERIC_WORKER_EXECUTOR.execute({
      context: f.request, call: current().call, ledger, availableChildRoleIds: [],
      ...(executionId ? { continuation: { kind: "capability_execution" as const, executionId } } : {}),
    });
    expect(f.invoke).toHaveBeenCalledOnce();
    const request = f.invoke.mock.calls[0]![0];
    return { result, messages: request.messages, schema: (request.format as ModelGatewayJsonSchemaFormat).schema };
  }
  return { ...f, ledger, current, run };
}

test("a scoped SUPER Worker may ask its Supervisor for different tools without receiving or using them", async () => {
  const f = await fixture();
  const { result, schema, messages } = await f.run(change);
  expect(validateJsonSchemaValue(schema, envelope(change))).toBeUndefined();
  expect(validateJsonSchemaValue(schema, envelope(blocked))).toBeUndefined();
  expect(JSON.stringify(messages)).not.toContain(other.capabilityId);
  expect(result).toEqual({ kind: "terminal", outcome: "failed", summary: reason, toolChangeRequested: true });
  expect(f.current().binding.capabilities.map(item => item.capabilityId)).toEqual([STAGED_CAPABILITY.capabilityId]);
  expect(f.execute).not.toHaveBeenCalled();
});

test("blocked stays an ordinary failure even with the same reason and a real alternative", async () => {
  const { result } = await (await fixture()).run(blocked);
  expect(result).toEqual({ kind: "terminal", outcome: "failed", summary: reason });
});

test.each([
  { unscoped: true },
  { legacyPlanner: true },
  { alternative: { ...other, catalogGroups: ["read", "write"] } },
  { alternative: { ...other, capabilityId: "create_skill" } },
])("no handoff without a scoped direct Worker and a different delegated capability %j", async options => {
  const { result, schema } = await (await fixture(options)).run(blocked);
  expect(validateJsonSchemaValue(schema, envelope(change))).toBeDefined();
  expect(validateJsonSchemaValue(schema, envelope(blocked))).toBeUndefined();
  expect(result).toEqual({ kind: "terminal", outcome: "failed", summary: reason });
});

test("the repair offer retains change_tools but cannot forge a handoff through extra model fields", async () => {
  const f = await fixture();
  f.execute.mockResolvedValueOnce({ outcome: "failed", failureOutcomeFingerprint: null, summary: "Page too large." });
  await f.current().binding.execute({
    capabilityId: STAGED_CAPABILITY.capabilityId, controls: { query: "draft", maxItems: 12 }, intent: "Inspect the draft.",
  });
  const { call, head, binding } = f.current();
  const { ledger } = f;
  const requestToolResults = projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" });
  const executionId = requestToolResults.results[0]!.executionId;
  const input = buildWorkerDecisionInput(f.request, {
    call, requestToolResults, capabilitySource: { ledger, head, binding }, capabilityResume: { ledger, head, executionId },
  });
  const { result, schema } = await f.run(change, executionId);
  const repair = { action: "repair_capability", executionId, changes: { query: null, maxItems: 4 } };
  const parse = (selection: unknown, offerToolChange = true) => parseWorkerFusedDecision(
    JSON.stringify(envelope(selection, [executionId])), input, [executionId], { directRepairOffered: true, offerToolChange },
  );
  expect(validateJsonSchemaValue(schema, envelope(repair, [executionId]))).toBeUndefined();
  expect(validateJsonSchemaValue(schema, envelope(change, [executionId]))).toBeUndefined();
  expect(result).toEqual({ kind: "terminal", outcome: "failed", summary: reason, toolChangeRequested: true });
  expect(parse(repair)).toMatchObject({ ok: true, decision: { selection: { action: "invoke_capability" } } });
  expect(parse(change, false).ok).toBe(false);
  for (const forged of [
    { ...blocked, toolChangeRequested: true }, { ...change, toolChangeRequested: true },
    { ...repair, toolChangeRequested: true }, { ...change, catalogGroupIds: ["write"] },
    { ...change, reason: "  " }, { action: "change_tools" },
  ]) expect(parse(forged).ok).toBe(false);
  expect(f.execute).toHaveBeenCalledOnce();
});
