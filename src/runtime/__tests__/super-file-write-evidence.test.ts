import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectSandboxWriteReceipt } from "../../plugin-sdk/sandbox-write-receipt.js";
import { saveConversationFiles } from "../command-sandbox/review/conversation-files.js";
import { createSandboxFileWriteReader } from "../command-sandbox/review/file-writes.js";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import type { ModelStepContextCompactionController } from "../model/model-step-port.js";
import { assessOptionalProviderProjection } from "../model/optional-provider-assessment.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { bindRequestToolResultsMessage } from "../context/request-tool-results-message-binding.js";
import { withSuperFileWriteEvidence } from "../context/super-file-write-evidence.js";
import { createSupervisorToolEvidence } from "../context/supervisor-tool-evidence.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { buildCompletedSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { createSuperWorkerSteeringFixture } from "./support/super-worker-steering-fixture.js";
import { commit } from "./support/super-mixed-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const controller: ModelStepContextCompactionController = { project: messages => [...messages], getStages: () => [] };

async function fixture(supervisor = false) {
  const { request, ledger, callerCall, workerInvocation } = await createSuperWorkerSteeringFixture();
  const runtimeDir = await realpath(await mkdtemp(join(tmpdir(), "abot-super-write-")));
  onTestFinished(() => rm(runtimeDir, { recursive: true, force: true }));
  const backup = { path: "target.txt.bak", after: "private backup contents", executable: false };
  const fileReceiptId = await saveConversationFiles(
    join(runtimeDir, "command-sandbox"), request.sessionId, request.requestId, [backup],
    new Map(), false, undefined, undefined, new Set([backup.path]),
  );
  const { data } = projectSandboxWriteReceipt({
    workspace: { includedFiles: 1, excludedInputs: 0, excludedOutputs: 0, fileReceiptId }, appliedFiles: 1,
  });
  const callerCallId = callerCall.callId;
  const opened = await commit(ledger, {
    authority: "active_role", type: "open_child", callerCallId, roleId: "worker", ...workerInvocation,
  });
  const { callId, activationCount } = opened.state.calls.at(-1)!;
  const begun = await commit(ledger, {
    authority: "active_role", type: "begin_capability_execution", callId, invocationAttempt: activationCount,
    capabilityId: "execute_command", declaredEffect: "mixed", intent: "Edit target.txt.",
    controlsJson: '{"command":"edit target.txt","cwd":"."}',
  });
  const executionId = begun.state.capabilityExecutions.at(-1)!.executionId;
  await commit(ledger, {
    authority: "runtime", type: "settle_capability_execution", callId, executionId,
    outcome: "succeeded", summary: "Wrote one file.",
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "exec", ok: true, producedNewInformation: true, content: "Wrote one file.", data },
    },
  });
  if (supervisor) await commit(ledger, {
    authority: "runtime", type: "return_child", callerCallId, childCallId: callId,
    outcome: "completed", summary: "The target was updated.",
  });
  const head = ledger.current();
  const consumer = supervisor ? callerCallId : callId;
  const toolResults = projectRequestToolResults({
    ledger, head, callId: consumer, modelStep: supervisor ? "supervisor.response" : "worker.decision",
  });
  const input = { head, callId: consumer, toolResults };
  const toolResources = new RequestToolResources();
  const read = vi.fn(createSandboxFileWriteReader(runtimeDir, request.sessionId, request.requestId));
  toolResources.readFileWrites = read;
  const messages = supervisor
    ? createSupervisorToolEvidence(request, input)!.buildMessages()
    : [buildRequestToolResultsMessage(toolResults)];
  return { request: { ...request, toolResources }, input, read, messages, data, ledger };
}

test.each([false, true])("only the host-confirmed backup appears alongside the visible result, supervisor=%s", async (root) => {
  const { request, input, read, messages, data } = await fixture(root);
  const before = JSON.stringify(messages);
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const optional = result.projectOptionalProviderContext!(messages)!;
  const rows = JSON.parse(optional.render(optional.rowCount)[0]!.content).results;
  expect(rows).toEqual([{ ...input.toolResults.results[0], appliedFileWrites: { paths: ["target.txt.bak"], omitted: 0 } }]);
  if (root) expect(JSON.stringify(rows)).not.toContain("fileReceiptId");
  expect(optional.render(0)).toBe(messages);
  expect(read).toHaveBeenCalledExactlyOnceWith(data);
  expect(JSON.stringify(messages)).toBe(before);
  expect(input.toolResults.results[0]).not.toHaveProperty("appliedFileWrites");
});

