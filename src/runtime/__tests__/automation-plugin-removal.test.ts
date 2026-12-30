import { expect, onTestFinished, test } from "vitest";
import { operation, probeTools } from "./support/automation-agent-tool-fixture.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";

test.each(["tool", "required", "available"] as const)(
  "removing a plugin blocks the entire published workflow and republication (usage: %s)",
  async (usage) => {
    const { registry, execute } = probeTools("plugin");
    let installed = true;
    const fixture = await createSchedulerRuntimeFixture("execution-agent-v1", undefined, {
      ...registry,
      listDefinitions: () => installed ? registry.listDefinitions() : [],
      listNormalInvocations: () => installed ? registry.listNormalInvocations!() : [],
      getDefinition: (name) => installed ? registry.getDefinition(name) : undefined,
      hasToolsAvailable: () => installed,
    });
    onTestFinished(() => fixture.dispose());
    const studio = fixture.application.services.automations!;
    const created = await studio.create("Check published dependencies");
    const { automationId } = created;
    const agent = {
      kind: "agent", title: "Prepare", onFailure: "stop", modelProfileId: "scheduled-model",
      agentMode: "reasoning", roleInstructions: "", prompt: "Prepare a summary.",
      inputs: {}, tools: [], result: { kind: "text" },
    };
    // A valid first step must not run if a later step lost its plugin.
    const first = await studio.updateDraft(automationId, created.revision, {
      kind: "add_node", parentSequenceId: created.definition.body.id, index: 0, nodeWithoutId: agent,
    });
    const draft = await studio.updateDraft(automationId, first.revision, {
      kind: "add_node", parentSequenceId: first.definition.body.id, index: 1,
      nodeWithoutId: usage === "tool"
        ? { kind: "tool", title: "Inspect", onFailure: "stop", operation, controls: {} }
        : { ...agent, title: "Inspect", tools: [{ operation, usage }] },
    });
    await studio.replaceGrant({
      automationId, expectedGrantRevision: 0, mode: "full_access",
      operations: [operation], actionId: "explicit-plugin-grant",
    });
    await studio.publish(automationId, draft.revision);

    installed = false;
    const run = await studio.runNow(automationId);
    await fixture.scheduler.tick();
    await expect.poll(async () => (await studio.getRun(run.id)).status,
      { timeout: 8_000, interval: 10 }).toBe("failed");
    expect(await studio.getRun(run.id)).toMatchObject({ error: "automation_contract_changed" });

    const revised = await studio.updateDraft(automationId, draft.revision, {
      kind: "update_definition", patch: { title: "Retained plugin reference" },
    });
    const nodeId = draft.definition.body.children[1]!.id;
    const path = `nodes.${nodeId}.${usage === "tool" ? "operation" : "tools.0"}`;
    const missing = expect.objectContaining({ code: "automation_operation_unavailable", path });
    await expect(studio.publish(automationId, revised.revision))
      .rejects.toMatchObject({ issues: expect.arrayContaining([missing]) });
    expect(fixture.invoke).not.toHaveBeenCalled();
    expect(fixture.invokeRaw).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    const repaired = await studio.updateDraft(automationId, revised.revision, usage === "tool"
      ? { kind: "remove_node", nodeId }
      : { kind: "update_node", nodeId, patch: { tools: [] } });
    expect(await studio.validate(automationId)).toEqual([]);
    expect(await studio.getPublishedDefinition(automationId)).toEqual(draft.definition);
    const grant = await studio.getGrant(automationId);
    expect(grant?.operations).toEqual([operation]);
    await studio.replaceGrant({
      automationId, expectedGrantRevision: grant!.grantRevision, mode: "full_access",
      operations: [], actionId: "confirm-removal",
    });
    await studio.publish(automationId, repaired.revision);
    expect(await studio.getPublishedDefinition(automationId)).toEqual(repaired.definition);
    await expect(studio.rerun(run.id, "original-revision", true))
      .rejects.toMatchObject({ issues: expect.arrayContaining([missing]) });
    expect(execute).not.toHaveBeenCalled();
  },
  20_000,
);
