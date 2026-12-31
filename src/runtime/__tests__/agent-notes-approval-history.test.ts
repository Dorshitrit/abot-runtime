import { afterEach, beforeEach, expect, test } from "vitest";
import type { ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import { createAgentDatabase } from "../../agent-database/index.js";
import { successResult } from "../../plugin-sdk/index.js";
import { projectExecutionHistoryContent } from "../../sessions/memory/execution-observation.js";
import type { SessionRecord } from "../../sessions/types.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createLocalRuntimeOwner } from "../local-host/app-owner.js";
import type { LocalPendingToolApproval } from "../local-host/request-approval-contracts.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { decision, filesystemScopeFixture } from "./support/filesystem-scope-integration-fixture.js";
import { makeOwnerControlPeer } from "./support/local-runtime-owner-peer.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const marker: ToolModuleDeclaration = {
  definition: { name: "marker", routingCapability: "semantic_lookup", catalogGroups: ["knowledge"] },
  normalInvocation: {
    version: 1, operations: [{
      operationId: "inspect_marker", summary: "Inspect a marker.", effect: "read_only", approval: "always",
      input: { type: "object", additionalProperties: false, properties: {}, required: [] },
    }],
  },
  implementation: async () => successResult({ content: "Reusable marker" }),
};

test.each([false, true])("approval resume keeps Notes out of history after access revocation (re-enabled = %s)", async reenable => {
  const f = await filesystemScopeFixture("execution-agent-v1");
  const { peer } = makeOwnerControlPeer("notes-history");
  const sessionId = "notes-session";
  const requestId = "notes-request";
  const details = "Request-only private details";
  const script = f.script([
    { step: "execution.decision", output: decision({ action: "search_tools", query: "tables" }) },
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "read_tables", workingDirectory: ".",
      selectionControls: { operation: "note_details", argumentsJson: "{}" },
    }) },
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "manage_tables",
      selectionControls: { operation: "notes", argumentsJson: JSON.stringify({ notes: "New summary" }) },
    }) },
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "read_tables",
      selectionControls: { operation: "catalog", argumentsJson: "{}" },
    }) },
    { step: "execution.decision", output: decision({ action: "search_tools", query: "marker" }) },
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "inspect_marker",
    }) },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: "Done." },
  ]);
  const owner = await createLocalRuntimeOwner(f.config, {
    models: script.model, tools: createConfiguredToolRegistry(f.config, [marker]),
  });
  try {
    const db = createAgentDatabase({
      runtimeDirectory: f.config.paths.runtimeDir, environmentId: f.config.runtimeId, withLock: withFileLock,
    });
    await db.changeAccess({ enabled: true, expectedRevision: 0 });
    await db.change({ kind: "notes", requestId: "initial", expectedRevision: 0, details,
      preferences: { firstName: "PersonalMarker", timeZone: "Pacific/Marquesas" } });
    await owner.call("sessions.getOrCreateSession", [sessionId], peer);
    await owner.call("sessions.updateSessionTitle", [sessionId, "Existing chat"], peer);
    const outcome = await owner.call("request.run", [{
      type: "run_request", sessionId, requestId, text: "Update my notes and inspect the marker.",
      toolPermissionMode: "ask", agentMode: "reasoning", modelPreference: { profileId: "scripted", scope: "all" },
    }, { durableApprovals: true, approvalAvailable: true }], peer);
    expect(outcome).toMatchObject({ kind: "awaiting_approval" });
    const beforeResume = script.invoke.mock.calls.length;
    expect(JSON.stringify(script.invoke.mock.calls[0]![0].messages)).toContain("PersonalMarker");
    expect(JSON.stringify(script.invoke.mock.calls.at(-1)![0].format)).toContain("search_local_data");
    expect(JSON.stringify(script.invoke.mock.calls[2]![0].messages)).toContain(details);
    expect(await db.query({ kind: "notes" })).toMatchObject({ notes: "New summary" });
    const [approval] = await owner.call("request.approvals", [sessionId], peer) as LocalPendingToolApproval[];
    await db.changeAccess({ enabled: false, expectedRevision: 1 });
    if (reenable) await db.changeAccess({ enabled: true, expectedRevision: 2 });
    const result = await owner.call("request.approval.decide", [{
      sessionId, requestId, approvalId: approval!.request.approvalId,
      ...approval!.wait!, commandId: "continue", approved: true,
    }], peer);
    expect(result).toEqual({ accepted: true });
    await owner.whenIdle?.();
    script.assertComplete();
    // The unrelated marker can resume, but only one search source is still authorized.
    const resumed = script.invoke.mock.calls[beforeResume]![0];
    expect(resumed.modelStep).toBe("execution.decision");
    expect(JSON.stringify(resumed.messages)).not.toMatch(/PersonalMarker|Pacific\/Marquesas/);
    expect(JSON.stringify(resumed.format)).not.toContain("search_local_data");
    const session = await owner.call("sessions.getSessionById", [sessionId], peer) as SessionRecord;
    expect(JSON.stringify(session.messages)).not.toContain("PersonalMarker");
    const history = projectExecutionHistoryContent(session.messages.at(-1)!);
    expect(history).toContain("Reusable marker");
    expect(history).toContain("read_tables");
    expect(history).toContain("catalog");
    expect(history).not.toContain(details);
    expect(history).not.toContain("New summary");
    expect(history).not.toContain("note_details");
    expect(history).not.toContain("manage_tables");
  } finally {
    await owner.stop();
    await owner.whenIdle?.();
    await f.close();
  }
}, 20_000);
