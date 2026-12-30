import { describe, expect, test, vi } from "vitest";
import { createSuperWorkerSteeringFixture } from "./support/super-worker-steering-fixture.js";

import {
  EXECUTION_AGENT_V1_EXECUTION_POLICY,
  resolveRequestExecutionPolicy,
  SUPERVISOR_WORKER_V1_EXECUTION_POLICY,
} from "../request/role-executor-composition.js";
import type { RequestExecutionPolicyId } from "../config/model-execution-policy.js";

describe("request execution policy composition", () => {
  test("binds omitted and explicit supervisor-worker-v1 selection to one policy", () => {
    expect(resolveRequestExecutionPolicy()).toBe(
      SUPERVISOR_WORKER_V1_EXECUTION_POLICY,
    );
    expect(resolveRequestExecutionPolicy("supervisor-worker-v1")).toBe(
      SUPERVISOR_WORKER_V1_EXECUTION_POLICY,
    );
    expect(SUPERVISOR_WORKER_V1_EXECUTION_POLICY).toMatchObject({
      authority: {
        id: "supervisor-worker-v1",
        version: 3,
        definitionHash:
          "sha256:f4283b1d3f8f86bba0177475d9368137f39eca54d452a06668c844f4173791c5",
        rootContractId: "supervisor",
        availableSubordinateContractIds: ["planner", "worker", "reviewer"],
        capabilityAuthorities: ["root", "worker"],
      },
      rootContract: { contractId: "supervisor" },
      roleExecutors: { roleIds: ["worker"] },
    });
    expect(SUPERVISOR_WORKER_V1_EXECUTION_POLICY.authority).not.toHaveProperty(
      "modelWorkPlanAuthority",
    );
    expect(Object.isFrozen(SUPERVISOR_WORKER_V1_EXECUTION_POLICY)).toBe(true);
  });

  test.each(["reviewer", "planner"] as const)("SUPER retains historical %s identity without dispatching it", async roleId => {
    const invoke = vi.fn();
    const { request, callerCall, ledger } = await createSuperWorkerSteeringFixture("supervisor", invoke);
    const head = ledger.current();
    expect(head.policy.authority.availableSubordinateContractIds).toContain(roleId);
    await expect(request.executionPolicy.roleExecutors.invokeChild({
      requestId: request.requestId, context: request, ledger, callerCall, expectedHead: head,
      roleId, objective: "Inspect completed work.", turnCount: 1,
    })).rejects.toThrow("child_executor_not_registered");
    expect(ledger.current()).toBe(head);
    expect(invoke).not.toHaveBeenCalled();
  });

  test("binds execution-agent-v1 to advisory roles with root-only capability authority", () => {
    expect(resolveRequestExecutionPolicy("execution-agent-v1")).toBe(
      EXECUTION_AGENT_V1_EXECUTION_POLICY,
    );
    expect(EXECUTION_AGENT_V1_EXECUTION_POLICY).toMatchObject({
      authority: {
        id: "execution-agent-v1",
        version: 2,
        definitionHash:
          "sha256:6540b2aee97b80e16531cdb9fbdc762dd18db5bb7cd7d76cb0fe73f9a50bdeea",
        rootContractId: "execution_agent",
        availableSubordinateContractIds: ["planner", "reviewer"],
        capabilityAuthorities: ["root"],
        modelWorkPlanAuthority: "root",
        terminalTextMode: "exact",
      },
      rootContract: {
        contractId: "execution_agent",
        decisionModelStep: "execution.decision",
        responseModelStep: "execution.response",
      },
      roleExecutors: { roleIds: ["planner", "reviewer"] },
    });
    expect(Object.isFrozen(EXECUTION_AGENT_V1_EXECUTION_POLICY)).toBe(true);
  });

  test("rejects an unregistered policy without fallback", () => {
    expect(() =>
      resolveRequestExecutionPolicy(
        "unregistered-policy" as RequestExecutionPolicyId,
      ),
    ).toThrow("execution_policy_not_registered:unregistered-policy");
  });
});
