import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { createAgentDatabase } from "../../agent-database/index.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createKnowledgeSkillsToolModule } from "../capabilities/knowledge-skills/tool-module.js";
import { fixtureFileReader } from "./support/file-output-handler-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { buildRuntimeModelExecutionPolicy } from "../config/model-execution-policy.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { handleRunRequest } from "../request/handler.js";
import { capsules, decision, filesystemScopeFixture } from "./support/filesystem-scope-integration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

it.each(["shared", "other profile", "revoked", "model off", "overflow"])(
  "restricts the passive summary to the selected Supervisor answer (%s)", async scenario => {
    const policy = "supervisor-worker-v1";
    const f = await filesystemScopeFixture(policy, 32_000, ["fixture-files.read_file"]);
    const toolRegistry = createConfiguredToolRegistry(f.config, [createKnowledgeSkillsToolModule(), fixtureFileReader]);
    onTestFinished(f.close);
    const database = createAgentDatabase({
      runtimeDirectory: f.config.paths.runtimeDir, environmentId: f.config.runtimeId, withLock: withFileLock,
    });
    await database.changeAccess({ enabled: true, expectedRevision: 0 });
    await database.change({ kind: "notes", requestId: "seed", expectedRevision: 0,
      notes: "Private summary", details: "Secret details", preferences: {
        preferredLanguage: "he", firstName: "TestName", responseStyle: "detailed", timeZone: "Pacific/Marquesas",
      }, sharedWith: [scenario === "other profile" ? "unselected" : "scripted"] });
    const tables = scenario === "model off" ? "disabled" : "enabled";
    const profile = buildRuntimeModelExecutionPolicy({ execution: { policy, tables } })!;
    const script = f.script([
      { step: "supervisor.decision", output: decision({ action: "invoke_role", roleId: "worker",
        objective: "Inspect available records.", workerCapabilityScope: { catalogGroupIds: ["read"] } }) },
      { step: "worker.decision", output: input => workerFusedReply(input, { action: "return_result" }, "Checked.").text },
      { step: "worker.result", output: "No records inspected." },
      { step: "supervisor.decision", output: decision({ action: "respond" }) },
      { step: "supervisor.decision", output: decision({ action: "respond" }) },
      { step: "supervisor.response", output: "Done." },
    ]);
    const invoke = script.invoke.getMockImplementation()!;
    if (scenario === "revoked") script.invoke.mockImplementationOnce(async input => {
      const result = await invoke(input);
      await database.change({ kind: "notes", requestId: "stop", expectedRevision: 1, sharedWith: [] });
      return result;
    });
    const count = vi.mocked(script.model.countInputTokens!);
    const original = count.getMockImplementation()!;
    if (scenario === "overflow") count.mockImplementation(async input => {
      const originalCount = await original(input);
      if (!originalCount || !JSON.stringify(input.messages).includes("Private summary")) return originalCount;
      return { ...originalCount, inputTokens: 40_000 };
    });
    await handleRunRequest({ send: (data: string) => f.events.push(JSON.parse(data)) } as unknown as WebSocket, {
      type: "run_request", requestId: "personal", sessionId: "filesystem-session", input: "Hello.",
      agentMode: "reasoning", toolPermissionMode: "ask", modelPreference: { profileId: "scripted", scope: "all" },
    }, {
      runtimeConfig: { ...f.config, modelExecutionPolicies: { scripted: profile } },
      sessionStore: f.sessions, toolRegistry, modelGatewayClient: script.model,
    });
    script.assertComplete();
    const calls = script.invoke.mock.calls.map(([input]) => input);
    const answer = calls.at(-1)!;
    expect(JSON.stringify(calls.slice(0, -1))).not.toMatch(/Private summary|TestName/);
    expect(JSON.stringify(calls)).not.toMatch(/Secret details|sharedWith|update_notes/);
    expect(JSON.stringify(f.events)).not.toMatch(/Private summary|Secret details|TestName/);
    if (scenario === "other profile" || scenario === "model off") expect(JSON.stringify(calls)).not.toContain("Pacific/Marquesas");
    if (scenario === "overflow") expect(JSON.stringify(count.mock.calls)).toContain("Private summary");
    if (scenario !== "shared") {
      expect(capsules(answer, "agent_notes_v1")).toEqual([]);
      return;
    }
    expect(capsules(answer, "runtime_request_time_v1")).toMatchObject([{ timeZone: "Pacific/Marquesas" }]);
    expect(capsules(answer, "agent_notes_v1")).toMatchObject([{
      notes: "Private summary", preferences: { firstName: "TestName", preferredLanguage: "he", responseStyle: "detailed" },
    }]);
  },
);
