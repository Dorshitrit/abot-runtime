import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { projectSuperDependencyObservations } from "../context/super-dependency-observations.js";
import { withSuperFileWriteEvidence } from "../context/super-file-write-evidence.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { visibleDependencyWrites } from "../context/super-visible-write-dependencies.js";
import { readSuperWorkerCompactionSidecar } from "../context/super-worker-compaction-sidecar.js";
import { projectBoundWorkerContent } from "../context/super-worker-content-references.js";
import { projectWorkerDecisionEvidence } from "../context/super-worker-decision-evidence.js";
import { projectSingleCopyWorkerReportView } from "../context/super-worker-report-observation-view.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { projectRoleCallDependencyResults, type RoleCallFrame, type RoleCallLedger } from "../orchestration/role-calls/index.js";
import { issueWorkerReportBinding } from "../orchestration/role-calls/worker-report-binding.js";
import { commitDependencyCommand as commit, dependencyObservationFixture } from "./support/super-dependency-observation-fixture.js";
import { createSuperWorkerSteeringFixture } from "./support/super-worker-steering-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const writes = { paths: ["changed.txt"], omitted: 1 };

function assignment(call: RoleCallFrame, dependencyResults: readonly unknown[], overrides = {}): ChatMessage {
  return { role: "user", content: JSON.stringify({
    kind: "runtime_worker_assignment", callId: call.callId, parentCallId: call.parentCallId,
    depth: call.depth, invocationAttempt: call.activationCount, objective: call.objective, dependencyResults, ...overrides,
  }) };
}

function binding(ledger: RoleCallLedger, call: RoleCallFrame) {
  const view = projectRequestToolResults({ ledger, head: ledger.current(), callId: call.callId, modelStep: "worker.decision" });
  return readSuperWorkerCompactionSidecar(view)!;
}

test("standalone exact observations include partial failures and retain only the budgeted names on each render", async () => {
  const f = await dependencyObservationFixture({ first: { outcome: "failed" } });
  const rows = projectSuperDependencyObservations(f.head, f.call, f.dependencyResults);
  const messages = [assignment(f.call, rows), { role: "system" as const, content: "schema" }];
  const before = JSON.stringify(messages);
  const visible = visibleDependencyWrites(messages, binding(f.ledger, f.call));
  expect(visible.ids).toEqual(new Set([f.firstExecutionId, f.nestedExecutionId]));
  expect(visible.render(new Map([[f.unselectedExecutionId, writes]]))).toBe(messages);
  for (const id of [f.firstExecutionId, f.nestedExecutionId]) {
    const projected = visible.render(new Map([[id, writes]]));
    const actual = JSON.parse(projected[0]!.content).dependencyResults[0].observations;
    expect(actual).toEqual(rows[0]!.observations!.map(row =>
      row.executionId === id ? { ...row, appliedFileWrites: writes } : row));
    expect(projected[1]).toBe(messages[1]);
  }
  expect(visible.render(new Map())).toBe(messages);
  expect(JSON.stringify(messages)).toBe(before);
});

test("a compacted ID, hidden row or authentic observation under the wrong selected producer grants nothing", async () => {
  const f = await dependencyObservationFixture({ selectFirstDirectly: true });
  const sidecar = binding(f.ledger, f.call);
  const [planner, direct] = projectSuperDependencyObservations(f.head, f.call, f.dependencyResults);
  const [first, nested] = planner!.observations!;
  for (const row of [
    { ...planner, observations: undefined, semanticCheckpoint: { coveredResults: [first, nested] } },
    { ...planner, observations: [{ ...first, adapterResult: undefined, summary: "Compacted" }] },
    { ...planner, observations: [{ ...first, invocationAttempt: 99 }] },
    { ...planner, observations: [{ ...first, adapterResult: nested!.adapterResult }] },
    { ...planner, producerCallId: f.unselectedProducer.callId },
    { ...planner, resultRef: f.unselectedResult.resultRef },
    { ...direct, observations: [nested] },
  ]) {
    const messages = [assignment(f.call, [row])];
    const visible = visibleDependencyWrites(messages, sidecar);
    expect(visible.ids.size).toBe(0);
    expect(visible.render(new Map([[f.firstExecutionId, writes]]))).toBe(messages);
  }
});

