import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { buildOpenAIResponsesPayload } from "../../model-gateway/providers/openai/payload.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { projectCanonicalCapabilityResultCompactionSources } from "../context/capability-result-compaction-source.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { estimateTextTokens } from "../context/token-estimator.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import type { RequestExecutionScope } from "../request/execution-scope.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { GENERIC_REVIEWER_EXECUTOR } from "../steps/reviewer-decision/run.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { compactContinuation, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const facts = ["origin=NE-183", "inspection=FAULT-652", "release=HELD-951"];
const prompt = "Verify the origin, inspection and release status from the supplied record.";

function record(length: number) {
  const [start, middle, end] = facts;
  const half = Math.floor((length - middle.length) / 2);
  return start.padEnd(half, " row ") + middle + end.padStart(length - half - middle.length, " row ");
}

async function review(length: number, options: {
  verdict?: "pass" | "report_gaps";
  digest?: boolean;
  contextWindowTokens?: number;
  includeChange?: boolean;
  toolResources?: RequestToolResources;
} = {}) {
  const requestId = "review-evidence-access";
  const policy = createRequestRoleCallPolicy(resolveRequestExecutionPolicy("supervisor-worker-v1"));
  const ledger = createRoleCallLedger({ requestId, policy });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  await commit({ authority: "runtime", type: "create_root" });
  const worker = (await commit({
    authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", objective: prompt,
  })).state.calls.at(-1)!;
  const callId = worker.callId;
  const execution = (await commit({
    authority: "active_role", type: "begin_capability_execution", callId, invocationAttempt: worker.activationCount,
    capabilityId: "record", declaredEffect: options.includeChange ? "mutation" : "observation",
    intent: prompt, controlsJson: "{}",
  })).state.capabilityExecutions.at(-1)!;
  const change = "Status recorded.";
  const overhead = options.includeChange ? JSON.stringify({ content: "", change }).length : 0;
  const content = record(length - overhead);
  expect(options.includeChange ? JSON.stringify({ content, change }) : content).toHaveLength(length);
  const head = await commit({
    authority: "runtime", type: "settle_capability_execution", callId, executionId: execution.executionId,
    outcome: "succeeded",
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: {
        ok: true, tool: "record", content, summary: options.toolResources ? "[command preview truncated]" : "Record observed.",
        ...(options.toolResources ? { data: { receipt: "host-record" } } : {}),
        ...(options.includeChange ? { change: { content: change } } : {}),
        progress: true, producedNewInformation: true,
      },
    },
  });
  const [source] = projectCanonicalCapabilityResultCompactionSources({ head, callId });
  expect(JSON.parse(source.content).adapterResult.result.content).toBe(content);
  const contextWindowTokens = options.contextWindowTokens ?? 131_072;
  const gateway = semanticContractFixture({ contextWindowTokens });
  if (options.digest) {
    const original = JSON.parse(source.content).adapterResult.result.content as string;
    const digest = original.match(/(?:origin|inspection|release)=[A-Z]+-\d+/g)?.join(", ");
    if (!digest) throw new Error("Missing receipt facts");
    gateway.store.registerSources([source]);
    gateway.store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", requestId, currentRequestFingerprint: hash(prompt),
      roleId: "worker", callId, objectiveFingerprint: hash(prompt), contextLane: "role_continuation",
      scopeId: `worker:${callId}:request-tool-results`, sourceRevision: head.revision,
      allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      sourceDigests: [{
        sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest,
      }],
      continuation: compactContinuation({ currentState: "Record inspected.", evidenceRefs: [source.sourceRef] }),
    });
  }
  const result = (await commit({
    authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: callId,
    outcome: "completed", summary: "The record was inspected.",
  })).state.results.at(-1)!;
  const call = (await commit({
    authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "reviewer",
    objective: prompt, dependencyResultRefs: [result.resultRef],
  })).state.calls.at(-1)!;
  const base = gateway.params.request as RequestExecutionScope;
  const context = deriveTestRequestExecutionScope(base, {
    requestId, prompt, contextCompactionStore: gateway.store,
    toolResources: options.toolResources,
    runnerConfig: { ...base.runnerConfig, steps: { ...base.runnerConfig.steps, "reviewer.decision": { timeoutMs: 5_000 } } },
  });
  // Use the runtime's estimator. Inspect the provider input independently of the scripted verdict.
  gateway.countInputTokens.mockResolvedValue(undefined);
  const verdict = options.verdict ?? "report_gaps";
  gateway.invoke.mockImplementation(async input => {
    const messages = input.messages as readonly ChatMessage[];
    const audit = JSON.parse(messages.at(-1)!.content);
    const pass = verdict === "pass";
    const finding = pass ? "The visible facts establish completion." : "A required fact is missing.";
    return { text: JSON.stringify({ decision: {
      action: verdict, reviewScopeId: audit.auditScope.reviewScopeId, summary: finding,
      gaps: pass ? [] : [{ kind: "missing_evidence", subjectRefs: [], factRefs: [], evidenceRefs: [], summary: finding }],
      audit: {
        evidenceAssessments: [{ evidenceRef: source.sourceRef, status: pass ? "supports" : "does_not_establish", finding }],
        completionAssessment: { status: pass ? "satisfied" : "gap", evidenceRefs: [], finding },
      },
    } }), meta: {} };
  });
  const reviewResult = await GENERIC_REVIEWER_EXECUTOR.execute({ context, call, ledger, availableChildRoleIds: [] });
  if (reviewResult.kind !== "terminal") throw new Error("Expected a terminal Reviewer verdict");
  expect(reviewResult).toMatchObject({
    outcome: "completed",
    receipt: { verdict, callerCallId: call.parentCallId, reviewerCallId: call.callId, sourceRevision: ledger.current().revision },
  });
  const returned = await commit({
    authority: "runtime", type: "return_child", callerCallId: call.parentCallId, childCallId: call.callId,
    outcome: reviewResult.outcome, summary: reviewResult.summary, receipt: reviewResult.receipt,
  });
  expect(returned.state.activeCallId).toBe(call.parentCallId);
  expect(returned.state.results.at(-1)?.receipt).toEqual(reviewResult.receipt);
  expect(gateway.invoke).toHaveBeenCalledTimes(1);
  const input = gateway.invoke.mock.calls[0]![0];
  expect(input.modelStep).toBe("reviewer.decision");
  const payload = buildOpenAIResponsesPayload(input);
  const visible = JSON.stringify(payload.input);
  const messages = input.messages as readonly ChatMessage[];
  const audit = JSON.parse(messages.at(-1)!.content);
  expect(audit.effects.map((item: { evidenceRef: string }) => item.evidenceRef)).toEqual([source.sourceRef]);
  return {
    effect: audit.effects[0],
    instructions: messages[0]!.content,
    missing: facts.filter(fact => !visible.includes(fact)),
    digestVisible: visible.includes(facts.join(", ")),
    complete: audit.auditScope.evidenceProjectionComplete,
    allowsPass: JSON.stringify([payload.text, payload.tools]).includes('"pass"'),
    sourceTokens: estimateTextTokens(content),
    payloadTokens: estimateTextTokens(JSON.stringify(payload)),
  };
}

