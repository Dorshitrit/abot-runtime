import { afterAll, beforeAll, expect, test } from "vitest";
import { projectLlamaCppFormat } from "../../model-gateway/providers/llamacpp/schema-format.js";
import { projectOllamaFormat } from "../../model-gateway/structured-output.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createWorkerFusedDecisionFormat, parseWorkerFusedDecision } from "../steps/worker-decision/fused-decision-format.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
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
