import { afterEach, beforeEach, expect, test } from "vitest";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { createWorkerRepairWindow } from "../steps/worker-decision/control-repair.js";
import { withDirectWorkerRepair } from "../steps/worker-decision/direct-repair-projection.js";
import { bindRequestToolResultsMessage } from "../context/request-tool-results-message-binding.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import {
  createRequestContextCompactionStore, createSemanticCompactionSha256Fingerprint as hash,
} from "../context/semantic-compaction/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  createWorkerCapabilityBinding, WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
  workerCapabilityContextCompactionScopeId, type WorkerCapabilityDescriptor,
} from "../orchestration/worker-capabilities/index.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { parseWorkerDecisionOutput } from "../steps/worker-decision/parser.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const capability: WorkerCapabilityDescriptor = {
  ...STAGED_CAPABILITY, selectionControlIds: ["collection"],
  controls: {
    ...STAGED_CAPABILITY.controls,
    properties: {
      ...STAGED_CAPABILITY.controls.properties,
      collection: { type: "string", minLength: 1, maxLength: 40 },
    },
    required: ["collection", "query"],
  },
};
const original = { collection: "a", query: "  exact query\n", maxItems: 12 };
const pending = {
  capabilityId: capability.capabilityId, intent: "Search.",
  operationObjective: "Find matches.", guidance: "", selectionControls: { collection: "a" },
};

async function fixture(
  failed = true,
  descriptor: WorkerCapabilityDescriptor = capability,
  other?: { query: string; succeeded: boolean; first: boolean; repairable?: boolean },
) {
  const f = await createWorkerControlsFixture([descriptor], undefined, 32_768);
  const { ledger, request } = f;
  await f.openWorker();
  const bind = () => createWorkerCapabilityBinding({
    requestId: request.requestId, context: request.workerCapabilities.executionContext,
    call: ledger.current().state.calls.at(-1)!, ledger, adapters: [{ descriptor, execute: f.execute }],
  });
  const otherAttempt = async (attempt: NonNullable<typeof other>) => {
    f.execute.mockResolvedValueOnce({
      ...(attempt.succeeded ? { outcome: "succeeded" as const } : { outcome: "failed" as const, failureOutcomeFingerprint: null }),
      summary: "Already applied.",
      exactResult: {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: { tool: "fixture", ok: attempt.succeeded, content: "Applied.",
          data: attempt.repairable ? {} : { controlRepair: "unavailable" } },
      },
    });
    await bind().execute({
      capabilityId: capability.capabilityId, controls: { ...original, query: attempt.query, maxItems: 8 }, intent: pending.intent,
    });
  };
  if (other?.first) await otherAttempt(other);
  if (failed) f.execute.mockResolvedValueOnce({
    outcome: "failed", summary: "Requested page too large.", failureOutcomeFingerprint: null,
  });
  await bind().execute({ capabilityId: capability.capabilityId, controls: original, intent: pending.intent });
  if (other && !other.first) await otherAttempt(other);
  const head = ledger.current();
  const call = head.state.calls.at(-1)!;
  const binding = bind();
  const requestToolResults = projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" });
  const store = createRequestContextCompactionStore();
  const build = (collection = "a", repairWindow = createWorkerRepairWindow()) =>
    buildWorkerDecisionInput({ ...request, contextCompactionStore: store }, {
      call, requestToolResults, capabilitySource: { ledger, head, binding }, repairWindow,
      selectedCapabilityExecution: { ...pending, selectionControls: { collection } },
    });
  const input = build();
  const executionId = requestToolResults.results.at(-1)!.executionId;
  const repair = { action: "repair_capability", executionId, changes: { maxItems: 4 } };
  function parse(decision: object, current = input) {
    return parseWorkerDecisionOutput(JSON.stringify({ decision }), current.diagnostic, {
      ...current, decisionPhase: "capability_execution",
    });
  }
  const buildDirect = () => buildWorkerDecisionInput({ ...request, contextCompactionStore: store }, {
    call, requestToolResults, capabilitySource: { ledger, head, binding }, capabilityResume: { ledger, head, executionId },
  });
  const direct = buildDirect();
  const parseDirect = (decision: object) => parseWorkerDecisionOutput(JSON.stringify({ decision }), direct.diagnostic, {
    ...direct, decisionPhase: "capability_selection",
  });
  return { build, input, parse, repair, requestToolResults, store, head, call, request, binding, buildDirect, direct, parseDirect };
}

