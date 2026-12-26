import { workerFusedReply } from "./support/worker-evidence-script.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type WebSocket from "ws";
import { createTurnExecutionReceipt } from "../../sessions/memory/turn-execution-receipt.js";
import { SESSION_MEMORY_PROTECTED_TURN_COUNT } from "../context/session-memory/contracts.js";
import * as historyRouting from "../context/super-compaction/history-routing.js";
import * as tokenCount from "../model/input-token-count.js";
import * as capabilityComposition from "../request/worker-capability-composition.js";
import { createRuntimeKnowledgeSkillStore } from "../knowledge-skills/personal-store.js";
import { SKILL_CREATOR } from "../knowledge-skills/builtins/skill-creator.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { SupervisorSkillAuthoringSelection } from "../steps/supervisor-skill-authoring/contract.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";
import { capsules, decision, exactSkillOutput, messages, type KnowledgeModelInput } from "./support/knowledge-skills-request-fixture.js";
import { defaultSupervisorPresentation, supervisorFormatName } from "./support/supervisor-model-phases.js";

type Fixture = Awaited<ReturnType<typeof createSchedulerRuntimeFixture>>;
const fixtures: Fixture[] = [];
const metadata = { name: "Review conventions", description: "For code review." };
const body = "# Review conventions\n\nRead the diff before editing.\nKeep unchanged guidance.";
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

async function runAuthoring(f: Fixture, options: {
  requestId: string;
  selection: SupervisorSkillAuthoringSelection;
  discoveryIds?: readonly string[];
  expectedDiscoveryCalls?: number;
  body?: string;
  followUp?: string;
  beforeAuthoring?: (input: KnowledgeModelInput) => void | Promise<void>;
  inspectRouting?: (input: KnowledgeModelInput) => void;
  inspectRaw?: (input: KnowledgeModelInput) => void;
  inspectResponse?: (input: KnowledgeModelInput) => void;
}) {
  const phases: string[] = [];
  let discoveryCalls = 0;
  let assertion: unknown;
  f.invoke.mockImplementation(async (input) => {
    try {
      if (input.modelStep === "tool_payload.raw") {
        phases.push("raw");
        expect(options.body).toBeDefined();
        options.inspectRaw?.(input);
        return { text: options.body!, meta: {} };
      }
      if (input.modelStep === "supervisor.response") {
        phases.push("response");
        if (options.body) expect(capsules(input, "runtime_child_result")).toHaveLength(options.followUp ? 2 : 1);
        options.inspectResponse?.(input);
        return { text: "The requested Skill operation is complete.", meta: {} };
      }
      if (input.modelStep === "worker.decision") {
        phases.push("worker.decision");
        return workerFusedReply(input, { action: "return_result" },
          phases.includes("raw") ? "Use a checklist for future reviews." : "");
      }
      if (input.modelStep === "worker.result") {
        phases.push("worker.result");
        return { text: "The requested personal guidance is ready for the root's authoring operation.", meta: {} };
      }
      expect(input.modelStep).toBe("supervisor.decision");
      const phase = supervisorFormatName(input);
      if (!phase) throw new Error("Missing supervisor format");
      phases.push(phase);
      if (phases.includes("raw")) {
        expect(JSON.stringify(input.format)).not.toContain('"author_skill"');
        expect(exactSkillOutput(input, options.selection.action)).toMatchObject({ skillId: expect.any(String) });
        const first = !phases.slice(phases.indexOf("raw")).includes("worker.decision");
        expect(capsules(input, "runtime_child_result")).toHaveLength(first ? 1 : 2);
        if (first && options.followUp) return { text: decision({
          action: "invoke_role", roleId: "worker", objective: options.followUp,
          workerCapabilityScope: { catalogGroupIds: ["knowledge"] },
        }), meta: {} };
        return { text: decision({ action: "respond" }), meta: {} };
      }
      if (phase === "supervisor_fused_routing") {
        expect(JSON.stringify(input.format)).not.toContain('"author_skill"');
        return { text: decision({ action: "invoke_role", roleId: "worker", objective: "Prepare the requested personal Skill change.", workerCapabilityScope: { catalogGroupIds: ["knowledge"] } }), meta: {} };
      }
      if (phase === "supervisor_fused_entry" || phase === "supervisor_skill_selection") {
        expect(phases).not.toContain("supervisor_skill_authoring");
        expect(JSON.stringify(input.format)).not.toContain('"create_skill"');
        const read = discoveryCalls++ === 0 && options.discoveryIds;
        return { text: decision({ ...(phase === "supervisor_fused_entry" ? defaultSupervisorPresentation(input) : {}),
          ...(read ? { action: "read_skills", skillIds: read }
            : phase === "supervisor_fused_entry" ? { requiresProcedure: true } : { action: "continue" }) }), meta: {} };
      }
      if (phase === "supervisor_decision" || phase === "supervisor_resume_skill_routing") {
        if (phase === "supervisor_resume_skill_routing") discoveryCalls += 1;
        expect(phases.filter((entry) => entry === phase)).toHaveLength(1);
        expect(capsules(input, "runtime_child_result")).toContainEqual(expect.objectContaining({ roleId: "worker" }));
        options.inspectRouting?.(input);
        return { text: decision({ action: "author_skill" }), meta: {} };
      }
      expect(phase).toBe("supervisor_skill_authoring");
      expect(phases.filter((entry) => entry === phase)).toHaveLength(1);
      await options.beforeAuthoring?.(input);
      return { text: decision(options.selection), meta: {} };
    } catch (error) { assertion ??= error; throw error; }
  });
  const events: Record<string, unknown>[] = [];
  await f.application.requests.handle({ send(text: string) { events.push(JSON.parse(text)); } } as unknown as WebSocket, {
    type: "run_request", requestId: options.requestId, sessionId: "session",
    text: ["Save the requested personal review guidance; preserve existing instructions when editing.", options.followUp].filter(Boolean).join(" "),
    agentMode: "reasoning", modelPreference: { profileId: "scheduled-model", scope: "all" }, toolPermissionMode: "full_access",
  });
  if (assertion) throw assertion;
  expect(events.filter(({ type }) => type === "failed")).toEqual([]);
  expect(events).toContainEqual(expect.objectContaining({ type: "completed" }));
  expect(discoveryCalls).toBe(options.expectedDiscoveryCalls ?? 2);
  const authoring = phases.indexOf("supervisor_skill_authoring");
  expect(phases.slice(0, authoring).filter((phase) => ["supervisor_fused_routing", "worker.decision", "worker.result", "supervisor_decision", "supervisor_resume_skill_routing"].includes(phase)))
    .toEqual(["supervisor_fused_routing", "worker.decision", "worker.result", ...(options.expectedDiscoveryCalls === 1 ? ["supervisor_decision"] : ["supervisor_resume_skill_routing"]) ]);
  expect(phases.slice(authoring + 1)).toEqual([
    ...(options.body ? ["raw", "supervisor_decision"] : []),
    ...(options.followUp ? ["worker.decision", "supervisor_resume_skill_routing"] : []),
    "response",
  ]);
  return { phases, events };
}

