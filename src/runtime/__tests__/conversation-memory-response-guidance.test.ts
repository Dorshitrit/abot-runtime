import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { CONVERSATION_MEMORY_RESPONSE_GUIDANCE } from "../long-term-memory/conversation-authoring/prompt.js";
import { projectExecutionAgentMemory } from "../long-term-memory/initial-context.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { buildExecutionAgentResponseInput } from "../steps/execution-agent/response-input.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { createMemoryRecallHarness, modelMessages } from "./support/memory-recall-runner.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createSupervisorMemoryFusionFixture, MEMORY_PROPOSAL, memoryFusionSourceRef } from "./support/supervisor-memory-fusion-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const prompt = "Please remember that I prefer concise answers.";

function checkPresentationPolicy(messages: readonly ChatMessage[], enabled: boolean) {
  const policy = messages.flatMap(({ role, content }) =>
    content.split(CONVERSATION_MEMORY_RESPONSE_GUIDANCE).slice(1).map(() => role));
  expect(policy).toEqual(enabled ? ["system"] : []);
  expect(messages.filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
}

test("SUPER preserves proposals for finalization without exposing their status to the answer writer", async () => {
  const answerInputs = [];
  for (const expected of [[], [false], [true]]) {
    const f = createSupervisorMemoryFusionFixture({
      greeting: true,
      candidates: input => expected.map(explicitlyRequested => ({
        ...MEMORY_PROPOSAL, explicitlyRequested, sourceRef: explicitlyRequested ? memoryFusionSourceRef(input, 0) : null,
      })),
    });
    const result = await runRequestRunner(deriveTestRequestExecutionScope(f.request, { prompt }));
    expect(result.memoryCandidates?.map(item => item.assessment?.explicitlyRequested === true) ?? [])
      .toEqual(expected);
    const inputs = f.invoke.mock.calls.map(([input]) => input);
    expect(inputs.map(input => input.modelStep)).toEqual(["supervisor.decision", "supervisor.response"]);
    const gate = modelMessages(inputs[0]!);
    const writer = modelMessages(inputs[1]!);
    const gatePolicy = "A simple request to remember a fact can use a direct reply for app assessment.";
    expect(gate.flatMap(({ content, role }) => content.split(gatePolicy).slice(1).map(() => role))).toEqual(["system"]);
    expect(writer.some(({ content }) => content.includes(gatePolicy))).toBe(false);
    checkPresentationPolicy(gate, false);
    checkPresentationPolicy(writer, true);
    answerInputs.push(writer);
  }
  expect(answerInputs[1]).toEqual(answerInputs[0]);
  expect(answerInputs[2]).toEqual(answerInputs[0]);
});

test.each([true, false])("EA scopes one shared policy to direct and separate answers with memory enabled=%s", async enabled => {
  const { memory } = createMemoryRecallHarness({ policy: "execution-agent-v1", enabled, decide: () => ({ action: "respond" }) });
  const f = await createControlsEvidenceFixture({ prompt, longTermMemory: memory });
  const head = f.ledger.current();
  const options = { head, call: activeEvidenceCall(head), steeringSnapshot: f.steering.snapshot() };
  const memoryContext = projectExecutionAgentMemory(f.request, head.state.initialMemory, options.steeringSnapshot);
  const direct = buildExecutionAgentInput(f.request, {
    ...options, memoryContext, includeAcknowledgement: false, includeTitle: false, allowPlanner: false, allowAuditor: false,
  });
  expect(direct.contract.directResponseMemoryAuthoring !== undefined).toBe(enabled);
  checkPresentationPolicy(direct.messages, enabled);
  const raw = buildExecutionAgentResponseInput(f.request, options);
  checkPresentationPolicy(raw.messages, enabled);
  const decisions = direct.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
  const answer = raw.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
  expect(decisions).toContain("For an explicit save, use the requested destination.");
  expect(answer).not.toContain("use the requested destination");
  expect(answer).toContain("For each such notice, require binding.callId");
  expect(answer).toContain("Match a direct action and its result by executionId within the same attempt.");
  expect(answer).toContain("That action can precede the current response activation.");
  expect(answer).toContain("Neither ok:true nor a summary overrides failure.");
  if (enabled) {
    expect(answer).toContain("matching successful tool write");
    expect(answer).toContain("without a confirmed write");
    expect(answer).toContain("The app reports the outcome after your reply.");
  } else {
    expect(answer).toContain("only for a matching successful write");
    expect(answer).toContain("No commitments about future recall.");
    expect(answer).not.toContain("The app reports the outcome");
  }
  if (enabled) {
    const combined = buildExecutionAgentResponseInput(f.request, { ...options, memoryAuthoringMaxResponseChars: 1000 });
    checkPresentationPolicy(combined.messages, true);
  }
  expect(f.invoke).not.toHaveBeenCalled();
});