test("repair changes only explicit fields, with null and omission preserving required controls", async () => {
  const { input, parse, repair, requestToolResults } = await fixture();
  expect(input.controlRepair?.executionIds).toEqual([repair.executionId]);
  for (const changes of [{ maxItems: 4 }, { query: null, maxItems: 4 }]) {
    expect(parse({ ...repair, changes })).toMatchObject({
      ok: true, decision: { action: "invoke_capability", capabilityId: pending.capabilityId,
        controls: { ...original, maxItems: 4 } },
    });
  }
  expect(requestToolResults.results[0]?.acceptedAction?.controls).toEqual(original);
  expect(parse({ action: "invoke_capability", controls: { query: "fresh", maxItems: null } })).toMatchObject({
    ok: true, decision: { controls: { collection: "a", query: "fresh" } },
  });
});

test("direct repair reuses the scoped operation, intent and fixed selection without opening Controls", async () => {
  const { direct, parseDirect, repair, requestToolResults } = await fixture();
  expect(direct.controlRepair?.direct?.reusableFields).toEqual(expect.arrayContaining(["query", "maxItems"]));
  expect(direct.controlRepair?.direct?.reusableFields).not.toContain("collection");
  expect(parseDirect(repair)).toEqual({
    ok: true, decision: { action: "invoke_capability", capabilityId: capability.capabilityId,
      intent: pending.intent, controls: { ...original, maxItems: 4 } },
  });
  expect(requestToolResults.results[0]).not.toHaveProperty("repairAvailable");
  expect(parseDirect({ action: "invoke_capability", controls: original }).ok).toBe(false);
});

test("the direct offer and schema disappear together if admission compacts the source", async () => {
  const { direct, repair, requestToolResults } = await fixture();
  const contract = { role: "system" as const, content: "Base contract" };
  const controller = withDirectWorkerRepair({
    project: messages => [...messages], getStages: () => [],
  }, direct, contract, [repair.executionId]);
  const originalMessage = direct.resultAuthorSource.requestToolResultsContextMessage!;
  const visible = controller.projectProviderMessages!([originalMessage, contract]);
  expect(controller.checkpointVariant?.matches(visible)).toBe(true);
  expect(visible[0]?.content).toContain('"repairAvailable":true');
  expect(originalMessage.content).not.toContain("repairAvailable");
  const compacted = bindRequestToolResultsMessage(requestToolResults, JSON.stringify({
    results: [], semanticCheckpoint: { coveredResults: [{ executionId: repair.executionId }] },
  }));
  const hidden = controller.projectProviderMessages!([compacted, contract]);
  expect(controller.checkpointVariant?.matches(hidden)).toBe(false);
  expect(hidden).toEqual([compacted, contract]);
  expect(JSON.stringify(direct.format)).not.toContain("repair_capability");
});

test("repair rejects foreign IDs, extra or fixed fields, invalid values and unchanged operations", async () => {
  const { parse, parseDirect, repair } = await fixture();
  for (const change of [
    { executionId: "capability-execution-999" }, { capabilityId: pending.capabilityId }, { changes: [] },
    { changes: { collection: "b" } }, { changes: { extra: null, maxItems: 5 } },
    { changes: { maxItems: 50 } }, { changes: { query: "" } }, { changes: {} },
    { changes: { maxItems: null, query: null } }, { changes: { maxItems: 12 } },
  ]) {
    expect(parse({ ...repair, ...change }).ok).toBe(false);
    expect(parseDirect({ ...repair, ...change }).ok).toBe(false);
  }
  expect(parseWorkerDecisionOutput(JSON.stringify({ decision: repair })).ok).toBe(false);
});

test("restricted repairs keep the full source and reject undeclared changes in both phases", async () => {
  const { parse, parseDirect, repair } = await fixture(true, { ...capability, repairControlIds: ["maxItems"] });
  for (const read of [parse, parseDirect]) {
    expect(read(repair)).toMatchObject({ ok: true, decision: { controls: { ...original, maxItems: 4 } } });
    for (const query of ["replacement", original.query, null]) {
      expect(read({ ...repair, changes: { maxItems: 4, query } })).toMatchObject({
        ok: false, issues: [{ code: "worker_repair_field_invalid" }],
      });
    }
    expect(read({ ...repair, changes: { maxItems: null } }).ok).toBe(false);
  }
  expect(parse({ action: "invoke_capability", controls: { query: "new" } })).toMatchObject({
    ok: true, decision: { controls: { collection: "a", query: "new" } },
  });
});