function canonicalPayload(input: KnowledgeModelInput) {
  const prefix = "Canonical runtime context:\n";
  const message = messages(input).find(({ content }) => content.startsWith(prefix));
  expect(message).toBeDefined();
  return JSON.parse(message!.content.slice(prefix.length));
}

test("SUPER creates once, reuses the routing descriptor snapshot and decides from the receipt", async () => {
  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1"); fixtures.push(f);
  const reads = vi.fn();
  const compose = capabilityComposition.createRequestWorkerCapabilityProvider;
  vi.spyOn(capabilityComposition, "createRequestWorkerCapabilityProvider").mockImplementation((params) => {
    const provider = compose(params);
    return { ...provider, getDescriptors: () => { reads(); return provider.getDescriptors(); } };
  });
  let savedId = "";
  let routingDescriptorReads = 0;
  await runAuthoring(f, {
    requestId: "create", selection: { action: "create_skill", ...metadata },
    discoveryIds: [SKILL_CREATOR.skillId], body,
    inspectRouting() { routingDescriptorReads = reads.mock.calls.length; },
    beforeAuthoring: async () => {
      expect(routingDescriptorReads).toBeGreaterThan(0);
      expect(reads).toHaveBeenCalledTimes(routingDescriptorReads);
    },
    inspectRaw(input) {
      expect(canonicalPayload(input).acceptedCapability.controls).toEqual(metadata);
      expect(capsules(input, "runtime_core_skill_read_v1")).toContainEqual(expect.objectContaining({
        document: expect.objectContaining({ skillId: SKILL_CREATOR.skillId }),
      }));
    },
    inspectResponse(input) { savedId = exactSkillOutput(input, "create_skill").skillId as string; },
  });
  expect(createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir).read(savedId))
    .toMatchObject({ ...metadata, content: body, revision: 1 });
});

test("SUPER can delegate remaining work after saving without offering another save", async () => {
  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1"); fixtures.push(f);
  await runAuthoring(f, {
    requestId: "save-and-continue", selection: { action: "create_skill", ...metadata }, body,
    followUp: "Then recommend a way to apply the conventions.",
    inspectResponse(input) {
      expect(capsules(input, "runtime_child_result")).toContainEqual(
        expect.objectContaining({ summary: expect.stringContaining("Use a checklist for future reviews.") }),
      );
      expect(exactSkillOutput(input, "create_skill")).toMatchObject({ revision: 1 });
    },
  });
  expect(createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir).list().filter(({ name }) => name === metadata.name))
    .toHaveLength(1);
});

