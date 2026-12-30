import { afterEach, expect, test, vi } from "vitest";
import type { RegisteredToolNormalInvocation } from "../../capabilities/tool-types.js";
import type { ToolRegistry } from "../ports.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";
import { directRespondText } from "./support/supervisor-direct-respond.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";

const fixtures: Awaited<ReturnType<typeof createSchedulerRuntimeFixture>>[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()));
});

test("a source-free Agent automation uses the selected policy and writes a Run report without a chat", async () => {
  const fixture = await createSchedulerRuntimeFixture("execution-agent-v1");
  fixtures.push(fixture);
  const studio = fixture.application.services.automations!;
  const created = await studio.create("Intake summary");
  const objective = await studio.updateDraft(created.automationId, created.revision, {
    kind: "update_definition",
    patch: { objective: "Give one concise report." },
  });
  const draft = await studio.updateDraft(created.automationId, objective.revision, {
    kind: "add_node",
    parentSequenceId: objective.definition.body.id,
    index: 0,
    nodeWithoutId: {
      kind: "agent",
      title: "Summarize",
      onFailure: "stop",
      modelProfileId: "scheduled-model",
      agentMode: "reasoning",
      roleInstructions: "Summarize the input.",
      prompt: "Return a short completion.",
      inputs: {},
      tools: [],
      result: { kind: "text" },
    },
  });
  await studio.publish(created.automationId, draft.revision);
  const launched = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  let report;
  await expect.poll(async () => {
    const current = await studio.getRun(launched.id);
    report = current.report;
    return current.status;
  }, { timeout: 8_000, interval: 10 }).toBe("succeeded");
  expect(report).toMatchObject({
    automationId: created.automationId,
    outcome: "succeeded",
    modelCalls: expect.any(Number),
    toolCalls: 0,
  });
  expect(fixture.invoke).toHaveBeenCalled();
  const sessions = await fixture.application.services.sessions.listSessions();
  expect(sessions.sessions.some((session) => session.title === "Summarize")).toBe(false);
});

