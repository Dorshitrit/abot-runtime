import { afterEach, expect, it } from "vitest";
import type WebSocket from "ws";
import type { ChatMessage } from "../../model-gateway/types.js";
import { compileAutomationGraph } from "../automations/graph-validation.js";
import { AUTOMATION_AUTHORING_REFERENCE } from "../capabilities/automation-builder/authoring-reference.js";
import type { readAutomationAuthoringCatalogIndex } from "../capabilities/automations/authoring-catalog.js";
import type { readAutomationAuthoringPreparation } from "../capabilities/automations/authoring-preparation.js";
import { completeAuthoringPlan, createCompleteAuthoringFixture } from "./support/automation-complete-authoring-fixture.js";
import { restorePlannerWorkerReceipts as restoreWorkerReceipts } from "./support/planner-worker-receipts.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";

type Fixture = Awaited<ReturnType<typeof createCompleteAuthoringFixture>>;
type Catalog = Awaited<ReturnType<typeof readAutomationAuthoringCatalogIndex>>;
type Prepared = Awaited<ReturnType<typeof readAutomationAuthoringPreparation>>;
type Receipt = { automationId: string; revision: number; operationRefs: string[] };
const fixtures: Fixture[] = [];
const prompt = "Create a Studio draft that inventories existing articles, plans up to three research queries, searches, writes one sourced technology article and saves it in a new file. Leave timing and activation to me.";
const objective = "Save and validate one connected five-step Studio draft; do not run, grant or publish it.";
const workerResult = "Saved and validated the connected draft. It remains manual and has no grant or scheduled job.";
const answer = "The connected draft is ready. Set its timing and grant permissions before publishing.";
const wantedOperations = ["search_local_files", "search_many", "write_complete_file"];

function capsule<T>(messages: readonly ChatMessage[], kind: string): T {
  const found = [...messages].reverse().find(({ content }) => content.startsWith(`{"kind":"${kind}"`));
  expect(found, `missing ${kind}`).toBeDefined();
  return JSON.parse(found!.content) as T;
}

