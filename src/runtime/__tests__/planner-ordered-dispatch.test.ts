import { expect, test } from "vitest";
import { createRoleCallLedger, requireRoleCallChildReturnCommit } from "../orchestration/role-calls/index.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { runRequestRunner } from "../request/runner.js";
import { dispatchNextPlannedWorker } from "../steps/planner-decision/ordered-dispatch.js";
import { projectPlannerDecisionPlanContext } from "../steps/planner-decision/plan.js";
import { createInvalidOutputRequest, readInvalidOutputCapsules } from "./support/invalid-output-request.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

test("a blocked item stays in the final report while remaining items and follow-up work run in order", async () => {
  const turns: string[] = [];
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  const items = ["Inspect the source", "Compare the notes"].map(objective => ({ title: objective, objective }));
  const followUp = { title: "Complete the source notes", objective: "Complete the source notes" };
  const request = createInvalidOutputRequest(withSupervisorPreparation(async input => {
    if (input.modelStep === "supervisor.decision") {
      return turns.length ? reply({ action: "respond" }) : reply({
        action: "invoke_role", roleId: "planner", objective: "Prepare source notes.",
        acknowledgement: "I will prepare the source notes.",
      });
    }
    if (input.modelStep === "planner.decision") {
      expect(JSON.stringify(input.format)).not.toContain("workingDirectory");
      const [assignment] = readInvalidOutputCapsules(input, "runtime_planner_assignment");
      expect(assignment).not.toHaveProperty("workingDirectory");
      const outcomes = readInvalidOutputCapsules(input, "runtime_child_result").map(child => child.outcome);
      turns.push("planner");
      if (outcomes.length === 0) return reply({ action: "invoke_role", roleId: "worker", plan: { summary: "Prepare notes.", items } });
      if (outcomes.length === 2) {
        expect(outcomes).toEqual(["failed", "completed"]);
        return reply({ action: "invoke_role", roleId: "worker", extension: { items: [followUp] } });
      }
      expect(outcomes).toEqual(["failed", "completed", "completed"]);
      return reply({ action: "return_result", result: "The missing notes are complete." });
    }
    if (input.modelStep === "worker.decision") {
      const [assignment] = readInvalidOutputCapsules(input, "runtime_worker_assignment");
      expect(assignment).not.toHaveProperty("workingDirectory");
      turns.push(assignment!.objective);
      if (assignment!.objective === items[0]!.objective)
        return workerFusedReply(input, { action: "return_failure", reason: "The source is missing." });
      return workerFusedReply(input, { action: "return_result" }, "The assigned notes are complete.");
    }
    if (input.modelStep === "supervisor.response") return { text: "Notes complete.", meta: {} };
    throw new Error(`Unexpected step: ${input.modelStep}`);
  }));
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: "Notes complete." });
  expect(turns).toEqual(["planner", items[0]!.objective, items[1]!.objective, "planner", followUp.objective, "planner"]);
});

test("the next ordered Worker keeps the directory already bound to a saved dispatch", async () => {
  const ledger = createRoleCallLedger({
    requestId: "planner-ordered-resume",
    policy: createRequestRoleCallPolicy(resolveRequestExecutionPolicy("supervisor-worker-v1")),
  });
  await commitDependencyCommand(ledger, { authority: "runtime", type: "create_root" });
  await commitDependencyCommand(ledger, {
    authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "planner", objective: "Prepare source notes.",
  });
  const items = ["Inspect the source", "Compare the notes"].map(objective => ({
    title: objective, objective, workerCapabilityScope: null,
  }));
  await commitDependencyCommand(ledger, {
    authority: "active_role", type: "open_child", callerCallId: "call-2",
    roleId: "worker", objective: items[0]!.objective, workingDirectory: "notes/active",
    plannerPlan: { mode: "declare", plan: { summary: "Prepare notes.", items }, selectedItemIndexes: [0] },
  });
  const returned = await ledger.apply({
    expectedHead: ledger.current(),
    command: { authority: "runtime", type: "return_child", callerCallId: "call-2", childCallId: "call-3",
      outcome: "completed", summary: "The source was inspected." },
  });
  if (!returned.ok) throw new Error(returned.code);
  const call = returned.head.state.calls.find(frame => frame.callId === "call-2")!;
  const plan = projectPlannerDecisionPlanContext({ ledger, call });
  const next = dispatchNextPlannedWorker(returned.head, call, plan, requireRoleCallChildReturnCommit(returned));
  expect(next).toMatchObject({ roleId: "worker", objective: items[1]!.objective, workingDirectory: "notes/active" });
});
