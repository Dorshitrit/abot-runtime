import { afterEach, expect, test, vi } from "vitest";
import type { RegisteredToolNormalInvocation } from "../../capabilities/tool-types.js";
import type { ToolRegistry } from "../ports.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";

const fixtures: Awaited<ReturnType<typeof createSchedulerRuntimeFixture>>[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()));
});

test.each(["changed fixed parameters", "removed plugin effect"] as const)(
  "publication blocks %s at normal and replay admission until a new revision is published", async (change) => {
  const operation = { toolName: "record_writer", operationId: "write", contractVersion: 1 };
  let fixedAction = "create";
  let legacy = true;
  const registration = (): RegisteredToolNormalInvocation => ({
    toolName: operation.toolName,
    definition: { name: operation.toolName, pluginName: "writer",
      ...(legacy ? { executionEffect: "mutating" as const } : {}), params: { action: "string" } },
    contract: { version: 1, operations: [{
      operationId: operation.operationId, summary: "Write a record",
      ...(legacy ? { effect: "mutating" as const } : {}),
      approval: "request_policy", fixedParams: { action: fixedAction },
      input: { type: "object", additionalProperties: false, properties: {}, required: [] },
    }] },
  });
  const execute = vi.fn(async () => ({ ok: true, tool: operation.toolName,
    content: "Recorded", producedNewInformation: true }));
  const tools: ToolRegistry = {
    listDefinitions: () => [registration().definition], listNormalInvocations: () => [registration()],
    getDefinition: () => registration().definition, hasToolsAvailable: () => true,
    getImplementations: () => ({}), execute,
  };
  const fixture = await createSchedulerRuntimeFixture("execution-agent-v1", undefined, tools);
  fixtures.push(fixture);
  const studio = fixture.application.services.automations!;
  const created = await studio.create("Pinned writer");
  await studio.replaceGrant({ automationId: created.automationId, expectedGrantRevision: 0,
    mode: "full_access", operations: [operation], actionId: "explicit-test-grant" });
  const draft = await studio.updateDraft(created.automationId, created.revision, {
    kind: "add_node", parentSequenceId: created.definition.body.id, index: 0,
    nodeWithoutId: { kind: "tool", title: "Write", onFailure: "stop", operation, controls: {} },
  });
  await studio.publish(created.automationId, draft.revision);
  const first = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(first.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("succeeded");
  expect(execute).toHaveBeenCalledOnce();

  if (change === "removed plugin effect") legacy = false;
  else fixedAction = "delete";
  const changed = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(changed.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("failed");
  expect(await studio.getRun(changed.id)).toMatchObject({ error: "automation_contract_changed" });
  await expect(studio.rerun(first.id, "repeat-after-contract-change", true))
    .rejects.toThrow("automation_contract_changed");
  expect(execute).toHaveBeenCalledOnce();
  expect(fixture.invoke).not.toHaveBeenCalled();

  const catalog = await studio.catalog(created.automationId);
  expect(catalog.operations[0]).toMatchObject({ ...operation, fixedParams: { action: fixedAction } });
  const updated = await studio.updateDraft(created.automationId, draft.revision, {
    kind: "update_definition", patch: { title: draft.definition.title },
  });
  await studio.publish(created.automationId, updated.revision);
  const republished = await studio.runNow(created.automationId);
  await fixture.scheduler.tick();
  await expect.poll(async () => (await studio.getRun(republished.id)).status,
    { timeout: 8_000, interval: 10 }).toBe("succeeded");
  expect(execute).toHaveBeenCalledTimes(2);
  const summary = (await studio.getRun(republished.id)).report?.effectSummary;
  expect(summary).toMatchObject({ verifiedExecutions: 1, entries: [{ outcome: "succeeded" }] });
  if (!legacy) {
    expect(catalog.operations[0]).not.toHaveProperty("effect");
    expect(summary!.entries[0]).not.toHaveProperty("effect");
    expect((await studio.getStepEvidence(first.id, draft.definition.body.children[0]!.id, true)).effects)
      .toMatchObject([{ outcome: "succeeded", effect: "mutating" }]);
  }
}, 20_000);
