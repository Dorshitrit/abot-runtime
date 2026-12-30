import { expect, test } from "vitest";
import { runRequestRunner } from "../request/runner.js";
import { buildSupervisorPlanGuidance } from "../steps/supervisor-decision/role-guidance.js";
import { readModelMessages } from "./support/semantic-compaction-model-fixture.js";
import { createInvalidOutputRequest, readInvalidOutputCapsules, type InvalidOutputModelInput } from "./support/invalid-output-request.js";
import { plannedTask } from "./support/supervisor-planned-task.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

const followUp = "Complete the source notes";
const respond = { action: "respond" };
const firstBatch = [
  { status: "blocked", resultRef: "result-1" },
  { status: "returned", resultRef: "result-2" },
];
const extended = [...firstBatch, { status: "returned", resultRef: "result-3" }];

test.each([
  { decision: plannedTask("Finish notes.", followUp), batches: 2, progress: extended },
  { decision: { action: "invoke_role", roleId: "worker", objective: followUp }, batches: 1, progress: firstBatch },
  { decision: respond, batches: 1, progress: firstBatch },
])("a blocked item survives ordered dispatch and $decision.action", async ({ decision, batches, progress }) => {
  const turns: string[] = [];
  const routes: InvalidOutputModelInput[] = [];
  const items = ["Inspect the source", "Compare the notes"].map(objective => ({ title: objective, objective }));
  const initial = { action: "create_plan", plan: { summary: "Prepare notes.", items } };
  const needsWorker = decision.action !== "respond";
  const decisions = needsWorker ? [initial, decision, respond, respond] : [initial, respond, respond];

  const request = createInvalidOutputRequest(withSupervisorPreparation(async input => {
    if (input.modelStep === "supervisor.decision") {
      expect(JSON.stringify(input.format)).not.toContain("workingDirectory");
      const next = decisions[routes.length];
      if (!next) throw new Error("Unexpected Supervisor turn");
      turns.push("supervisor");
      routes.push(input);
      return { text: JSON.stringify({ decision: next }), meta: {} };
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
  }, { classifyProcedure: () => ({ requiresProcedure: true }) }));
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: "Notes complete." });
  expect(turns).toEqual([
    "supervisor", items[0]!.objective, items[1]!.objective, "supervisor",
    ...(needsWorker ? [followUp, "supervisor"] : []), "supervisor",
  ]);
  const afterBatch = routes[1]!;
  expect(readInvalidOutputCapsules(afterBatch, "runtime_child_result")).toMatchObject([
    { resultRef: "result-1", outcome: "failed" }, { resultRef: "result-2", outcome: "completed" },
  ]);
  expect(readInvalidOutputCapsules(afterBatch, "runtime_plan_progress_v1")).toMatchObject([
    { authority: "reference_data", batches: 1, items: firstBatch },
  ]);

  const entryPolicy = readModelMessages(routes[0]!.messages)[0]!;
  const resumedPolicy = readModelMessages(afterBatch.messages)[0]!;
  const opening = buildSupervisorPlanGuidance(1).join("\n");
  const remaining = buildSupervisorPlanGuidance(1, true).join("\n");
  expect(remaining).toMatch(/\S/);
  expect(entryPolicy.content).toContain(opening);
  expect(resumedPolicy.content).toContain(remaining);
  expect(resumedPolicy.content).not.toContain(opening);

  const final = routes.at(-2)!;
  const outcomes = readInvalidOutputCapsules(final, "runtime_child_result").map(child => child.outcome);
  expect(outcomes).toEqual(needsWorker ? ["failed", "completed", "completed"] : ["failed", "completed"]);
  expect(readInvalidOutputCapsules(final, "runtime_plan_progress_v1")).toMatchObject([
    { authority: "reference_data", batches, items: progress },
  ]);
  const [policy, ...history] = readModelMessages(final.messages);
  const [reminder, ...recheckedHistory] = readModelMessages(routes.at(-1)!.messages);
  expect(reminder!.role).toBe("system");
  expect(reminder!.content.startsWith(policy!.content + "\n")).toBe(true);
  expect(recheckedHistory).toEqual(history);
});