test("successful or differently bound actions are unavailable for repair", async () => {
  const success = await fixture(false);
  expect(success.input.controlRepair).toBeUndefined();
  expect(success.direct.controlRepair).toBeUndefined();
  expect(success.parseDirect(success.repair).ok).toBe(false);
  expect(success.parse(success.repair).ok).toBe(false);
  const failed = await fixture();
  expect(failed.build("b").controlRepair).toBeUndefined();
  await failed.binding.execute({ capabilityId: capability.capabilityId, controls: { ...original, maxItems: 4 } });
  expect(failed.parse(failed.repair).ok).toBe(false);
  expect(failed.parseDirect(failed.repair).ok).toBe(false);
});

test("compaction before or during Controls cannot silently reuse a hidden operation", async () => {
  const { build, parse, buildDirect, parseDirect, repair, requestToolResults, store, head, call, request } = await fixture();
  const source = createCapabilityResultCompactionSource(requestToolResults.results[0]!);
  store.registerSources([source]);
  store.commit({
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId,
    currentRequestFingerprint: hash(request.prompt), roleId: "worker", callId: call.callId,
    objectiveFingerprint: hash(call.objective!), contextLane: "role_continuation",
    scopeId: workerCapabilityContextCompactionScopeId(call.callId), sourceRevision: head.revision,
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
    sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Query failed." }],
    continuation: {
      completed: [], currentState: "Search failed.", findings: [], evidenceRefs: [source.sourceRef],
      artifacts: [], decisions: [], failedApproaches: ["Large page."], openWork: ["Find matches."],
      blockers: [], nextStep: "Review the query.",
    },
  });
  expect(parse(repair).ok).toBe(false);
  expect(build().controlRepair).toBeUndefined();
  expect(parseDirect(repair).ok).toBe(false);
  expect(buildDirect().controlRepair).toBeUndefined();
});

test.each([
  { first: false, succeeded: false }, { first: true, succeeded: false }, { first: false, succeeded: true },
])("a result can withdraw the same fixed controls across attempts ($first, $succeeded)", async attempt => {
  const descriptor = { ...capability, repairControlIds: ["maxItems"] };
  const blocked = await fixture(true, descriptor, { ...attempt, query: original.query });
  expect(blocked.input.controlRepair).toBeUndefined();
  expect(blocked.direct.controlRepair).toBeUndefined();
  expect(blocked.parseDirect(blocked.repair).ok).toBe(false);
  for (const { executionId } of blocked.requestToolResults.results) {
    expect(blocked.parse({ ...blocked.repair, executionId }).ok).toBe(false);
  }
  const independent = await fixture(true, descriptor, { ...attempt, query: "different input" });
  const { executionId } = independent.requestToolResults.results[attempt.first ? 1 : 0]!;
  expect(independent.input.controlRepair?.executionIds).toEqual([executionId]);
  expect(independent.parse({ ...independent.repair, executionId }).ok).toBe(true);
});

test("two identical no-op repairs withdraw only that failure for the current decision", async () => {
  const { build, parse, repair, requestToolResults } = await fixture(true, capability, {
    query: "independent", succeeded: false, first: true, repairable: true,
  });
  const otherId = requestToolResults.results[0]!.executionId;
  const window = createWorkerRepairWindow();
  const input = build("a", window);
  expect(input.controlRepair?.executionIds).toEqual([otherId, repair.executionId]);
  for (const changes of [{ query: null, maxItems: 12 }, { maxItems: 12, query: null }]) {
    expect(parse({ ...repair, changes }, input)).toMatchObject({
      ok: false, issues: [{ code: "worker_repair_unchanged" }],
    });
  }
  expect(window.isClosed(repair.executionId)).toBe(true);
  expect(parse(repair, input)).toMatchObject({ ok: false, issues: [{ code: "worker_repair_source_unavailable" }] });
  const next = build("a", window);
  expect(next.controlRepair?.executionIds).toEqual([otherId]);
  expect(parse({ ...repair, executionId: otherId }, next)).toMatchObject({
    ok: true, decision: { controls: { query: "independent", maxItems: 4 } },
  });
  expect(parse(repair, build()).ok).toBe(true);
});

test("different unchanged proposals keep a corrected retry available and never echo values in feedback", async () => {
  const { build, parse, repair } = await fixture();
  const input = build();
  for (const changes of [{ query: original.query }, { maxItems: 12 }]) {
    const result = parse({ ...repair, changes }, input);
    expect(result).toMatchObject({ ok: false, issues: [{ code: "worker_repair_unchanged" }] });
    if (!result.ok) expect(JSON.stringify(result.issues)).not.toContain("exact query");
  }
  expect(parse(repair, input).ok).toBe(true);
});
