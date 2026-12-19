import { afterEach, expect, test, vi } from "vitest";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { resolveRegisteredToolCapabilityCatalog } from "../adapters/registered-tool-worker-capabilities/catalog.js";
import { getCodeModeOperationIds, getCodeModeOperationSpecs } from "../capabilities/code-mode/request-registry.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { CORE_TOOL_CONTRACTS } from "../capabilities/core-tool-contracts.js";
import { createSchedulingToolModule } from "../capabilities/scheduling/tool-module.js";
import type { ToolApprovalController } from "../ports.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const action = "set_schedule_reasoning";
const budget = { reasoningMode: "budget", reasoningBudgetTokens: 128 };
const details = { title: "Reminder", prompt: "Check the list", timeZone: "UTC" };
const originalTime = "2099-01-12T10:00:00.000Z";

async function fixture() {
  const f = await createSchedulerRuntimeFixture();
  cleanups.push(f.dispose);
  const models = f.config.models!;
  models.providers!.local.type = "llamacpp";
  models.profiles!["scheduled-model"].supportsThinking = true;
  models.providers!.cloud = { type: "openai" };
  models.profiles!.cloud = {
    provider: "cloud", model: "cloud", supportsThinking: true, contextWindowTokens: 64000,
  };
  const module = createSchedulingToolModule(f.scheduler, f.config, async () => undefined);
  const registry = createConfiguredToolRegistry(f.config, [module]);
  const requestToolApproval = vi.fn<ToolApprovalController["requestToolApproval"]>(
    async () => ({ approved: true }),
  );
  let approvalId = 0;

  function caller(profileId: string, currentSessionId = "session") {
    const executor = createRegisteredToolNormalInvocationExecutor({
      registrations: registry.listNormalInvocations!(), toolRegistry: registry,
      requestId: "reasoning-" + currentSessionId, abortSignal: new AbortController().signal,
      toolPermissionMode: "ask", toolApprovalController: { requestToolApproval },
      nextApprovalId: () => "approval-" + ++approvalId,
      sharedState: {
        currentSessionId,
        requestContext: {
          agentMode: "fast", toolPermissionMode: "ask", modelPreference: { profileId, scope: "all" },
        },
      },
    });
    function call(id: string, controls: Record<string, unknown>) {
      const operation = executor.operations.find(entry => entry.operation.operationId === id);
      if (!operation) throw new Error("Missing schedule operation " + id);
      return { handle: operation.handle, controls };
    }
    return {
      execute: (id: string, controls: Record<string, unknown>) => executor.execute(call(id, controls)),
      async resume(id: string, controls: Record<string, unknown>) {
        const prepared = await executor.prepare(call(id, controls));
        if (prepared.status !== "prepared") throw new Error(prepared.message);
        expect(prepared.approvalRequest).toBeDefined();
        const restored = await executor.restore(JSON.parse(JSON.stringify(prepared.snapshot)));
        if (restored.status !== "prepared") throw new Error(restored.message);
        expect(restored.approvalRequest).toEqual(prepared.approvalRequest);
        expect(restored.acceptedControls).toEqual(controls);
        expect(await restored.execute()).toMatchObject({ status: "executed", result: { ok: true } });
      },
    };
  }
  return { ...f, registry, models, caller, requestToolApproval };
}

test("only the explicit reasoning action offers reasoning controls to the model", async () => {
  const { registry } = await fixture();
  const { descriptors } = resolveRegisteredToolCapabilityCatalog(registry, false);
  const ordinary = descriptors.filter(({ capabilityId }) => /^(create_|update(?:_|$))/.test(capabilityId));
  expect(ordinary.map(item => item.capabilityId)).toEqual(
    expect.arrayContaining(["create_once", "update", "update_once"]),
  );
  for (const { controls, capabilityId } of ordinary) {
    expect(controls.properties, capabilityId).not.toHaveProperty("reasoningMode");
    expect(controls.properties, capabilityId).not.toHaveProperty("reasoningBudgetTokens");
  }
  const selected = descriptors.find(item => item.capabilityId === action)!;
  expect(selected.effect).toBe("mutation");
  expect([...selected.controls.required].sort()).toEqual(["jobId", "reasoningMode"]);
  expect(Object.keys(selected.controls.properties).sort()).toEqual(["jobId", "reasoningBudgetTokens", "reasoningMode"]);
});

test("Code Mode exposes an eligible plugin read but no native schedule schemas, even by explicit ID", async () => {
  const { scheduler, config } = await fixture();
  const schedules = createSchedulingToolModule(scheduler, config, async () => {});
  const { codeMode } = CORE_TOOL_CONTRACTS;
  const unused = vi.fn();
  const registry = createConfiguredToolRegistry(undefined, [
    schedules,
    {
      definition: { name: codeMode.name, routingCapability: "semantic_lookup" },
      normalInvocation: codeMode.normalInvocation, implementation: unused,
    },
    {
      definition: { name: "lookup", pluginName: "fixture", routingCapability: "semantic_lookup" },
      normalInvocation: { version: 1, operations: [{
        operationId: "read_title", summary: "Read a title.", effect: "read_only", approval: "request_policy",
        input: { type: "object", properties: {}, required: [], additionalProperties: false },
      }] },
      implementation: unused,
    },
  ]);
  const ids = schedules.normalInvocation.operations.map(op => op.operationId);
  expect(ids).toEqual(expect.arrayContaining(["get", "list", "create_once", "update", action]));
  expect(getCodeModeOperationIds(registry, "full_plus")).toEqual(["read_title"]);
  const specs = getCodeModeOperationSpecs(registry, "full_plus", [...ids, "read_title"]);
  expect(specs.map(spec => spec.operationId)).toEqual(["read_title"]);
});

