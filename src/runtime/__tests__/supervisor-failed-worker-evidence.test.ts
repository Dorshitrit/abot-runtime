import { afterEach, beforeEach, expect, onTestFinished, test } from "vitest";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { createSupervisorToolEvidence } from "../context/supervisor-tool-evidence.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import {
  projectSupervisorCallIdentity, projectSupervisorResumeContext, runSupervisorDecision,
} from "../steps/supervisor-decision/index.js";
import { runSupervisorAuthoredResponse } from "../steps/supervisor-response/run.js";
import { commitSkillFixture as commit } from "./support/core-skill-read-context-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createSupervisorMemoryFusionFixture, memoryFusionCapsules } from "./support/supervisor-memory-fusion-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const diagnostic = "mkdir: exports: File exists";
const failure = "The command exited with code 1.";

async function fixture(samples: (string | { success: string })[], outcome: "completed" | "failed" = "failed") {
  const f = createSupervisorMemoryFusionFixture();
  const request = deriveTestRequestExecutionScope(f.request, { longTermMemory: undefined });
  const ledger = createRoleCallLedger({
    requestId: request.requestId, policy: createRequestRoleCallPolicy(request.executionPolicy),
  });
  const root = await commit(ledger, { authority: "runtime", type: "create_root" });
  const callerCallId = projectSupervisorCallIdentity(root.head).callId;
  const objective = "Prepare the target.";
  const opened = await commit(ledger, {
    authority: "active_role", type: "open_child", callerCallId, roleId: "worker", objective, workerSteeringVersion: 0,
    plannerPlan: { mode: "declare", selectedItemIndexes: [0],
      plan: { summary: objective, items: [{ title: "Prepare", objective, workerCapabilityScope: null }] } },
  });
  const callId = opened.head.state.activeCallId!;
  for (const sample of samples) {
    const begun = await commit(ledger, {
      authority: "active_role", type: "begin_capability_execution", callId,
      invocationAttempt: ledger.current().state.calls.at(-1)!.activationCount, capabilityId: "fixture.operation",
      declaredEffect: "mixed", intent: objective, controlsJson: '{"target":"private_control"}',
    });
    await commit(ledger, {
      authority: "runtime", type: "settle_capability_execution", callId,
      executionId: begun.head.state.capabilityExecutions.at(-1)!.executionId,
      outcome: typeof sample === "string" ? "failed" : "succeeded",
      exactResult: {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: typeof sample === "string"
          ? { tool: "fixture", ok: false, error: failure, content: "private_content",
            stdout: "private_stdout", stderr: sample, exitCode: 1, data: { hidden: "private_data" } }
          : { tool: "fixture", ok: true, content: sample.success, data: { hidden: "private_retry" } },
      },
    });
  }
  const returned = await commit(ledger, {
    authority: "runtime", type: "return_child", callerCallId, childCallId: callId,
    outcome, summary: outcome === "failed" ? "invalid_worker_decision" : "Work returned.",
  });
  const head = returned.head;
  const toolResults = projectRequestToolResults({ ledger, head, callId: callerCallId, modelStep: "supervisor.decision" });
  const options = { call: projectSupervisorCallIdentity(head), skillReadHead: head, toolResults,
    resume: projectSupervisorResumeContext(ledger, returned) };
  return { request, head, options, invoke: f.invoke,
    evidence: createSupervisorToolEvidence(request, { head, callId: callerCallId, toolResults })! };
}