test("only the active Worker assignment of this request and revision is eligible", async () => {
  const f = await dependencyObservationFixture();
  const sidecar = binding(f.ledger, f.call);
  const rows = projectSuperDependencyObservations(f.head, f.call, f.dependencyResults);
  const valid = assignment(f.call, rows, { kind: "runtime_worker_capability_execution_assignment" });
  expect(visibleDependencyWrites([valid], sidecar).ids.size).toBe(2);
  for (const overrides of [
    { requestId: "other" }, { sourceRevision: f.head.revision - 1 }, { callId: f.planner.callId },
    { parentCallId: "other" }, { invocationAttempt: 77 }, { eligibleExecutionIds: [] },
  ]) {
    expect(visibleDependencyWrites([valid], { ...sidecar, head: f.head, ...overrides }).ids.size).toBe(0);
  }
  const unrelated: ChatMessage[] = [
    { role: "assistant", content: valid.content }, { role: "user", content: "History " + valid.content },
    { role: "user", content: '{"kind":"runtime_worker_assignment",' },
    assignment(f.call, rows, { callId: "other" }), assignment(f.call, rows, { invocationAttempt: 77 }),
    assignment(f.call, rows, { kind: "runtime_worker_result_assignment" }),
  ];
  expect(visibleDependencyWrites(unrelated, sidecar).ids.size).toBe(0);
});

async function handoff(mode: "report" | "failed" | "inherited" = "report", planned = false, content = "Wrote a file.") {
  const { ledger, callerCall, workerInvocation } = await createSuperWorkerSteeringFixture();
  const callerCallId = callerCall.callId;
  const opened = await commit(ledger, {
    authority: "active_role", type: "open_child", callerCallId, roleId: "worker", ...workerInvocation,
    ...(planned ? { workerSteeringVersion: 0, plannerPlan: {
      mode: "declare", selectedItemIndexes: [0], plan: {
        summary: "Make a change.", items: [
          { title: "Update", objective: workerInvocation.objective, workerCapabilityScope: null },
        ],
      },
    } } : {}),
  });
  const { callId, activationCount } = opened.state.calls.at(-1)!;
  const begun = await commit(ledger, {
    authority: "active_role", type: "begin_capability_execution", callId, invocationAttempt: activationCount,
    capabilityId: "execute_command", declaredEffect: "mixed", intent: "Edit a file.", controlsJson: "{}",
  });
  const executionId = begun.state.capabilityExecutions.at(-1)!.executionId;
  const settled = await commit(ledger, {
    authority: "runtime", type: "settle_capability_execution", callId, executionId,
    outcome: mode === "failed" ? "failed" : "succeeded",
    summary: content, exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "exec", ok: mode !== "failed", producedNewInformation: true, content },
    },
  });
  const producer = settled.state.calls.at(-1)!;
  const view = projectRequestToolResults({ ledger, head: settled, callId, modelStep: "worker.decision" });
  const requestToolResults = JSON.parse(buildRequestToolResultsMessage(view).content);
  const summary = JSON.stringify({
    kind: "runtime_worker_execution_report_v1", authority: "reference_data", callId, parentCallId: callerCallId,
    invocationAttempt: producer.activationCount, sourceRevision: settled.revision,
    evidence: { requestToolResults, dependencyResults: [] },
  });
  const completed = await commit(ledger, {
    authority: "runtime", type: "return_child", callerCallId, childCallId: callId,
    ...(mode === "failed" ? { outcome: "failed", summary: "Stopped after a partial write." } : {
      outcome: "completed", summary, workerReportBinding: issueWorkerReportBinding(summary, settled.state.requestId),
    }),
  });
  const head = await commit(ledger, {
    authority: "active_role", type: "open_child", callerCallId, roleId: "worker", objective: "Check the change.",
    dependencyResultRefs: [completed.state.results.at(-1)!.resultRef],
  });
  if (mode === "inherited") {
    const relay = head.state.calls.at(-1)!;
    const source = completed.state.results.at(-1)!;
    const report = JSON.stringify({
      kind: "runtime_worker_execution_report_v1", authority: "reference_data", callId: relay.callId,
      parentCallId: callerCallId, invocationAttempt: relay.activationCount, sourceRevision: head.revision,
      evidence: { dependencyResults: [{ resultRef: source.resultRef, producerCallId: callId, summaryReference: {
        kind: "worker_result_summary", resultRef: source.resultRef, producerCallId: callId,
        summaryFingerprint: source.workerReportBinding!.summaryFingerprint,
      } }] },
    });
    const relayed = await commit(ledger, {
      authority: "runtime", type: "return_child", callerCallId, childCallId: relay.callId, outcome: "completed",
      summary: report, workerReportBinding: issueWorkerReportBinding(report, head.state.requestId),
    });
    await commit(ledger, {
      authority: "active_role", type: "open_child", callerCallId, roleId: "worker", objective: "Inspect the selected report.",
      dependencyResultRefs: [relayed.state.results.at(-1)!.resultRef],
    });
  }
  const current = ledger.current();
  const call = current.state.calls.at(-1)!;
  const sidecar = binding(ledger, call);
  const rows = projectSuperDependencyObservations(current, call, projectRoleCallDependencyResults(current, call));
  const shared = projectSingleCopyWorkerReportView(assignment(call, rows), sidecar);
  const controls = createSuperResultHandoffProjection(current, call, () => undefined)
    .projectProviderMessages([shared]);
  return { ledger, call, sidecar, controls, executionId };
}