test.each([false, true])("unbound copies and checkpoint identities cannot recover write names, supervisor=%s", async (root) => {
  const { request, input, messages } = await fixture(root);
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const project = result.projectOptionalProviderContext!;
  expect(project(messages.map(message => ({ ...message })))).toBeUndefined();
  const packet = JSON.parse(messages[0]!.content);
  const { executionId } = packet.results[0];
  const covered = bindRequestToolResultsMessage(input.toolResults, JSON.stringify({
    ...packet, results: [{ executionId, sourceRef: executionId, checkpointScopeId: "covered" }],
  }));
  expect(project([covered])).toBeUndefined();
});

function compactFirstReceipt({ request, input }: Pick<Awaited<ReturnType<typeof fixture>>, "request" | "input">) {
  const evidence = createSupervisorToolEvidence(request, input)!;
  const initial = evidence.buildMessages();
  const scopeId = `role:supervisor:${input.callId}:continuation`;
  const sources = evidence.compaction.scanCompactionSources(initial, scopeId, new Map());
  return evidence.compaction.projectCheckpointMessages(initial, scopeId, {
    kind: "runtime_semantic_compaction_checkpoint_v2", scopeId, sourceRevision: input.head.revision,
    requestId: request.requestId, currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(request.prompt),
    roleId: "supervisor", callId: input.callId, contextLane: "role_continuation",
    allowedConsumers: ["supervisor.decision", "supervisor.response"], continuation: createSuperContinuation("Done."),
    sourceDigests: sources.slice(0, 1).map(({ source }) => ({
      sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Operation finished.",
    })),
  }, new Map(), true);
}

test("only the original compacted Supervisor receipt carries a confirmed write within budget", async () => {
  const { request, input } = await fixture(true);
  const messages = compactFirstReceipt({ request, input });
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const project = result.projectOptionalProviderContext!;
  const optional = project(messages)!;
  expect(optional.rowCount).toBe(1);
  expect(optional.render(0)).toBe(messages);
  const [row] = JSON.parse(optional.render(1).at(-1)!.content).results;
  expect(row).toMatchObject({ checkpointScopeId: `role:supervisor:${input.callId}:continuation`, outcome: "succeeded",
    appliedFileWrites: { paths: ["target.txt.bak"], omitted: 0 } });
  expect(row).not.toHaveProperty("summary");
  expect(JSON.stringify(messages)).not.toContain("target.txt.bak");
  const copy = bindRequestToolResultsMessage(input.toolResults, messages.at(-1)!.content);
  expect(project([...messages.slice(0, -1), copy])).toBeUndefined();
  const differentHead = await withSuperFileWriteEvidence(controller, request, { ...input, head: { ...input.head } });
  expect(differentHead.projectOptionalProviderContext!(messages)).toBeUndefined();
});

test("output from a yielded Worker leaves the previous compacted write on its own receipt", async () => {
  const { request, ledger, input: { callId: callerCallId } } = await fixture(true);
  const opened = await commit(ledger, {
    authority: "active_role", type: "open_child", callerCallId, roleId: "worker",
    objective: "Observe progress.", workerSteeringVersion: 0,
  });
  const { callId, activationCount } = opened.state.calls.at(-1)!;
  const begun = await commit(ledger, {
    authority: "active_role", type: "begin_capability_execution", callId, invocationAttempt: activationCount,
    capabilityId: "fixture.observe", declaredEffect: "observation", intent: "Check progress.", controlsJson: "{}",
  });
  await commit(ledger, {
    authority: "runtime", type: "settle_capability_execution", callId,
    executionId: begun.state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "meter", ok: true, content: "Read.", stdout: "Progress recorded." } },
  });
  const head = await commit(ledger, {
    authority: "runtime", type: "return_child", callerCallId, childCallId: callId,
    outcome: "yielded", steeringVersion: 1, summary: "Control returned after a user update.",
  });
  const toolResults = projectRequestToolResults({ ledger, head, callId: callerCallId, modelStep: "supervisor.decision" });
  const input = { head, toolResults, callId: callerCallId };
  const messages = compactFirstReceipt({ request, input });
  const caller = head.state.calls.find(call => call.callId === callerCallId)!;
  const handoff = createSuperResultHandoffProjection(head, caller, () => undefined);
  const child = buildCompletedSupervisorChildContinuationParts(head).at(-1)!;
  const projected = handoff.projectProviderMessages([...messages, ...child.messages]);
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const optional = result.projectOptionalProviderContext!(projected)!;
  const [write, observation] = JSON.parse(optional.render(1)[messages.length - 1]!.content).results;
  expect(write).not.toHaveProperty("summary");
  expect(write.appliedFileWrites.paths).toEqual(["target.txt.bak"]);
  expect(observation.stdout).toBe("Progress recorded.");
  expect(observation).not.toHaveProperty("appliedFileWrites");
});

