import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { EXECUTION_AGENT_ROOT_CONTRACT } from "../request/execution-agent-root-execution.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { runRequestRunner } from "../request/runner.js";
import { fileContinuationFixture } from "./support/execution-file-continuation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each([
  { effect: "observation", settled: false },
  { effect: "observation", settled: true },
  { effect: "mutation", settled: false },
  { effect: "mutation", settled: true },
  { effect: "mixed", settled: true },
] as const)("EA decides afresh without replaying a recorded writer request %j", async ({ effect, settled }) => {
  const f = await fileContinuationFixture(effect);
  await f.handoff();
  if (settled) await f.settle(await f.begin());
  const head = f.ledger.current();
  const before = JSON.stringify(head);
  const outcome = await EXECUTION_AGENT_ROOT_CONTRACT.decide(f.request, {
    head, callFrame: f.call(), call: EXECUTION_AGENT_ROOT_CONTRACT.projectCallIdentity(head),
    toolResults: projectRequestToolResults({ ledger: f.ledger, head, callId: f.call().callId, modelStep: "execution.decision" }),
    includeAcknowledgement: false, includeTitle: false, allowedRoleIds: [], availableWorkerCapabilityCatalog: [],
  });
  expect(outcome.decision.action).toBe("respond");
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(["execution.decision"]);
  expect(f.restore).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
  expect(JSON.stringify(f.ledger.current())).toBe(before);
  if (settled) expect(head.state.capabilityExecutions.at(-1)).toMatchObject({ outcome: "succeeded", declaredEffect: effect });
});

test("a different steering version cannot bind a later approval to a retired request", async () => {
  const f = await fileContinuationFixture();
  await f.handoff(["dependency.operation"], "report.txt", 1);
  await f.settle(await f.begin());
  await f.begin("document.write", "report.txt");
  const result = await runRequestRunner(f.request, { durableApproval: true, continuation: f.checkpoint() });
  expect(result.kind).toBe("completed");
  expect(f.restore).toHaveBeenCalledOnce();
  expect(f.execute).toHaveBeenCalledOnce();
});

test("a completed old request cannot block a later, independently prepared write of the same target", async () => {
  const f = await fileContinuationFixture();
  await f.handoff();
  await f.settle(await f.begin());
  await f.settle(await f.begin("document.write", "report.txt"));
  await f.begin("document.write", "report.txt");
  const result = await runRequestRunner(f.request, { durableApproval: true, continuation: f.checkpoint() });
  expect(result.kind).toBe("completed");
  expect(f.restore).toHaveBeenCalledOnce();
  expect(f.execute).toHaveBeenCalledOnce();
});
