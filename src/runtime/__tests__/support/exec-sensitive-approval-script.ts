import { expect, vi } from "vitest";
import type { ModelGatewayClient } from "../../ports.js";
import type { ExecRequestPolicy } from "./exec-command-request-script.js";
import { workerFusedReply } from "./worker-evidence-script.js";
import { withSupervisorPreparation } from "./supervisor-model-phases.js";

export const EXEC_APPROVAL_FINAL = "The requested fixture actions settled.";
export type ApprovalScriptAction = Readonly<{
  capabilityId: string;
  controls: Readonly<Record<string, unknown>>;
  operationObjective?: string;
}>;

function approvalActionSelection(action: ApprovalScriptAction) {
  if (action.operationObjective) {
    return { operationObjective: action.operationObjective, controlsEvidenceExecutionIds: [] };
  }
  return Object.keys(action.controls).length ? { selectionControls: action.controls } : {};
}

export function createExecApprovalScript(
  policy: ExecRequestPolicy,
  actions: readonly ApprovalScriptAction[],
  catalogGroup: string,
) {
  let selectedActions = 0;
  let supervisorTurns = 0;
  let searchedForAction = -1;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
    if (input.modelStep === "worker.result")
      return { text: EXEC_APPROVAL_FINAL, meta: {} };
    if (input.modelStep === "execution.response")
      return { text: EXEC_APPROVAL_FINAL, meta: {} };
    if (input.modelStep === "supervisor.response")
      return {
        text: input.format
          ? JSON.stringify({ memoryCandidates: [] })
          : EXEC_APPROVAL_FINAL,
        meta: {},
      };
    if (input.modelStep === "capability.controls") {
      const action = actions[selectedActions - 1];
      expect(action, "unexpected controls refinement").toBeDefined();
      const controls = action!.controls;
      const decision = policy === "execution-agent-v1"
        ? { invocations: { invocation_1: { disposition: "execute", controls } } }
        : { action: "invoke_capability", controls };
      return { text: JSON.stringify({ decision }), meta: {} };
    }
    if (input.modelStep === "supervisor.decision") {
      supervisorTurns += 1;
      const decision =
        supervisorTurns === 1
          ? {
              action: "invoke_role",
              roleId: "worker",
              objective: "Perform the exact fixture actions.",
              workerCapabilityScope: { catalogGroupIds: [catalogGroup] },
              acknowledgement: "I will perform the fixture actions.",
            }
          : { action: "respond" };
      return { text: JSON.stringify({ decision }), meta: {} };
    }
    if (input.modelStep === "execution.decision") {
      const next = actions[selectedActions];
      if (next && searchedForAction !== selectedActions && !JSON.stringify(input.format).includes(JSON.stringify(next.capabilityId))) {
        searchedForAction = selectedActions;
        return {
          text: JSON.stringify({
            decision: {
              action: "search_tools",
              query: next.capabilityId,
            },
          }),
          meta: {},
        };
      }
    } else expect(input.modelStep).toBe("worker.decision");
    const action = actions[selectedActions];
    const decision = action
      ? {
          action: "invoke_capability",
          capabilityId: action.capabilityId,
          ...(policy === "execution-agent-v1"
            ? {
                ...approvalActionSelection(action),
                ...(selectedActions === 0 ? { workingDirectory: "." } : {}),
              }
            : {
                intent: "Perform the exact fixture action.",
                ...(action.operationObjective ? { operationObjective: action.operationObjective } : {}),
              }),
        }
      : {
          action: policy === "execution-agent-v1" ? "respond" : "return_result",
        };
    if (action) selectedActions += 1;
    return policy === "supervisor-worker-v1" ? workerFusedReply(input, decision)
      : { text: JSON.stringify({ decision }), meta: {} };
  }));
  return {
    invoke,
    invokeRaw: vi.fn<ModelGatewayClient["invokeRaw"]>(async () => {
      throw new Error("approval fixture must not call a raw or live model");
    }),
  };
}
