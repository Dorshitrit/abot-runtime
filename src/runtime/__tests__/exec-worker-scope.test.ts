import { afterEach, expect, test } from "vitest";
import { requiresRegisteredToolActionApproval } from "../adapters/registered-tool-normal-invocations/execution/approval.js";
import { createRegisteredToolWorkerCapabilityProvider } from "../adapters/registered-tool-worker-capabilities.js";
import { restrictToolRegistryToRequestMode } from "../capabilities/request-permission-tool-registry.js";
import { projectWorkerCapabilityScope } from "../orchestration/worker-capabilities/scope.js";
import type { ToolPermissionMode } from "../ports.js";
import { createExecApprovalFixture } from "./support/exec-sensitive-approval-fixture.js";
import { disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";

afterEach(disposeCompositionFixtures);

async function superCatalog(mode: ToolPermissionMode, deny: string[] = []) {
  const fixture = await createExecApprovalFixture();
  const tools = restrictToolRegistryToRequestMode(
    fixture.registry,
    mode,
    { deny },
    "supervisor-worker-v1",
  );
  const provider = createRegisteredToolWorkerCapabilityProvider({
    getRequestToolRegistry: () => tools,
    requestId: "exec-worker-scope",
    sessionId: "exec-worker-scope",
    abortSignal: fixture.controller.signal,
    toolPermissionMode: mode,
    nextApprovalId: () => "unused",
  });
  function operations(group: string) {
    return projectWorkerCapabilityScope({
      entries: provider.getDescriptors(),
      descriptorOf: (descriptor) => descriptor,
      scope: { catalogGroupIds: [group] },
    }).filteredCapabilityIds;
  }
  return { tools, operations };
}

test("a SUPER write-only Worker can wait for a command it starts", async () => {
  const { operations } = await superCatalog("full_plus");
  const family = ["cancel_process", "execute_command", "wait_for_process"];
  expect([...operations("write")].sort()).toEqual(family);
  expect([...operations("exec")].sort()).toEqual(family);
  expect([...operations("read")].sort()).toEqual([
    "execute_command",
    "wait_for_process",
  ]);
  expect(operations("approval_fixture")).toEqual(["read_approval_fixture"]);
});

test("write scope cannot restore a model-denied wait operation", async () => {
  const { operations, tools } = await superCatalog("full_plus", [
    "exec.exec_wait",
  ]);
  expect(operations("write")).toContain("execute_command");
  expect(operations("write")).not.toContain("wait_for_process");
  await expect(
    tools.execute({
      tool: "exec_wait",
      params: { process_id: "unavailable", cursor: 1 },
    }),
  ).resolves.toMatchObject({
    ok: false,
    errorCode: "tool_model_policy_denied",
  });
});

test.each([
  { mode: "ask", requiresApproval: true },
  { mode: "full_access", requiresApproval: true },
  { mode: "full_plus", requiresApproval: false },
] as const)(
  "write scope keeps $mode approval policy for waiting",
  async ({ mode, requiresApproval }) => {
    const { operations, tools } = await superCatalog(mode);
    expect(operations("write")).toContain("wait_for_process");
    const registration = tools.listNormalInvocations!().find(
      (entry) => entry.toolName === "exec_wait",
    )!;
    const operation = registration.contract.operations.find(
      (entry) => entry.operationId === "wait_for_process",
    )!;
    const bound = { registration, operation };
    expect(requiresRegisteredToolActionApproval(mode, bound, bound)).toBe(
      requiresApproval,
    );
  },
);
