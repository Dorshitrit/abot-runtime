import { expect, test } from "vitest";
import { runRequestRunner } from "../request/runner.js";
import { createInvalidOutputRequest, readInvalidOutputCapsules } from "./support/invalid-output-request.js";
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