function exactReceipt<T>(messages: readonly ChatMessage[], capabilityId: string): T {
  const view = capsule<{ results: { capabilityId: string;
    adapterResult: { result: { content: string } } }[] }>(messages, "runtime_request_tool_results_v1");
  expect(view).toMatchObject({ authority: "reference_data", coverage: { kind: "call", callId: "call-2" } });
  const receipt = view.results.find((result) => result.capabilityId === capabilityId);
  expect(receipt).toMatchObject({ callId: "call-2", outcome: "succeeded",
    adapterResult: { kind: "registered_tool_execution_result_v1", result: { ok: true } } });
  return JSON.parse(receipt!.adapterResult.result.content) as T;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

it("carries scoped catalog evidence through the full SUPER draft-authoring chain", async () => {
  const fixture = await createCompleteAuthoringFixture("supervisor-worker-v1");
  fixtures.push(fixture);
  const phases: string[] = [];
  let supervisorTurns = 0;
  let workerTurns = 0;
  let prepared: Prepared | undefined;
  let created: Receipt | undefined;
  let workerEvidence: unknown;
  let modelProfileId: string | undefined;
  const savedResult = () => `${workerResult} Automation ${created!.automationId}; revision ${created!.revision}.`;
  const decision = (value: unknown) => ({ text: JSON.stringify({ decision: value }), meta: {} });
  fixture.invoke.mockImplementation(withSupervisorPreparation(async (input) => {
    const messages = input.messages as readonly ChatMessage[];
    phases.push(String(input.modelStep));
    if (input.modelStep === "supervisor.decision") {
      supervisorTurns += 1;
      expect(messages.filter(({ role, content }) => role === "user" && content === prompt)).toHaveLength(1);
      if (supervisorTurns === 1) return decision({ action: "create_plan",
        acknowledgement: "I will prepare and validate the draft without activating it.",
        plan: { summary: objective, items: [{ workerCapabilityScope: { catalogGroupIds: ["automations"] }, title: "Author the connected draft", objective }] },
      });
      expect(supervisorTurns).toBe(2);
      const child = capsule<{ summary: string }>(messages, "runtime_child_result");
      expect(child).toMatchObject({
        callerCallId: "call-1", childCallId: "call-2", roleId: "worker", outcome: "completed",
        workReceipt: { kind: "work_result_v1", producerCallId: "call-2" },
        workLineage: { capabilityExecutionIds: ["capability-execution-1", "capability-execution-2",
          "capability-execution-3", "capability-execution-4"] },
      });
      const report = JSON.parse(child.summary);
      expect(report).toMatchObject({ kind: "runtime_worker_execution_report_v1",
        assessment: { established: savedResult(), requiresExecution: false } });
      const restored = restoreWorkerReceipts(input, ["browse_catalog", "create_automation_draft"]);
      expect(restored).toEqual(workerEvidence);
      const evidence = capsule<{ results: unknown[] }>(messages, "runtime_request_tool_results_v1");
      expect(evidence.results).toMatchObject([
        { capabilityId: "browse_catalog", outcome: "succeeded" },
        { capabilityId: "prepare_draft", outcome: "succeeded" },
        { capabilityId: "create_automation_draft", outcome: "succeeded" },
        { capabilityId: "validate_draft", outcome: "succeeded" },
      ]);
      expect(JSON.stringify(evidence)).toContain(created!.automationId);
      expect(JSON.stringify(input.format)).not.toContain('"reviewer"');
      return decision({ action: "respond" });
    }
    if (input.modelStep === "worker.decision") {
      if (workerTurns === 4) {
        expect(exactReceipt(messages, "validate_draft")).toEqual({ issues: [] });
        workerEvidence = capsule(messages, "runtime_request_tool_results_v1");
        return workerFusedReply(input, { action: "return_result" }, savedResult());
      }
      workerTurns += 1;
      if (workerTurns === 1) return workerFusedReply(input, { action: "invoke_capability", capabilityId: "browse_catalog",
        intent: "Discover future workflow operations for the requested draft.", selectionControls: { offset: 0 } });
      if (workerTurns === 2) {
        const catalog = exactReceipt<Catalog>(messages, "browse_catalog");
        expect(catalog.catalogScope).toEqual({ kind: "pre_draft" });
        expect(catalog.permissions).toEqual(AUTOMATION_AUTHORING_REFERENCE.permissions);
        expect(catalog.nextOffset).toBeNull();
        const selected = catalog.operations.items.filter(({ operationId }) => wantedOperations.includes(operationId));
        expect(selected).toHaveLength(3);
        expect(selected.every(({ granted }) => !granted)).toBe(true);
        expect(await fixture.service.list()).toEqual([]);
        modelProfileId = catalog.models.items[0]!.id;
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: "prepare_draft",
          intent: "Read only the three selected contracts and authoring reference.",
          selectionControls: { operationRefs: selected.map(({ ref }) => ref) } });
      }
      if (workerTurns === 3) {
        prepared = exactReceipt<Prepared>(messages, "prepare_draft");
        expect(prepared).toMatchObject({ catalogScope: { kind: "pre_draft" },
          grantsPermissions: false, executesWorkflow: false,
          authoringReference: { permissions: AUTOMATION_AUTHORING_REFERENCE.permissions } });
        expect(prepared.operations.map(({ operationId }) => operationId).sort()).toEqual([...wantedOperations].sort());
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: "create_automation_draft",
          intent: "Save the requested connected draft.", authoringObjective: objective,
          selectionControls: { title: "Reviewed technology draft" } });
      }
      if (workerTurns === 4) {
        created = exactReceipt<Receipt>(messages, "create_automation_draft");
        expect(created.revision).toBe(1);
        expect([...created.operationRefs].sort()).toEqual(prepared!.operations.map(({ ref }) => ref).sort());
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: "validate_draft",
          intent: "Validate the exact saved draft.", selectionControls: { automationId: created.automationId } });
      }
      throw new Error("unexpected_worker_selection_after_validation");
    }
    if (input.modelStep === "tool_payload.raw") {
      expect(prepared).toBeDefined();
      expect(await fixture.service.list()).toEqual([]);
      const prefix = "Canonical runtime context:\n";
      const source = messages.find(({ content }) => content.startsWith(prefix));
      expect(source).toBeDefined();
      const context = JSON.parse(source!.content.slice(prefix.length));
      expect(context).toMatchObject({ worker: { callId: "call-2", parentCallId: "call-1", objective },
        acceptedCapability: { capabilityId: "create_automation_draft", authoringObjective: objective,
          controls: { title: "Reviewed technology draft" } } });
      expect(context).not.toHaveProperty("root");
      const preparation = context.settledCapabilityResults.find(
        (result: { capabilityId: string }) => result.capabilityId === "prepare_draft");
      expect(preparation).toMatchObject({ callId: "call-2", outcome: "succeeded" });
      expect(JSON.parse(preparation.adapterResult.result.content)).toEqual(prepared);
      expect(messages.filter(({ role, content }) => role === "user" && content === prompt)).toHaveLength(0);
      return { text: JSON.stringify(completeAuthoringPlan(modelProfileId!)), meta: {} };
    }
    expect(input.modelStep).toBe("supervisor.response");
    return { text: answer, meta: {} };
  }));

  const events: Record<string, unknown>[] = [];
  await fixture.application.requests.handle({ send(value: string) { events.push(JSON.parse(value)); } } as unknown as WebSocket, {
    type: "run_request", requestId: "super-automation-authoring", sessionId: "session", text: prompt,
    agentMode: "reasoning", modelPreference: { profileId: "scheduled-model", scope: "all" },
    toolPermissionMode: "full_access",
  });
  expect(events.at(-1), JSON.stringify({ phases, terminal: events.at(-1) })).not.toMatchObject({ type: "failed" });
  expect(events).toContainEqual(expect.objectContaining({
    stage: "development_plan", item: expect.objectContaining({ id: "plan-call-1-item-1", status: "done" }),
  }));
  expect(phases).toEqual(["supervisor.decision", "worker.decision",
    "worker.decision", "worker.decision", "tool_payload.raw",
    "worker.decision", "worker.decision",
    "supervisor.decision", "supervisor.response"]);
  expect(fixture.execute.mock.calls.map(([call]) => call.params.action)).toEqual([
    "browse_catalog", "prepare_draft", "create_automation_draft", "validate_draft",
  ]);
  expect(await fixture.service.list()).toHaveLength(1);
  const draft = (await fixture.service.getDraft(created!.automationId))!;
  expect(draft.revision).toBe(1);
  expect(draft.definition.trigger).toEqual({ kind: "manual" });
  const compiled = compileAutomationGraph(draft.definition);
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  expect(compiled.graph.steps.map(({ node }) => node.kind)).toEqual(["tool", "agent", "tool", "agent", "tool"]);
  expect(compiled.graph.steps.map(({ dependsOn }) => dependsOn)).toEqual([
    [], ...compiled.graph.steps.slice(0, -1).map(({ node }) => [node.id]),
  ]);
  expect(await fixture.service.getGrant(created!.automationId)).toBeNull();
  expect(await fixture.scheduler.getAutomationJob(created!.automationId)).toBeNull();
  expect(await fixture.service.listRuns(created!.automationId)).toEqual([]);
  expect(fixture.executeFutureTool).not.toHaveBeenCalled();
  expect(fixture.invokeRaw).not.toHaveBeenCalled();
  const session = await fixture.application.services.sessions.getSessionById("session");
  expect(session?.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
});