test("the first decision of a recovery Worker receives four names once on its selected observation", async () => {
  const { ledger, controls, call, sidecar, executionId } = await handoff("failed");
  const { requestId, head, callId } = sidecar;
  const toolResults = projectRequestToolResults({ ledger, head, callId, modelStep: "worker.decision" });
  expect(toolResults.results.some(row => row.callId === callId)).toBe(false);
  const messages = projectWorkerDecisionEvidence([...controls, buildRequestToolResultsMessage(toolResults)], call);
  const paths = ["one", "two", "nested/three", "four"];
  const toolResources = new RequestToolResources();
  toolResources.readFileWrites = vi.fn(async () => ({ paths, omitted: 0 }));
  const controller = await withSuperFileWriteEvidence(
    { project: source => [...source], getStages: () => [] }, { requestId, toolResources }, { head, callId, toolResults },
  );
  const optional = controller.projectOptionalProviderContext!(messages)!;
  expect(optional.rowCount).toBe(4);
  expect(optional.render(0)).toBe(messages);
  for (const count of [4, 2]) {
    const projected = optional.render(count);
    const observation = JSON.parse(projected[0]!.content).dependencyResults[0].observations[0];
    expect(observation.executionId).toBe(executionId);
    expect(observation.appliedFileWrites).toEqual({ paths: paths.slice(0, count), omitted: 4 - count });
    expect(JSON.stringify(projected).match(/appliedFileWrites/g)).toHaveLength(1);
  }
  expect(toolResources.readFileWrites).toHaveBeenCalledTimes(1);
});

test("a failed Worker with no report binding still shows its independently visible partial observation", async () => {
  const { controls, call, sidecar, executionId } = await handoff("failed");
  expect(sidecar.head.state.results.at(-1)!.workerReportBinding).toBeUndefined();
  const decision = projectWorkerDecisionEvidence(controls, call);
  const visible = visibleDependencyWrites(decision, sidecar);
  expect(visible.ids).toEqual(new Set([executionId]));
  const message = visible.render(new Map([[executionId, writes]]))[0]!;
  expect(JSON.parse(message.content).dependencyResults[0]).toMatchObject({
    roleId: "worker", outcome: "failed", observations: [{ executionId, outcome: "failed", appliedFileWrites: writes }],
  });
});

test("a failed planned attempt stays separate from the current target and retains exact write evidence", async () => {
  const { controls, call, sidecar, executionId } = await handoff("failed", true);
  const original = JSON.parse(controls[0]!.content);
  const decision = projectWorkerDecisionEvidence(controls, call);
  expect(decision).toHaveLength(2);
  const assignment = JSON.parse(decision[0]!.content);
  expect(assignment.objective).toBe(call.objective);
  expect(assignment).not.toHaveProperty("dependencyResults");
  expect(JSON.parse(decision[1]!.content)).toMatchObject({
    source: "previous_worker", authority: "reference_data", dependencyResults: original.dependencyResults,
  });
  const visible = visibleDependencyWrites(decision, sidecar);
  expect(visible.ids).toEqual(new Set([executionId]));
  const rendered = visible.render(new Map([[executionId, writes]]));
  expect(JSON.parse(rendered[1]!.content).dependencyResults[0].observations[0].appliedFileWrites).toEqual(writes);
  expect(JSON.parse(controls[0]!.content)).toEqual(original);
  const copy = controls.map(message => ({ ...message }));
  expect(projectWorkerDecisionEvidence(copy, call)).toBe(copy);
  expect(projectWorkerDecisionEvidence(decision, call)).toBe(decision);
});

test("an inherited exact report can carry the name only while its bound observation remains visible", async () => {
  const { controls, sidecar, executionId, call } = await handoff("inherited");
  const visible = visibleDependencyWrites(controls, sidecar);
  expect(visible.ids).toEqual(new Set([executionId]));
  const message = visible.render(new Map([[executionId, writes]]))[0]!;
  const row = JSON.parse(message.content).dependencyResults[0];
  expect(row.observations).toBeUndefined();
  const inherited = row.inheritedReportEvidence[0];
  expect(inherited.evidence.requestToolResults.results[0].appliedFileWrites).toEqual(writes);
  const root = JSON.parse(controls[0]!.content).dependencyResults[0];
  const [source] = root.inheritedReportEvidence;
  for (const entry of [{ ...source, evidence: undefined }, { ...source, producerCallId: root.producerCallId },
    { ...source, summaryProjection: { kind: "semantic_checkpoint" } }]) {
    const altered = assignment(call, [{ ...root, inheritedReportEvidence: [entry] }]);
    expect(visibleDependencyWrites([altered], sidecar).ids.size).toBe(0);
  }
});

