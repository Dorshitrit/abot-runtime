import { vi } from "vitest";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ModelGatewayClient } from "../../ports.js";
import { projectRequestToolResults } from "../../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../../context/semantic-compaction/contracts.js";
import { createDependencyResultSource } from "../../context/semantic-compaction/super-dependency-result-source.js";
import { captureRequestContextCompaction } from "../../context/semantic-compaction/snapshot.js";
import { projectSuperCompactionConfiguration } from "../../context/super-compaction/configuration.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../../orchestration/role-calls/checkpoint.js";
import { createRoleCallLedger, requireRoleCallChildReturnCommit } from "../../orchestration/role-calls/index.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../../orchestration/worker-capabilities/index.js";
import { restoreApprovalCompaction } from "../../request/approval-wait/super-compaction-restore.js";
import { createRequestRoleCallPolicy } from "../../request/role-call-policy.js";
import { projectPlannerDecisionPlanContext } from "../../steps/planner-decision/plan.js";
import { runPlannerDecision } from "../../steps/planner-decision/run.js";
import { runWorkerDecision } from "../../steps/worker-decision/run.js";
import { createInvalidOutputRequest } from "./invalid-output-request.js";
import { deriveTestRequestExecutionScope } from "./request-execution-scope.js";
import { compactContinuation } from "./semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./super-dependency-observation-fixture.js";
import { workerFusedReply } from "./worker-evidence-script.js";

export const RAW_REPORT = "ORIGINAL_FIRST_WORKER_ASSESSMENT";
export const DIGEST = "The first report established a reversible linkage.";
export const FRESH = "The second worker identified the missing replacement.";
const FRESH_BODY = "View containing the fresh work in full.";
type Recipient = "planner.decision" | "worker.decision";