test("a missing receipt or an unrelated request, call or revision leaves the original context intact", async () => {
  const { request, input, read } = await fixture();
  expect(await withSuperFileWriteEvidence(controller, { ...request, requestId: "other" }, input)).toBe(controller);
  expect(await withSuperFileWriteEvidence(controller, request, { ...input, callId: "other" })).toBe(controller);
  expect(await withSuperFileWriteEvidence(controller, request, {
    ...input, toolResults: { ...input.toolResults, sourceRevision: input.head.revision - 1 },
  })).toBe(controller);
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValue(undefined);
  expect(await withSuperFileWriteEvidence(controller, request, input)).toBe(controller);
});

test.each([false, true])("full and partial lists count whole visible paths, supervisor=%s", async root => {
  const { request, input, read, messages } = await fixture(root);
  const files = { paths: ["one", "two", "three", "nested/one"], omitted: 2 };
  read.mockResolvedValue(files);
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const optional = result.projectOptionalProviderContext!(messages)!;
  expect(optional.rowCount).toBe(4);
  for (const count of [1, 2, 3, 4]) {
    const offered = optional.render(count);
    expect(JSON.parse(offered[0]!.content).results[0].appliedFileWrites).toEqual({
      paths: files.paths.slice(0, count), omitted: 6 - count,
    });
  }
  expect(optional.render(0)).toBe(messages);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a declined optional count still measures and delivers the original input", async () => {
  const { request, input, messages } = await fixture();
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const optional = result.projectOptionalProviderContext!(messages)!;
  const count = vi.fn(async (candidate: typeof messages) => ({
    messages: [...candidate],
    assessment: assessRequestMessagesBudget({
      messages: candidate,
      budget: { contextWindowTokens: 4096, outputReserveTokens: 0, safetyReserveTokens: 0, attachmentReserveTokens: 0 },
      measuredInputTokens: 512,
    }),
  }));
  const declined = vi.fn(async () => undefined);
  const admitted = await assessOptionalProviderProjection(optional, count, undefined, declined);
  expect(declined).toHaveBeenCalledTimes(1);
  expect(count).toHaveBeenCalledExactlyOnceWith(messages);
  expect(admitted.messages[0]).toBe(messages[0]);
});

test("measured headroom retains whole names and their precise omission count", async () => {
  const { request, input, read, messages } = await fixture();
  const paths = ["a", "b", "c", "d"];
  read.mockResolvedValue({ paths, omitted: 1 });
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const optional = result.projectOptionalProviderContext!(messages)!;
  const admitted = await assessOptionalProviderProjection(optional, async candidate => ({
    messages: [...candidate],
    assessment: assessRequestMessagesBudget({
      messages: candidate,
      budget: { contextWindowTokens: 4096, outputReserveTokens: 0, safetyReserveTokens: 0, attachmentReserveTokens: 0 },
      measuredInputTokens: candidate[0]!.content.length,
    }),
  }), optional.render(3)[0]!.content.length);
  const row = JSON.parse(admitted.messages[0]!.content).results[0];
  expect(row.appliedFileWrites).toEqual({ paths: paths.slice(0, 3), omitted: 2 });
  expect(row.adapterResult).toEqual(input.toolResults.results[0]!.adapterResult);
});

test("a tight input budget drops only the optional names, retaining the exact host result", async () => {
  const { request, input, messages, read } = await fixture();
  const result = await withSuperFileWriteEvidence(controller, request, input);
  const optional = result.projectOptionalProviderContext!(messages)!;
  const budget = {
    contextWindowTokens: messages[0]!.content.length, outputReserveTokens: 0,
    safetyReserveTokens: 0, attachmentReserveTokens: 0,
  };
  const admitted = await assessOptionalProviderProjection(optional, async candidate => ({
    messages: [...candidate],
    assessment: assessRequestMessagesBudget({ messages: candidate, budget, measuredInputTokens: candidate[0]!.content.length }),
  }));
  expect(admitted.assessment.fits).toBe(true);
  expect(admitted.messages[0]).toBe(messages[0]);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a superseded receipt cannot disclose original paths to the supervisor", async () => {
  const { request, input, read } = await fixture(true);
  const results = input.toolResults.results.map(row => ({
    ...row, summary: "Replaced", summaryProjection: "superseded_target_evidence" as const,
    adapterResult: undefined, assessment: undefined,
  }));
  expect(await withSuperFileWriteEvidence(controller, request, {
    ...input, toolResults: { ...input.toolResults, results },
  })).toBe(controller);
  expect(read).not.toHaveBeenCalled();
});
