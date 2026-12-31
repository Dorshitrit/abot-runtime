import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { builtinKnowledgeSkillStore } from "../knowledge-skills/catalog.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  capabilityResults, capsules, decision, exactSkillOutput, messages, type KnowledgeModelInput,
} from "./support/knowledge-skills-request-fixture.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";
import { stableDecisionVariants, type DecisionSchemaNode } from "./support/stable-decision-fixture.js";
import { defaultSupervisorPresentation, supervisorFormatName } from "./support/supervisor-model-phases.js";

const studio = builtinKnowledgeSkillStore.read("abot-studio")!;
const modelName = "Automation Builder (ABot Studio)";
const schedule = "Every day at 9 AM, send me a summary of technology news in this chat.";
const draft = "Build an automation draft with a daily 9 AM trigger to collect and summarize technology news.";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function requestStudio(input: KnowledgeModelInput) {
  const choice = input.modelStep === "execution.decision"
    ? { action: "read_skills", names: [modelName] }
    : { ...defaultSupervisorPresentation(input), action: "read_skills", skillIds: [studio.skillId] };
  return { text: decision(choice), meta: {} };
}

function expectDiscovery(input: KnowledgeModelInput) {
  const system = messages(input).filter(message => message.role === "system").map(message => message.content).join("\n");
  const format = input.format as { schema: DecisionSchemaNode };
  const read = stableDecisionVariants(format.schema)
    .find(({ properties }) => properties?.action?.enum?.includes("read_skills"))?.properties;
  if (input.modelStep === "execution.decision") {
    expect(system).toContain(`${modelName} [${studio.skillId}]: ${studio.description}`);
    expect(read?.names?.items?.enum).toContain(modelName);
    return;
  }
  expect(supervisorFormatName(input)).toBe("supervisor_fused_entry");
  const line = system.split("\n").find(text => text.startsWith('{"kind":"runtime_supervisor_skill_candidates_v1"'));
  expect(JSON.parse(line!).skills).toContainEqual({ skillId: studio.skillId, name: modelName, description: studio.description });
  expect(read?.skillIds?.items?.enum).toContain(studio.skillId);
}

function expectNoGuidance(input: KnowledgeModelInput) {
  const text = messages(input).map(message => message.content).join("\n");
  expect(text).not.toContain(studio.content);
  expect(text).not.toContain(JSON.stringify(studio.content));
  expect(capsules(input, "runtime_core_skill_read_v1")).toEqual([]);
  expect(capabilityResults(input)).toEqual([]);
}

function expectStudioGuidance(input: KnowledgeModelInput) {
  const document = { ...studio, source: "system" };
  if (input.modelStep?.startsWith("execution.")) {
    expect(exactSkillOutput(input, "read_skills")).toEqual({ skills: [document] });
    return;
  }
  expect(capsules(input, "runtime_core_skill_read_v1")).toMatchObject([{
    authority: "passive_reference", purpose: "skill_guidance",
    read: { selectors: [studio.skillId] }, document,
  }]);
}

describe.each(["execution-agent-v1", "supervisor-worker-v1"] as const)("%s Studio discovery", policy => {
  test.each([
    { prompt: schedule, read: false },
    { prompt: draft, read: true },
  ])("scripted read=$read for $prompt", async ({ prompt, read }) => {
    const fixture = await createSchedulerRuntimeFixture(policy);
    onTestFinished(fixture.dispose);
    const ea = policy === "execution-agent-v1";
    if (read) fixture.invoke.mockImplementationOnce(async input => requestStudio(input));
    await fixture.runOrdinaryRequest(prompt);
    const calls = fixture.invoke.mock.calls.map(([input]) => input);
    const role = ea ? "execution" : "supervisor";
    expect(calls.map(input => input.modelStep)).toEqual([
      role + ".decision", ...(read ? [role + ".decision"] : []), role + ".response",
    ]);
    expectDiscovery(calls[0]!);
    expectNoGuidance(calls[0]!);
    for (const input of calls) {
      expect(messages(input).filter(message => message.role === "user" && message.content === prompt)).toHaveLength(1);
    }
    calls.slice(1).forEach(read ? expectStudioGuidance : expectNoGuidance);
  });
});