test("SUPER saves a Skill after compacting session history with a retained execution receipt", async () => {
  const compact = vi.fn(async () => "Earlier review guidance.");
  vi.spyOn(historyRouting, "resolvePolicySessionMemoryCompactor").mockReturnValue({ compact });
  vi.spyOn(tokenCount, "countModelInputTokens").mockImplementation(async ({ format, messages, invocation }) => {
    if (typeof format !== "object" || format?.name !== "supervisor_skill_authoring") return undefined;
    const hasOldestTurn = messages.some(message => message.content === "Review request 0");
    return hasOldestTurn ? invocation.profile.contextWindowTokens : 1_000;
  });

  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1");
  fixtures.push(f);
  const sessions = f.application.services.sessions;
  const retainedReply = "The requested review was completed.";
  for (let i = 0; i <= SESSION_MEMORY_PROTECTED_TURN_COUNT; i++) {
    const requestId = `prior-review-${i}`;
    await sessions.appendMessage("session", "user", `Review request ${i}`, { requestId });
    const latest = i === SESSION_MEMORY_PROTECTED_TURN_COUNT;
    const receipt = latest ? createTurnExecutionReceipt(requestId, [{ capabilityId: "read_text", outcome: "succeeded" }]) : undefined;
    await sessions.appendMessage("session", "assistant", latest ? retainedReply : `Review findings ${i}`, {
      requestId, grounding: "conversation", ...(receipt ? { executionReceipt: receipt } : {}),
    });
  }

  let savedId = "";
  await runAuthoring(f, {
    requestId: "save-after-compaction", selection: { action: "create_skill", ...metadata }, body,
    discoveryIds: [SKILL_CREATOR.skillId],
    beforeAuthoring(input) {
      expect(compact).toHaveBeenCalledOnce();
      expect(messages(input)).toContainEqual({ role: "assistant", content: retainedReply });
      expect(messages(input).some(message => message.content === "Review request 0")).toBe(false);
    },
    inspectResponse(input) { savedId = exactSkillOutput(input, "create_skill").skillId as string; },
  });
  expect(createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir).read(savedId))
    .toMatchObject({ ...metadata, content: body, revision: 1 });
});

test.each([false, true])("SUPER edits an exact target without a second selection; target already read=%s", async (alreadyRead) => {
  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1"); fixtures.push(f);
  const store = createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir);
  const target = await store.create({ ...metadata, content: body });
  const edited = body + "\nReport material findings.";
  const updates = alreadyRead ? { name: "Team review", description: "For reviewing team changes." } : {};
  const { events } = await runAuthoring(f, {
    requestId: "update", selection: { action: "update_skill", skillId: target.skillId, ...updates },
    ...(alreadyRead ? { discoveryIds: [target.skillId] } : {}), body: edited,
    inspectRaw(input) {
      const context = canonicalPayload(input);
      expect(context.acceptedCapability.controls).toEqual({ skillId: target.skillId, expectedRevision: 1, ...updates });
      expect(context.targetContext).toMatchObject({ targetParam: "skillId", targetPath: target.skillId, presentation: "full" });
      expect(messages(input).filter(({ content }) => content.endsWith(body))).toHaveLength(1);
    },
    inspectResponse(input) { expect(exactSkillOutput(input, "update_skill")).toMatchObject({ skillId: target.skillId, revision: 2 }); },
  });
  expect(store.read(target.skillId)).toMatchObject({ ...metadata, ...updates, content: edited, revision: 2 });
  expect(events.filter((event) => JSON.stringify(event).includes("Read Skills: " + target.name))).toHaveLength(1);
});

test("a failed unrelated lookup does not disable a requested create", async () => {
  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1"); fixtures.push(f);
  await runAuthoring(f, { requestId: "lookup-failed", discoveryIds: ["missing-skill"], expectedDiscoveryCalls: 3,
    selection: { action: "create_skill", ...metadata }, body });
  expect(createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir).list()).toContainEqual(expect.objectContaining(metadata));
});

test("no-save reason reaches response after a Skill read without another route or RAW call", async () => {
  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1"); fixtures.push(f);
  const reason = "The requested edit target was not specified.";
  await runAuthoring(f, { requestId: "no-save", discoveryIds: [SKILL_CREATOR.skillId],
    selection: { action: "no_save", reason }, inspectResponse(input) {
      expect(capsules(input, "runtime_supervisor_response_recommendation_v1")).toContainEqual(expect.objectContaining({
        outcome: "no_save", responseRecommendation: reason,
      }));
    } });
  expect(createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir).list().filter(({ source }) => source === "personal")).toEqual([]);
});

test("a target archived after selection ends in response without RAW or retargeting", async () => {
  const f = await createSchedulerRuntimeFixture("supervisor-worker-v1"); fixtures.push(f);
  const store = createRuntimeKnowledgeSkillStore(f.config.paths.runtimeDir);
  const target = await store.create({ ...metadata, content: body });
  await runAuthoring(f, { requestId: "archived", selection: { action: "update_skill", skillId: target.skillId },
    beforeAuthoring: async () => { await store.personalSkills.archive(target.skillId, target.revision); },
    inspectResponse(input) {
      expect(capsules(input, "runtime_supervisor_response_recommendation_v1")).toContainEqual(expect.objectContaining({ outcome: "no_save" }));
    } });
  expect(store.read(target.skillId)).toBeUndefined();
});