test.each([
  { compact: false, outcome: "failed" },
  { compact: true, outcome: "failed" },
  { compact: true, outcome: "completed" },
] as const)("a failed operation retains confirmed writes across a $outcome Worker return (compacted=$compact)", async ({ compact, outcome }) => {
  const retry = outcome === "completed";
  const samples = retry ? [diagnostic, { success: "Saved export." }] : [diagnostic + "\n"];
  const { request: original, head, options, invoke, evidence } = await fixture(samples, outcome);
  const toolResources = new RequestToolResources();
  onTestFinished(() => toolResources.dispose());
  const writes = { paths: ["exports/daily_report.txt"], omitted: 0 };
  const retryWrites = { paths: ["exports/daily-report.txt"], omitted: 0 };
  toolResources.readFileWrites = async data => {
    if (data && typeof data === "object" && "hidden" in data) {
      if (data.hidden === "private_data") return writes;
      if (data.hidden === "private_retry") return retryWrites;
    }
  };
  const request = deriveTestRequestExecutionScope(original, { toolResources });
  const before = JSON.stringify(head);
  const scopeId = "role:supervisor:call-1:continuation";
  const sources = evidence.compaction.scanCompactionSources(evidence.buildMessages(), scopeId, new Map()).map(row => row.source);
  expect(JSON.stringify(sources)).not.toContain(diagnostic);
  if (compact) {
    const store = request.contextCompactionStore!;
    store.registerSources(sources);
    store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", scopeId, sourceRevision: head.revision,
      requestId: request.requestId, currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(request.prompt),
      roleId: "supervisor", callId: "call-1", contextLane: "role_continuation",
      allowedConsumers: ["supervisor.decision", "supervisor.response"], continuation: createSuperContinuation("Work stopped."),
      sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Operation recorded." })),
    });
  }
  const checkpoint = JSON.stringify(request.contextCompactionStore!.get(scopeId));
  await runSupervisorDecision(request, options);
  await runSupervisorAuthoredResponse(request, options);
  const calls = invoke.mock.calls.map(([input]) => input);
  expect(calls.map(input => input.modelStep)).toEqual(["supervisor.decision", "supervisor.response"]);
  for (const call of calls) {
    const receipt = memoryFusionCapsules(call, "runtime_request_tool_results_v1")[0]!;
    const rows = receipt.results as Record<string, unknown>[];
    expect(rows).toHaveLength(retry ? 2 : 1);
    expect(rows[0]).toMatchObject({ executionId: "capability-execution-1", outcome: "failed", appliedFileWrites: writes,
      ...(compact ? { checkpointScopeId: scopeId } : { summary: failure }) });
    if (retry) expect(rows[1]).toMatchObject({ executionId: "capability-execution-2", outcome: "succeeded",
      checkpointScopeId: scopeId, appliedFileWrites: retryWrites });
    if (compact) for (const row of rows) expect(row).not.toHaveProperty("summary");
    if (call.modelStep === "supervisor.decision" && outcome === "failed") expect(rows[0]!.stderr).toBe(diagnostic);
    else expect(rows[0]).not.toHaveProperty("stderr");
  }
  expect(JSON.stringify(request.contextCompactionStore!.get(scopeId))).toBe(checkpoint);
  expect(JSON.stringify(options.toolResults)).not.toContain(writes.paths[0]);
  expect(JSON.stringify(options.toolResults)).not.toContain(retryWrites.paths[0]);
  expect(JSON.stringify(calls[1]!.messages)).not.toContain(diagnostic);
  expect(JSON.stringify(calls)).not.toContain("private_");
  expect(JSON.stringify(options.toolResults)).not.toContain(diagnostic);
  expect(JSON.stringify(head)).toBe(before);
});

test("failure diagnostics prefer recent complete lines within one shared budget", async () => {
  const { request, options, invoke } = await fixture(["x".repeat(500), diagnostic]);
  await runSupervisorDecision(request, options);
  const packet = memoryFusionCapsules(invoke.mock.calls[0]![0], "runtime_request_tool_results_v1")[0]!;
  expect(packet.results).toEqual([options.toolResults.results[0], { ...options.toolResults.results[1], stderr: diagnostic }]);
});

test("a copied receipt, successful return, sensitive text or excessive output adds no diagnostic", async () => {
  const { head, evidence } = await fixture([diagnostic]);
  const copy = evidence.buildMessages().map(message => ({ ...message }));
  expect(evidence.projectFailureDiagnostics(head, copy)).toEqual(copy);
  for (const f of [await fixture([diagnostic], "completed"), await fixture([
    "API_KEY=private_key", "Bearer private_token", "private_body\nextra", "private_body\u2028extra", "x".repeat(513), failure,
  ])]) {
    await runSupervisorDecision(f.request, f.options);
    expect(JSON.stringify(f.invoke.mock.calls)).not.toContain("stderr");
    expect(JSON.stringify(f.invoke.mock.calls)).not.toContain("private_");
  }
});