test.each([false, true])("SUPER attaches confirmed writes to the reviewed execution once (compacted: %s)", async digest => {
  const toolResources = new RequestToolResources();
  const paths = ["site/index.html", "site/styles.css", "site/app.js", "site/products.json"];
  const read = vi.fn(async () => ({ paths, omitted: 0 }));
  toolResources.readFileWrites = read;
  const { effect, instructions } = await review(4_096, { digest, toolResources });
  expect(read).toHaveBeenCalledExactlyOnceWith({ receipt: "host-record" });
  expect(effect.confirmedFileWrites).toEqual({ paths, omitted: 0 });
  expect(instructions).toMatch(/missing_artifact only when evidence shows .* absent/);
  expect(instructions).toMatch(/missing_evidence .*unverified requirement/);
  await toolResources.dispose();
});

test("a tight SUPER context retains whole paths with an explicit omission count", async () => {
  const toolResources = new RequestToolResources();
  const paths = Array.from({ length: 128 }, (_, i) => `dir/${i}-${"ab12".repeat(36)}.txt`);
  toolResources.readFileWrites = async () => ({ paths, omitted: 1 });
  const { effect } = await review(1024, { toolResources, contextWindowTokens: 8_192 });
  const written = effect.confirmedFileWrites;
  expect(written.paths.length).toBeGreaterThan(0);
  expect(written.paths.length).toBeLessThan(paths.length);
  expect(written.paths).toEqual(paths.slice(0, written.paths.length));
  expect(written.omitted).toBe(paths.length + 1 - written.paths.length);
  await toolResources.dispose();
});

test.each([
  { length: 32_768, includeChange: false },
  { length: 32_769, includeChange: false },
  { length: 32_768, includeChange: true },
  { length: 32_769, includeChange: true },
])("a roomy SUPER review preserves all three facts at $length characters (change: $includeChange)",
  async ({ length, includeChange }) => {
    const result = await review(length, { includeChange });
    // Even adding a second copy of the source would leave ample room.
    expect(result.payloadTokens + result.sourceTokens).toBeLessThan(65_536);
    expect(result).toMatchObject({ missing: [], complete: true, allowsPass: true });
  });

test("a verified digest brings all three facts to the reviewer above the raw receipt limit", async () => {
  const result = await review(32_769, { digest: true });
  expect(result).toMatchObject({ digestVisible: true, missing: [], complete: true, allowsPass: true });
});

test.each(["pass", "report_gaps"] as const)(
  "a tight SUPER review discloses omissions and returns the model's %s verdict to its caller",
  async verdict => {
    const contextWindowTokens = 12_288;
    const result = await review(32_768, { contextWindowTokens, verdict });
    expect(result.sourceTokens).toBeGreaterThan(contextWindowTokens);
    expect(result).toMatchObject({ complete: false, allowsPass: true });
  },
);