test("saved create and update approvals can still carry explicit reasoning controls", async () => {
  const f = await fixture();
  const owner = f.caller("scheduled-model");
  await owner.resume("create_once", { ...details, at: originalTime, ...budget });
  const [job] = await f.scheduler.list();
  expect(job.reasoningPreference).toEqual({ profileId: "scheduled-model", mode: "budget", budgetTokens: 128 });
  await owner.resume("update", { jobId: job.id, reasoningMode: "off" });
  expect((await f.scheduler.get(job.id))?.reasoningPreference).toEqual({ profileId: "scheduled-model", mode: "off" });
  expect(f.requestToolApproval).toHaveBeenCalledTimes(2);
});

test("a different chat sets the saved model's budget and moving the time preserves it", async () => {
  const f = await fixture();
  const job = await f.scheduler.create({
    ...details, sessionId: "session", toolPermissionMode: "ask", agentMode: "deep",
    modelProfileId: "scheduled-model", schedule: { kind: "once", at: originalTime },
  });
  const editor = f.caller("cloud", "another-chat");
  const target = { jobId: job.id, ...budget };
  expect(await editor.execute(action, { ...target, modelProfileId: "cloud" })).toMatchObject({ status: "rejected" });
  expect(f.requestToolApproval).not.toHaveBeenCalled();
  f.requestToolApproval.mockResolvedValueOnce({ approved: false });
  expect(await editor.execute(action, target)).toMatchObject({ status: "rejected", code: "tool_approval_rejected" });
  expect(await f.scheduler.get(job.id)).toEqual(job);
  await editor.resume(action, target);
  const saved = {
    sessionId: job.sessionId, agentMode: "deep", toolPermissionMode: "ask", modelProfileId: "scheduled-model",
    reasoningPreference: { profileId: "scheduled-model", mode: "budget", budgetTokens: 128 },
  };
  expect(await f.scheduler.get(job.id)).toMatchObject({ ...saved, schedule: job.schedule });
  const at = "2099-01-12T11:00:00.000Z";
  const moved = await editor.execute("update_once", { jobId: job.id, at });
  if (moved.status !== "executed") throw new Error(moved.message);
  expect(moved.result.ok).toBe(true);
  expect(JSON.parse(moved.result.content)).toMatchObject({
    id: job.id, supportsReasoningBudget: true, reasoningPreference: saved.reasoningPreference,
  });
  expect(await f.scheduler.get(job.id)).toMatchObject({ ...saved, schedule: { kind: "once", at }, nextRunAt: at });
  await f.scheduler.update(job.id, { toolPermissionMode: "full_access" });
  const elevated = await f.scheduler.get(job.id);
  f.requestToolApproval.mockClear();
  expect(await editor.execute(action, { jobId: job.id, reasoningMode: "off" })).toMatchObject({ status: "rejected" });
  expect(f.requestToolApproval).not.toHaveBeenCalled();
  expect(await f.scheduler.get(job.id)).toEqual(elevated);
  expect(f.invoke).not.toHaveBeenCalled();
});

test("a capable caller cannot set an unsupported target budget but can restore inheritance", async () => {
  const f = await fixture();
  const owner = f.caller("scheduled-model");
  await owner.resume("create_once", { ...details, at: originalTime, ...budget });
  const [job] = await f.scheduler.list();
  f.models.profiles!.editor = { ...f.models.profiles!["scheduled-model"] };
  f.models.profiles!["scheduled-model"].provider = "cloud";
  const editor = f.caller("editor", "another-chat");
  const listed = await editor.execute("list", {});
  if (listed.status !== "executed") throw new Error(listed.message);
  expect(listed.result.ok).toBe(true);
  expect(JSON.parse(listed.result.content).jobs).toMatchObject([{ id: job.id, supportsReasoningBudget: false }]);
  expect(await editor.execute(action, { ...budget, jobId: job.id, reasoningBudgetTokens: 256 })).toMatchObject({
    status: "executed", result: { ok: false, error: expect.stringContaining("reasoning_budget_unsupported") },
  });
  expect(await f.scheduler.get(job.id)).toEqual(job);
  expect(await editor.execute(action, { jobId: job.id, reasoningMode: "inherit" })).toMatchObject({
    status: "executed", result: { ok: true },
  });
  const cleared = await f.scheduler.get(job.id);
  expect(cleared?.reasoningPreference).toBeUndefined();
  expect(cleared).toMatchObject({
    modelProfileId: job.modelProfileId, sessionId: job.sessionId, toolPermissionMode: "ask", schedule: job.schedule,
  });
});
