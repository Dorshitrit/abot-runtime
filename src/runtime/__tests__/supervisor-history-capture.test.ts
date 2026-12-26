import { afterEach, beforeEach, expect, test } from "vitest";
import { LOCAL_NAME_SEARCH_PROTOCOL } from "../../capabilities/local-name-search.js";
import { successResult } from "../../plugin-sdk/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { capsules, messages } from "./support/knowledge-skills-request-fixture.js";
import { createSnapshotModelScript, SNAPSHOT_FINAL } from "./support/request-plugin-model-script.js";
import { createRequestPluginSnapshotFixture } from "./support/request-plugin-snapshot-fixture.js";
import { disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";
import { createFailureHarness } from "./support/super-handler-failure-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  await disposeCompositionFixtures();
  resetDebugLoggerConfig();
});

test.each([false, true])("SUPER persists only the Supervisor-visible receipt for a Worker result (request-only=%s)", async requestOnly => {
  const fixture = await createRequestPluginSnapshotFixture();
  fixture.prepare.mockImplementation(async modules => modules.map(module => ({
    ...module,
    implementation: async () => successResult({
      content: "The collection contains 18 items.",
      data: { detail: "worker-only-data", ...(requestOnly ? { resultProtocol: LOCAL_NAME_SEARCH_PROTOCOL } : {}) },
    }),
  })));
  const { model, session } = await fixture.run("supervisor-worker-v1");
  const reply = session!.messages.at(-1)!;
  expect(reply).toMatchObject({
    role: "assistant",
    content: SNAPSHOT_FINAL,
    executionReceipt: {
      requestId: reply.requestId,
      capabilities: [{ capabilityId: "fixture_dispatch", succeeded: 1, failed: 0 }],
    },
  });
  const inputs = model.invoke.mock.calls.map(([input]) => input);
  const results = (step: string) => inputs.filter(input => input.modelStep === step)
    .flatMap(input => capsules(input, "runtime_request_tool_results_v1").map(message => message.results));
  const workerResults = JSON.stringify(results("worker.decision"));
  expect(workerResults).toContain("worker-only-data");
  if (requestOnly) {
    expect(workerResults).toContain(LOCAL_NAME_SEARCH_PROTOCOL);
    expect(reply.observationContent).toBeUndefined();
    return;
  }
  const [receipts] = results("supervisor.response");
  expect(receipts).toEqual([expect.objectContaining({ summary: "The collection contains 18 items." })]);
  expect(reply.observationContent).toBeDefined();
  expect(JSON.parse(reply.observationContent!)).toEqual({
    kind: "runtime_supervisor_tool_observation_v1",
    requestId: reply.requestId,
    results: receipts,
  });
  expect(reply.observationContent).not.toMatch(/worker-only-data|acceptedAction|adapterResult|private-destination-alpha/);
});

test("a fresh SUPER follow-up exposes the previous tool summary only to the Supervisor decision", async () => {
  const policy = "supervisor-worker-v1";
  const fixture = await createRequestPluginSnapshotFixture();
  const prior = "The collection contained 18 items in aisle Q.";
  fixture.prepare.mockImplementationOnce(async modules => modules.map(module => ({
    ...module,
    implementation: async () => successResult({ content: prior }),
  })));
  const runtime = await createFailureHarness(policy);
  const turn = async (requestId: string, input: string) => {
    const script = createSnapshotModelScript({ policy, capabilityId: "fixture_dispatch", channel: "attached" });
    await runtime.run(script.invoke, { toolRegistry: fixture.registry }, {
      requestId, input, toolPermissionMode: "full_plus",
    });
    const reply = (await runtime.sessionStore.getSessionById("failure-session"))?.messages.at(-1);
    expect(reply).toMatchObject({ requestId, role: "assistant", content: SNAPSHOT_FINAL });
    return script.invoke.mock.calls.map(([input]) => input);
  };
  await turn("initial", "Check the inventory.");
  const inputs = await turn("follow-up", "Check it again.");
  const byStep = (step: string) => inputs.filter(input => input.modelStep === step).flatMap(messages);
  for (const step of ["worker.decision", "capability.controls", "supervisor.response"]) {
    const view = byStep(step);
    expect(view.length).toBeGreaterThan(0);
    expect(JSON.stringify(view)).not.toContain(prior);
  }
  const history = byStep("supervisor.decision").find(message => message.role === "assistant");
  expect(JSON.parse(history!.content)).toMatchObject({
    authority: "prior_conversation", requestId: "initial", assistantResponse: SNAPSHOT_FINAL,
    toolObservation: { results: [{ capabilityId: "fixture_dispatch", summary: prior }] },
  });
});