export async function resultHandoffFixture(options: { checkpoint: boolean; pressure?: Recipient; restore?: boolean }) {
  let assessment = RAW_REPORT;
  let pressure: Recipient | undefined;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    if (input.modelStep === "worker.decision") return workerFusedReply(input, { action: "return_result" }, assessment);
    if (input.modelStep === "planner.decision") return { text: JSON.stringify({ decision: {
      action: "invoke_role", roleId: "worker", workingDirectory: ".", planItemIds: ["plan-call-2-item-3"],
    } }), meta: {} };
    if (input.modelStep === "super.compact.whole_source") {
      const capsule = JSON.parse((input.messages as readonly ChatMessage[]).at(-1)!.content);
      return { text: JSON.stringify({
        digest: capsule.sourceSlice.content.includes(FRESH) ? FRESH : `Received settled facts for ${capsule.sourceSlice.sourceRef}.`,
        continuation: "Finish the open assignment.",
      }), meta: {} };
    }
    if (input.modelStep === "super.compact.continuation") return { text: "Retain the verified observations.", meta: {} };
    throw new Error(`Unexpected model step ${input.modelStep}`);
  });
  const counts = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const wire = JSON.stringify(input.messages);
    const actual = Math.ceil(Buffer.byteLength(wire) / 4);
    // Simulate a large fresh report until the receiving role has admitted its own checkpoint.
    const inputTokens = input.modelStep === pressure && wire.includes(FRESH_BODY) ? Math.max(actual, 75_000) : actual;
    return { inputTokens, profileId: "test", provider: "ollama", model: "test", contextWindowTokens: 64_000, source: "provider_input_token_count" };
  });
  const base = createInvalidOutputRequest(invoke);
  const configured = deriveTestRequestExecutionScope(base, {
    modelGatewayClient: { ...base.modelGatewayClient, countInputTokens: counts },
    runnerConfig: { ...base.runnerConfig, steps: { ...base.runnerConfig.steps, "context.compact": { timeoutMs: 20_000 } } },
  });
  let request = deriveTestRequestExecutionScope(configured, projectSuperCompactionConfiguration(configured, configured.executionPolicy.authority));
  const policy = createRequestRoleCallPolicy(request.executionPolicy);
  let ledger = createRoleCallLedger({ requestId: request.requestId, policy });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  const activeCall = () => {
    const { state } = ledger.current();
    return state.calls.find(call => call.callId === state.activeCallId)!;
  };
  const items = [
    { title: "Observe", objective: "Inspect the original record." },
    { title: "Compare", objective: "Assess the change against that record." },
    { title: "Apply", objective: "Verify the selected replacement." },
  ];
  await commit({ authority: "runtime", type: "create_root" });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "planner", objective: request.prompt });
  const plannerId = activeCall().callId;
  const openWorker = async (index: number, refs: string[]) => commit({
    authority: "active_role", type: "open_child", callerCallId: plannerId, roleId: "worker", objective: items[index]!.objective,
    dependencyResultRefs: refs,
    plannerPlan: index === 0
      ? { mode: "declare", plan: { summary: "Inspect, compare and verify.", items }, selectedItemIndexes: [0] }
      : { mode: "select", itemIds: [`plan-${plannerId}-item-${index + 1}`] },
  });
  const beginRead = async () => commit({ authority: "active_role", type: "begin_capability_execution", callId: activeCall().callId,
    invocationAttempt: activeCall().activationCount, capabilityId: "read_source", declaredEffect: "observation",
    intent: "Inspect the source.", controlsJson: "{}", actionFingerprint: hash("Read the source.") });
  const settleRead = async () => commit({ authority: "runtime", type: "settle_capability_execution", callId: activeCall().callId,
    executionId: ledger.current().state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded", observedEffect: "observation",
    summary: "Source inspected.", exactResult: { kind: "generic_capability_result_v1", authority: "capability_adapter",
      status: "executed", ok: true, payload: { content: "Observed the selected source." } } });
  const workerDecision = () => {
    const call = activeCall();
    const head = ledger.current();
    return runWorkerDecision(request, {
      call, requestToolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" }),
      capabilitySource: { ledger, head, binding: Object.freeze({ requestId: request.requestId, ledger, callId: call.callId,
        invocationAttempt: call.activationCount, capabilities: Object.freeze([]) }) },
    });
  };
  const returnWorker = async () => {
    const child = activeCall();
    const decision = await workerDecision();
    if (decision.action !== "return_result" || !decision.workerReportBinding) throw new Error("Worker did not issue a report.");
    const returned = await ledger.apply({ expectedHead: ledger.current(), command: { authority: "runtime", type: "return_child",
      callerCallId: plannerId, childCallId: child.callId, outcome: "completed",
      summary: decision.result, workerReportBinding: decision.workerReportBinding } });
    if (!returned.ok) throw new Error(returned.code);
    return requireRoleCallChildReturnCommit(returned);
  };
  await openWorker(0, []);
  await beginRead();
  await settleRead();
  await returnWorker();
  const first = ledger.current().state.results.at(-1)!;
  const source = createDependencyResultSource(first);
  await openWorker(1, [first.resultRef]);
  await beginRead();
  await settleRead();
  const producer = activeCall();
  if (options.checkpoint) {
    const store = request.contextCompactionStore!;
    store.registerSources([source]);
    store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId, currentRequestFingerprint: hash(request.prompt),
      scopeId: `worker:${producer.callId}:request-tool-results`, roleId: "worker", callId: producer.callId,
      objectiveFingerprint: hash(producer.objective!), sourceRevision: ledger.current().revision, contextLane: "role_continuation",
      allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: DIGEST }],
      continuation: compactContinuation({ currentState: "The first result was reviewed." }),
    });
  }
  assessment = `${FRESH} ${FRESH_BODY}`;
  const returned = await returnWorker();
  const second = ledger.current().state.results.at(-1)!;
  const cut = invoke.mock.calls.length;
  pressure = options.pressure;
  const call = activeCall();
  const head = ledger.current();
  await runPlannerDecision(request, { call, availableChildRoleIds: ["worker"], dependencyHead: head,
    toolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "planner.decision" }),
    planContext: projectPlannerDecisionPlanContext({ ledger, call }), progress: { kind: "role_child", ledger, commit: returned } });
  await openWorker(2, [first.resultRef, second.resultRef]);
  if (options.restore) {
    await beginRead();
    const ledgerCheckpoint = JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(ledger)));
    const snapshot = JSON.parse(JSON.stringify(captureRequestContextCompaction(request.contextCompactionStore!)));
    const store = restoreApprovalCompaction({ snapshot, ledgerCheckpoint, requestId: request.requestId, prompt: request.prompt,
      executionPolicy: request.executionPolicy });
    ledger = restoreRoleCallLedgerCheckpoint(ledgerCheckpoint, { requestId: request.requestId, policy });
    request = deriveTestRequestExecutionScope(request, { contextCompactionStore: store });
    await settleRead();
  }
  assessment = "The replacement was verified.";
  await workerDecision();
  return { ledger, source, first, second, request, counts, calls: invoke.mock.calls.slice(cut).map(([input]) => input) };
}
