import { expect, vi } from "vitest";
import type { ModelGatewayClient } from "../../ports.js";
import { readHandoffCapsule } from "./system-target-handoff-script.js";
import { withSupervisorPreparation } from "./supervisor-model-phases.js";
import { workerFusedReply } from "./worker-evidence-script.js";

export const MEDIA_FINAL = "The two-pixel fixture was observed.";
export type MediaPolicy = "execution-agent-v1" | "supervisor-worker-v1";

export function createMediaRequestScript(policy: MediaPolicy) {
  const turns = new Map<string, number>();
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
    const step = input.modelStep!;
    const turn = (turns.get(step) ?? 0) + 1;
    turns.set(step, turn);
    const reply = (decision: unknown) => ({ text: JSON.stringify({ decision }), meta: {} });
    if (step === "capability.controls") return reply(policy === "execution-agent-v1"
      ? { invocations: { invocation_1: { disposition: "execute", controls: {} } } }
      : { action: "invoke_capability", controls: {} });
    if (step === "execution.decision") {
      if (turn === 1) return reply({ action: "search_tools", query: "capture_fixture" });
      if (turn === 2) return reply({ action: "invoke_capability", capabilityId: "capture_fixture", workingDirectory: "." });
      expect(turn).toBe(3);
      return reply({ action: "respond" });
    }
    if (step === "supervisor.decision") {
      if (turn === 1) return reply({ action: "create_plan", plan: { summary: "Inspect the fixture.",
        items: [{ workerCapabilityScope: { catalogGroupIds: ["fixture"] }, title: "Inspect fixture", objective: "Inspect the fixture." }] } });
      expect(turn).toBe(2);
      expect(readHandoffCapsule(input, "runtime_child_result")).toMatchObject({
        roleId: "worker", outcome: "completed", summary: expect.stringContaining(MEDIA_FINAL),
      });
      return reply({ action: "respond" });
    }
    if (step === "worker.decision") {
      const assignment = readHandoffCapsule(input, "runtime_worker_evidence_assignment_v1");
      if (turn === 1) return workerFusedReply(input, {
        action: "invoke_capability", capabilityId: "capture_fixture", intent: "Observe the fixture.",
      });
      expect(turn).toBe(2);
      expect(assignment.evidenceRefs).toHaveLength(1);
      return workerFusedReply(input, { action: "return_result" }, MEDIA_FINAL);
    }
    if (["execution.response", "supervisor.response"].includes(step))
      return { text: MEDIA_FINAL, meta: {} };
    throw new Error(`Unexpected media fixture model step: ${step}`);
  }));
  return { invoke, invokeRaw: vi.fn(async () => { throw new Error("No live/raw provider in media fixture"); }) };
}