test("a settled Run keeps its actual outcome when only the compact report exceeds its artifact budget", async () => {
  const fixture = await createSchedulerRuntimeFixture("execution-agent-v1");
  fixtures.push(fixture);
  const studio = fixture.application.services.automations!;
  const created = await studio.create("Small report budget");
  const limited = await studio.updateDraft(created.automationId, created.revision, {
    kind: "update_definition",
    patch: { limits: { ...created.definition.limits, maxStoredArtifactBytes: 256 } },
  });
  const draft = await studio.updateDraft(created.automationId, limited.revision, {
    kind: "add_node", parentSequenceId: limited.definition.body.id, index: 0,
    nodeWithoutId: {
      kind: "agent", title: "Summarize", onFailure: "stop",
      modelProfileId: "scheduled-model", agentMode: "reasoning",
      roleInstructions: "Summarize.", prompt: "Return a short answer.",
      inputs: {}, tools: [], result: { kind: "text" },
    },
  });
  await studio.publish(created.automationId, draft.revision);
  const launched = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(launched.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("succeeded");
  expect(await studio.getRun(launched.id)).toMatchObject({
    reportRef: `derived:${launched.id}`,
    report: { outcome: "succeeded", nodeResults: [{ status: "succeeded" }] },
  });
});

test("a published Agent refuses a changed model profile before making a call", async () => {
  const fixture = await createSchedulerRuntimeFixture("execution-agent-v1");
  fixtures.push(fixture);
  const studio = fixture.application.services.automations!;
  const created = await studio.create("Pinned model");
  const draft = await studio.updateDraft(created.automationId, created.revision, {
    kind: "add_node", parentSequenceId: created.definition.body.id, index: 0,
    nodeWithoutId: {
      kind: "agent", title: "Summarize", onFailure: "stop",
      modelProfileId: "scheduled-model", agentMode: "reasoning",
      roleInstructions: "Summarize.", prompt: "Return a result.",
      inputs: {}, tools: [], result: { kind: "text" },
    },
  });
  await studio.publish(created.automationId, draft.revision);
  fixture.config.models!.profiles!["scheduled-model"]!.model = "different-model";
  const launched = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(launched.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("failed");
  expect(await studio.getRun(launched.id)).toMatchObject({
    error: "automation_contract_changed",
    report: { outcome: "failed" },
  });
  expect(fixture.invoke).not.toHaveBeenCalled();
});

async function directToolDraft(ok: boolean, stdout: string, stderr: string) {
  const registration: RegisteredToolNormalInvocation = {
    toolName: "example_read",
    definition: {
      name: "example_read", routingCapability: "semantic_lookup",
      executionEffect: "read_only", params: { key: "string" },
    },
    contract: { version: 1, operations: [{
      operationId: "read", summary: "Read one value", effect: "read_only",
      approval: "request_policy", input: {
        type: "object", additionalProperties: false,
        properties: { key: { type: "string", minLength: 1, maxLength: 50 } },
        required: ["key"],
      },
    }] },
  };
  const execute = vi.fn(async () => ({
    ok, tool: "example_read", content: "Process receipt", stdout, stderr,
    data: { exit: ok ? 0 : 1 },
    ...(!ok ? { errorCode: "non_zero_exit" } : {}),
  }));
  const tools: ToolRegistry = {
    listDefinitions: () => [registration.definition],
    listNormalInvocations: () => [registration],
    getDefinition: (name) => name === registration.toolName ? registration.definition : undefined,
    hasToolsAvailable: () => true,
    getImplementations: () => ({}),
    execute,
  };
  const fixture = await createSchedulerRuntimeFixture("execution-agent-v1", undefined, tools);
  fixtures.push(fixture);
  const studio = fixture.application.services.automations!;
  const created = await studio.create("Read one value");
  const operation = { toolName: "example_read", operationId: "read", contractVersion: 1 };
  await studio.replaceGrant({
    automationId: created.automationId, expectedGrantRevision: 0,
    mode: "full_access", operations: [operation], actionId: "test-user-grant",
  });
  const draft = await studio.updateDraft(created.automationId, created.revision, {
    kind: "add_node", parentSequenceId: created.definition.body.id, index: 0,
    nodeWithoutId: {
      kind: "tool", title: "Read", onFailure: "stop", operation,
      controls: { key: { kind: "literal", value: "name" } },
    },
  });
  return { fixture, studio, draft, created, execute, operation };
}

test.each(["succeeded", "failed"] as const)("a %s direct tool saves its streams without a model", async (status) => {
  const ok = status === "succeeded";
  const stdout = ok ? "report row\n".repeat(450) : "";
  const stderr = ok ? "" : "missing input\n";
  const { fixture, studio, draft, created, execute } = await directToolDraft(ok, stdout, stderr);
  await studio.publish(created.automationId, draft.revision);
  const launched = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(launched.id)).status,
    { timeout: 8_000, interval: 10 }).toBe(status);
  expect(await studio.getRun(launched.id)).toMatchObject({
    report: { outcome: status, modelCalls: 0,
      nodeResults: [{ status, resultRef: expect.any(String) }] },
  });
  const nodeId = draft.definition.body.children[0]!.id;
  const preview = await studio.getStepEvidence(launched.id, nodeId);
  expect(preview.output?.data?.truncated).toBe(ok);
  const reopened = await studio.getStepEvidence(launched.id, nodeId, true);
  expect(reopened.output?.text?.value).toBe("Process receipt");
  expect(JSON.parse(reopened.output!.data!.value)).toEqual({ exit: ok ? 0 : 1, stdout, stderr });
  expect(reopened.effects[0]?.outcome).toBe(status);
  expect(execute).toHaveBeenCalledOnce();
  expect(fixture.invoke).not.toHaveBeenCalled();
});

test("report streams cannot exhaust the next tool receipt or the final report", async () => {
  // Either stream fits on its own, but leaves too little for the next receipt.
  const { fixture, studio, draft, created, execute, operation } =
    await directToolDraft(true, "x".repeat(1_880), "");
  const next = await studio.updateDraft(created.automationId, draft.revision, {
    kind: "add_node", parentSequenceId: draft.definition.body.id, index: 1,
    nodeWithoutId: {
      kind: "tool", title: "Next read", onFailure: "stop", operation,
      controls: { key: { kind: "literal", value: "next" } },
    },
  });
  const limited = await studio.updateDraft(created.automationId, next.revision, {
    kind: "update_definition",
    patch: { limits: { ...next.definition.limits, maxStoredArtifactBytes: 2_048 } },
  });
  await studio.publish(created.automationId, limited.revision);
  const run = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(run.id)).report,
    { timeout: 3_000, interval: 10 }).toBeTruthy();
  expect(execute).toHaveBeenCalledTimes(2);
  const finished = await studio.getRun(run.id);
  expect(finished.report).toMatchObject({
    outcome: "succeeded", toolCalls: 2, uncertainEffects: [],
    nodeResults: limited.definition.body.children.map((node) => ({
      nodeId: node.id, status: "succeeded", resultRef: expect.any(String),
    })),
  });
  expect(finished.reportRef).not.toBe(`derived:${run.id}`);
  const outputs = await Promise.all(limited.definition.body.children.map(async (node) => {
    const evidence = await studio.getStepEvidence(run.id, node.id, true);
    expect(evidence.output?.text?.value).toBe("Process receipt");
    return JSON.parse(evidence.output!.data!.value);
  }));
  expect(outputs).toEqual(limited.definition.body.children.map(() => ({
    data: { exit: 0 }, outputOmitted: expect.any(String),
  })));
});

