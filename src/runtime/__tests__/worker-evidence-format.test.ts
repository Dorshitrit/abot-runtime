import { afterEach, beforeEach, expect, test } from "vitest";
import { projectOllamaFormat, projectOpenAIResponsesFormat } from "../../model-gateway/structured-output.js";
import type { ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { MODEL_STEPS } from "../../shared/model-steps.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { parseWorkerFusedDecision } from "../steps/worker-decision/fused-decision-format.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { createSuperCompactionSourceFixture } from "./support/super-compaction-source.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

type AssessmentFields = {
  established: { maxLength?: number };
  remaining: { maxLength?: number };
  evidenceRefs: { maxItems: number; uniqueItems?: boolean; items: { enum?: string[] } };
};

function assessments(schema: unknown) {
  const variants = (schema as { properties: { decision: { anyOf: Array<{
    properties: { assessment: { properties: AssessmentFields } };
  }> } } }).properties.decision.anyOf;
  expect(variants).toHaveLength(2);
  return variants.map(({ properties }) => properties.assessment.properties);
}

function expectProviderProjections(format: ModelGatewayJsonSchemaFormat, evidenceRefs: string[]) {
  const canonical = structuredClone(format);
  const ollama = projectOllamaFormat(format);
  const openAI = projectOpenAIResponsesFormat(format);
  const ollamaFields = assessments(ollama.format);
  const openAIFields = assessments(openAI.format?.schema);
  for (const [index, fields] of assessments(canonical.schema).entries()) {
    expect(Object.keys(fields)).toEqual(["established", "remaining", "evidenceRefs"]);
    expect(fields.established.maxLength).toBe(2_000);
    expect(fields.remaining.maxLength).toBe(1_000);
    expect(fields.evidenceRefs.uniqueItems).toBe(true);
    expect(fields.evidenceRefs.maxItems).toBe(evidenceRefs.length);
    expect(fields.evidenceRefs.items.enum).toEqual(evidenceRefs.length ? evidenceRefs : undefined);

    const path = `/properties/decision/anyOf/${index}/properties/assessment/properties`;
    const expectedOllama = structuredClone(fields);
    delete expectedOllama.established.maxLength;
    delete expectedOllama.remaining.maxLength;
    expect(ollamaFields[index]).toEqual(expectedOllama);
    expect(ollama.diagnostics.map(d => d.path).filter(p => p.startsWith(path))).toEqual([
      `${path}/established/maxLength`, `${path}/remaining/maxLength`,
    ]);
    const expectedOpenAI = structuredClone(fields);
    delete expectedOpenAI.evidenceRefs.uniqueItems;
    expect(openAIFields[index]).toEqual(expectedOpenAI);
    expect(openAI.diagnostics).toContainEqual(expect.objectContaining({
      action: "removed", keyword: "uniqueItems", path: `${path}/evidenceRefs/uniqueItems`,
    }));
  }
  expect(format).toEqual(canonical);
}

test("the Worker projects the fused provider schema before and after an observation", async () => {
  const f = await createWorkerControlsFixture(undefined, undefined, 32_768);
  f.invoke
    .mockImplementationOnce(async input => workerFusedReply(input, {
      action: "invoke_capability", capabilityId: STAGED_CAPABILITY.capabilityId,
      intent: "Observe items.", operationObjective: "Read matching items.",
    }))
    .mockResolvedValueOnce({
      text: JSON.stringify({ decision: { action: "invoke_capability", controls: { query: "A" } } }), meta: {},
    })
    .mockImplementationOnce(async input => workerFusedReply(input, { action: "return_result" }, "Items observed."));

  const result = await f.invokeWorker();
  expect(result.execution.outcome).toBe("completed");
  expect(f.execute).toHaveBeenCalledOnce();
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(input => input.modelStep)).toEqual([
    MODEL_STEPS.WORKER_DECISION, MODEL_STEPS.CAPABILITY_CONTROLS, MODEL_STEPS.WORKER_DECISION,
  ]);
  const { calls: roles, capabilityExecutions } = f.ledger.current().state;
  const objective = roles.find(call => call.roleId === "worker")!.objective!;
  for (const input of [calls[0]!, calls[2]!]) {
    expect(JSON.stringify(input.messages).split(objective)).toHaveLength(2);
    expectProviderProjections(input.format as ModelGatewayJsonSchemaFormat,
      input === calls[0] ? [] : [capabilityExecutions[0]!.executionId]);
  }
});

test.each([
  { establishedLength: 2_000, remainingLength: 1_000, accepted: true },
  { establishedLength: 2_001, remainingLength: 1_000, accepted: false },
  { establishedLength: 2_000, remainingLength: 1_001, accepted: false },
])("the fused parser post-validates evidence text bounds: $establishedLength/$remainingLength", async ({
  establishedLength, remainingLength, accepted,
}) => {
  const base = await createSuperCompactionSourceFixture("worker-evidence-text-bounds");
  const input = buildWorkerDecisionInput(base.request, { call: base.call, requestToolResults: base.view });
  const result = parseWorkerFusedDecision(JSON.stringify({ decision: {
    selection: { action: "blocked", reason: "Missing permission." },
    assessment: {
      established: "e".repeat(establishedLength),
      remaining: "r".repeat(remainingLength),
      evidenceRefs: [],
    },
  } }), input, []);
  expect(result.ok).toBe(accepted);
});

test("the fused parser admits distinct bound evidence even if the provider omits uniqueness checks", async () => {
  const base = await createSuperCompactionSourceFixture("worker-evidence-reference-bounds");
  const input = buildWorkerDecisionInput(base.request, { call: base.call, requestToolResults: base.view });
  const id = base.view.results[0]!.executionId;
  function accepts(evidenceRefs: unknown) {
    const decision = {
      selection: { action: "task_completed" },
      assessment: { established: "Observed.", remaining: "", evidenceRefs },
    };
    return parseWorkerFusedDecision(JSON.stringify({ decision }), input, [id]).ok;
  }
  expect(accepts([id])).toBe(true);
  expect(accepts([id, id])).toBe(false);
  expect(accepts(["unknown"])).toBe(false);
  expect(accepts([1])).toBe(false);
  expect(accepts(id)).toBe(false);
});