test("Controls and decision each annotate the exact report row in place without modifying the source", async () => {
  const { call, controls, sidecar, executionId } = await handoff();
  const decision = projectWorkerDecisionEvidence(controls, call);
  const before = JSON.stringify([controls, decision]);
  const retained = new Map([[executionId, writes]]);
  const shared = visibleDependencyWrites(controls, sidecar);
  expect(shared.ids).toEqual(new Set([executionId]));
  const row = JSON.parse(shared.render(retained)[0]!.content).dependencyResults[0];
  expect(row.evidence.requestToolResults.results[0].appliedFileWrites).toEqual(writes);
  const split = visibleDependencyWrites(decision, sidecar);
  expect(split.ids).toEqual(new Set([executionId]));
  const rendered = split.render(retained);
  expect(rendered[0]).toBe(decision[0]);
  expect(JSON.parse(rendered[1]!.content).results).toEqual(row.evidence.requestToolResults.results);
  expect(JSON.stringify([controls, decision])).toBe(before);
  expect(visibleDependencyWrites(decision.map(message => ({ ...message })), sidecar).ids.size).toBe(0);
  expect(visibleDependencyWrites(projectWorkerDecisionEvidence(controls, { ...call }), sidecar).ids.size).toBe(0);
  const wrongParent = assignment(call, JSON.parse(controls[0]!.content).dependencyResults, { parentCallId: "foreign" });
  expect(visibleDependencyWrites(projectWorkerDecisionEvidence([wrongParent], call), sidecar).ids.size).toBe(0);
});

test.each(["worker.decision", "capability.controls"] as const)(
  "%s keeps write evidence beside the shared report and requires the original bindings",
  async step => {
    const content = "Confirmed output. ".repeat(50).trimEnd();
    const { ledger, controls, call, sidecar, executionId } = await handoff("report", true, content);
    const { requestId, head, callId } = sidecar;
    const view = projectRequestToolResults({ ledger, head, callId, modelStep: step });
    const receipts = buildRequestToolResultsMessage(view);
    const messages = step === "worker.decision" ? projectWorkerDecisionEvidence(controls, call) : controls;
    const visible = visibleDependencyWrites(messages, sidecar).render(new Map([[executionId, writes]]));
    const original = [receipts, ...visible];
    const before = JSON.stringify(original);
    const project = (input: ChatMessage[]) => projectBoundWorkerContent(input, requestId, step);
    const projected = project(original);
    expect(before.split(content)).toHaveLength(3);
    expect(JSON.stringify(projected).split(content)).toHaveLength(2);
    expect(projected[0]).toBe(receipts);
    const packet = JSON.parse(projected.at(-1)!.content);
    const report = step === "worker.decision" ? packet : packet.dependencyResults[0].evidence.requestToolResults;
    expect(report.results[0]).toMatchObject({
      executionId, appliedFileWrites: writes, outcome: "succeeded",
      adapterResult: { result: { contentReference: {
        kind: "runtime_request_tool_results_v1", executionId, field: "results[].summary",
      } } },
    });
    expect(project(projected)).toBe(projected);
    expect(project([receipts, ...visible.map(message => ({ ...message }))])).toEqual(original);
    expect(project([receipts, ...visible, { ...receipts }])).toEqual([...original, { ...receipts }]);
    expect(projectBoundWorkerContent(original, "other-request", step)).toBe(original);
    expect(projectBoundWorkerContent(original, requestId, "supervisor.decision")).toBe(original);
    expect(JSON.stringify(original)).toBe(before);
    expect(head.state.results[0]!.summary).toContain(content);
  },
);

test("an altered, summarized or misattributed producer report cannot supply optional names", async () => {
  const { call, controls, sidecar } = await handoff();
  const dependency = JSON.parse(controls[0]!.content).dependencyResults[0];
  const capsule = dependency.evidence.requestToolResults;
  const [exact] = capsule.results;
  for (const overrides of [
    { results: [] }, { results: [{ ...exact, adapterResult: undefined }] },
    { results: [{ ...exact, callId: call.callId }] }, { sourceRevision: sidecar.sourceRevision },
    { coverage: { kind: "call", callId: "other" } }, { authority: "other" },
  ]) {
    const row = { ...dependency, evidence: { ...dependency.evidence, requestToolResults: { ...capsule, ...overrides } } };
    const messages = [assignment(call, [row])];
    expect(visibleDependencyWrites(messages, sidecar).ids.size).toBe(0);
    expect(visibleDependencyWrites(projectWorkerDecisionEvidence(messages, call), sidecar).ids.size).toBe(0);
  }
});
