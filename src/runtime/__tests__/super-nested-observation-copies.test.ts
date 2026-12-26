import { afterEach, beforeEach, expect, test } from "vitest";
import { projectSelectedDependencyObservations } from "../context/super-dependency-observation-lineage.js";
import { createNestedObservationProjection } from "../context/super-nested-observation-copies.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { workerReportResultFingerprint } from "../orchestration/role-calls/worker-report-binding.js";
import type { RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { dependencyObservationFixture, SELECTED_SOURCE } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

async function fixture() {
  const { head, call, firstResult, unselectedResult } = await dependencyObservationFixture({ selectFirstDirectly: true });
  const results = new Map(head.state.results.map(result => [result.resultRef, result]));
  const { resultRef, producerCallId, roleId, outcome, summary } = firstResult;
  const pointer = { resultRef, producerCallId, summaryFingerprint: workerReportResultFingerprint(firstResult) };
  const nested = { resultRef, producerCallId, roleId, outcome, summaryReference: { kind: "worker_result_summary", ...pointer } };
  const report: RoleCallResult = { ...firstResult, resultRef: "relay", producerCallId: "relay-worker",
    workerReportBinding: { kind: "worker_report_dependencies_v1", summaryFingerprint: "fixture", dependencies: [pointer] } };
  const obs = JSON.parse(JSON.stringify(projectSelectedDependencyObservations(head, call, resultRef)[0]));
  const direct = { resultRef, producerCallId, roleId, outcome, summary, observations: [obs] };
  const assignment = { kind: "runtime_worker_assignment", callId: call.callId, parentCallId: call.parentCallId,
    depth: call.depth, invocationAttempt: call.activationCount, dependencyResults: [direct] };
  const project = (overrides = {}) => createNestedObservationProjection(head, call, { ...assignment, ...overrides }, results);
  return { report, nested, direct, obs, project, unselectedResult };
}

test("only structurally identical JSON observations share one body, even with reordered keys", async () => {
  const { report, nested, obs, project } = await fixture();
  const reordered = Object.fromEntries(Object.entries(obs).reverse());
  expect(Object.keys(reordered)).not.toEqual(Object.keys(obs));
  expect(obs.adapterResult.result.stdout).toEqual(SELECTED_SOURCE);
  const distinct = [SELECTED_SOURCE.trimEnd(), SELECTED_SOURCE + " ", SELECTED_SOURCE.replace("\n", "\r\n")]
    .map(stdout => ({ ...obs, adapterResult: { ...obs.adapterResult, result: { ...obs.adapterResult.result, stdout } } }));
  const evidence = { dependencyResults: [{ ...nested, observations: [reordered, ...distinct] }] };
  const before = JSON.stringify(evidence);
  const render = project()!;
  expect(render(evidence, report)).toEqual({ dependencyResults: [{ ...nested, observations: distinct }] });
  expect(JSON.stringify(evidence)).toBe(before);
  expect(project({ kind: "runtime_worker_capability_execution_assignment" })!(evidence, report))
    .toEqual({ dependencyResults: [{ ...nested, observations: distinct }] });
});

test("a stale recipient, unselected source or changed direct observation cannot displace the nested original", async () => {
  const { report, nested, direct, obs, project, unselectedResult } = await fixture();
  const evidence = { dependencyResults: [{ ...nested, observations: [obs] }] };
  for (const override of [
    { callId: "other" }, { parentCallId: "other" }, { depth: 99 }, { invocationAttempt: 999 },
    { kind: "runtime_worker_result_assignment" }, { dependencyResults: [] },
    ...[{ ...direct, observations: [] }, { ...direct, summaryProjection: {} },
      { ...unselectedResult, observations: [obs] }, { ...direct, producerCallId: unselectedResult.producerCallId },
      { ...direct, observations: [{ executionId: obs.executionId }] },
      { ...direct, observations: [{ ...obs, outcome: "failed" }] }].map(row => ({ dependencyResults: [row] })),
  ]) {
    expect(project(override)?.(evidence, report) ?? evidence).toBe(evidence);
  }
  expect(project()!(evidence, { ...report, workerReportBinding: undefined })).toBe(evidence);
  const altered = { ...obs, invocationAttempt: 99 };
  const both = { dependencyResults: [{ ...nested, observations: [altered] }] };
  expect(project({ dependencyResults: [{ ...direct, observations: [altered] }] })!(both, report)).toBe(both);
});