test("Run again creates a separate reported run of the published revision", async () => {
  const fixture = await createSchedulerRuntimeFixture("execution-agent-v1");
  fixtures.push(fixture);
  const studio = fixture.application.services.automations!;
  const created = await studio.create("Repeatable report");
  const draft = await studio.updateDraft(created.automationId, created.revision, {
    kind: "add_node", parentSequenceId: created.definition.body.id, index: 0,
    nodeWithoutId: {
      kind: "agent", title: "Report", onFailure: "stop",
      modelProfileId: "scheduled-model", agentMode: "reasoning",
      roleInstructions: "Report.", prompt: "Return a report.",
      inputs: {}, tools: [], result: { kind: "text" },
    },
  });
  await studio.publish(created.automationId, draft.revision);
  const first = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(first.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("succeeded");
  const second = await studio.rerun(first.id, "confirmed-repeat-1", true);
  const duplicate = await studio.rerun(first.id, "confirmed-repeat-1", true);
  expect(duplicate.id).toBe(second.id);
  expect(second).toMatchObject({
    replayOf: first.id,
    target: { definitionRevision: draft.revision },
  });
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(second.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("succeeded");
  expect((await studio.getRun(first.id)).report).toMatchObject({ outcome: "succeeded" });
  expect((await studio.getRun(second.id)).report).toMatchObject({ outcome: "succeeded" });
});

test.each(["execution-agent-v1", "supervisor-worker-v1"] as const)(
  "%s receives and validates the automation JSON contract without an extra model call",
  async (policy) => {
    const fixture = await createSchedulerRuntimeFixture(policy);
    fixtures.push(fixture);
    fixture.invoke.mockImplementation(withSupervisorPreparation(async (input) => {
      if (input.modelStep === "execution.decision") return {
        text: JSON.stringify({ decision: {
          action: "respond",
        } }), meta: {},
      };
      if (input.modelStep === "supervisor.decision") return {
        text: directRespondText("I have the result."), meta: {},
      };
      if (input.modelStep === "execution.response" || input.modelStep === "supervisor.response")
        return { text: '{"label":"done"}', meta: {} };
      throw new Error(`unexpected_step:${input.modelStep}`);
    }));
    const studio = fixture.application.services.automations!;
    const created = await studio.create("Structured report");
    const objective = await studio.updateDraft(created.automationId, created.revision, {
      kind: "update_definition", patch: { objective: "Return one status label." },
    });
    const draft = await studio.updateDraft(created.automationId, objective.revision, {
      kind: "add_node", parentSequenceId: objective.definition.body.id, index: 0,
      nodeWithoutId: {
        kind: "agent", title: "Classify", onFailure: "stop",
        modelProfileId: "scheduled-model", agentMode: "reasoning",
        roleInstructions: "Classify the input.", prompt: "Produce the result.",
        inputs: {}, tools: [],
        result: { kind: "json", schema: {
          type: "object", additionalProperties: false,
          properties: { label: { type: "string", minLength: 1, maxLength: 20 } },
          required: ["label"],
        } },
      },
    });
    await studio.publish(created.automationId, draft.revision);
    const launched = await studio.runNow(created.automationId);
    await fixture.scheduler.tick();
    await expect.poll(async () => (await studio.getRun(launched.id)).status,
      { timeout: 8_000, interval: 10 }).toBe("succeeded");
    const response = fixture.invoke.mock.calls.find(([input]) =>
      input.modelStep === "execution.response" || input.modelStep === "supervisor.response")?.[0];
    expect(response?.format).toMatchObject({ type: "json_schema", name: "automation_step_result" });
    expect(fixture.invoke).toHaveBeenCalledTimes(2);
  },
);
