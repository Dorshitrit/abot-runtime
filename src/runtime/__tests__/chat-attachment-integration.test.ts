import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { createFileSessionStore } from "../adapters/file-session-store.js";
import { createDefaultAttachmentStore } from "../default-environment-adapters.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createLocalRuntimeOwner } from "../local-host/app-owner.js";
import type { LocalPendingToolApproval } from "../local-host/request-approval-contracts.js";
import { makeOwnerControlPeer } from "./support/local-runtime-owner-peer.js";
import { handleRunRequest } from "../request/handler.js";
import {
  capsules, decision, filesystemScopeFixture, messages, type FilesystemModelInput, type FilesystemScriptCall,
} from "./support/filesystem-scope-integration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const sessionId = "active";
const text = "A private warehouse entry 45-8872";
const prompt = "What is inside?";
const policy = "execution-agent-v1";

async function fixture() {
  const f = await filesystemScopeFixture(policy);
  onTestFinished(f.close);
  const store = createFileSessionStore({ sessionsDir: f.config.paths.sessionsDir });
  await store.getOrCreateSession(sessionId);
  await store.updateSessionTitle(sessionId, "Established chat");
  const attachments = createDefaultAttachmentStore(f.config);
  const file = await attachments.saveAttachment({
    sessionId, requestId: "upload-10", kind: "file", mimeType: "text/plain", name: "manifest.txt", bytes: Buffer.from(text),
  });
  return { ...f, store, attachments, file };
}

function scriptSteps(id: string): FilesystemScriptCall[] {
  return [
    {step: "execution.decision", output: decision({ action: "search_tools", query: "read_attachment" })},
    {step: "execution.decision", output: decision({
      action: "invoke_capability", workingDirectory: ".", capabilityId: "read_attachment", selectionControls: { id },
    })},
    {step: "execution.decision", output: decision({ action: "respond" })},
    {step: "execution.response", output: "Found."},
  ];
}

function assertEvidence(calls: FilesystemModelInput[], id: string, lane: "current" | "earlier") {
  expect(capsules(calls[0]!, "chat_attachments")).toMatchObject([{ role: "system", [lane]: [{ id, name: "manifest.txt" }] }]);
  const initial = messages(calls[0]!);
  expect(initial.filter(m => m.role === "user").at(-1)?.content).toBe(prompt);
  expect(JSON.stringify(initial)).not.toContain(text);
  expect(JSON.stringify(initial)).not.toContain("upload-10");
  const results = capsules(calls.at(-1)!, "runtime_execution_capability_result_v1");
  expect(results).toHaveLength(1);
  const result = results[0]!.result as {outcome: string; adapterResult: {result: {content: string}}};
  expect(result.outcome).toBe("succeeded");
  expect(JSON.parse(result.adapterResult.result.content)).toMatchObject({ id, text, complete: true, nextStartChar: null });
}

it("keeps the original turn and reads again in a reloaded chat without retaining tool contents", async () => {
  const f = await fixture();
  for (const lane of ["current", "earlier"] as const) {
    const script = f.script(scriptSteps(f.file.id));
    await handleRunRequest({send: (data: string) => f.events.push(JSON.parse(data))} as unknown as WebSocket, {
      type: "run_request", requestId: "turn-" + lane, sessionId, input: prompt,
      ...(lane === "current" ? { attachments: [f.file] } : {}),
      agentMode: "reasoning", toolPermissionMode: "full_plus", modelPreference: { profileId: "scripted", scope: "all" },
    }, {
      runtimeConfig: f.config, toolRegistry: f.registry, modelGatewayClient: script.model,
      sessionStore: createFileSessionStore({ sessionsDir: f.config.paths.sessionsDir }), attachmentStore: f.attachments,
    });
    script.assertComplete();
    assertEvidence(script.invoke.mock.calls.map(([input]) => input), f.file.id, lane);
  }
  const record = await f.store.getSessionById(sessionId);
  expect(record!.messages.filter(m => m.role === "user").map(m => m.content)).toEqual([prompt, prompt]);
  expect(JSON.stringify(record!.messages)).not.toContain(text);
  expect(f.events.filter(event => event.name === "tool.completed" && event.ok === true)).toHaveLength(2);
});

it("requires the ordinary Ask approval and restores the same attachment before a durable read", async () => {
  const f = await fixture();
  await f.store.appendMessage(sessionId, "user", "Please keep this.", { requestId: "previous", attachments: [f.file] });
  await f.store.appendMessage(sessionId, "assistant", "Okay.", { requestId: "previous" });
  const script = f.script(scriptSteps(f.file.id));
  const owner = await createLocalRuntimeOwner(f.config, { models: script.model, tools: f.registry });
  const { peer } = makeOwnerControlPeer("chat-attachments");
  const ids = { sessionId, requestId: "ask-read" };
  try {
    await owner.call("request.run", [{
      type: "run_request", ...ids, text: prompt, toolPermissionMode: "ask", agentMode: "reasoning",
      modelPreference: { profileId: "scripted", scope: "all" },
    }, { durableApprovals: true, approvalAvailable: true }], peer);
    const [approval] = await owner.call("request.approvals", [sessionId], peer) as LocalPendingToolApproval[];
    expect(approval?.wait).toBeDefined();
    expect(JSON.stringify(script.invoke.mock.calls.map(([call]) => call.messages))).not.toContain(text);
    expect(await owner.call("request.approval.decide", [{
      ...ids, approvalId: approval.request.approvalId, ...approval.wait, commandId: "read", approved: true,
    }], peer)).toMatchObject({ accepted: true });
    await owner.whenIdle?.();
    script.assertComplete();
    assertEvidence(script.invoke.mock.calls.map(([input]) => input), f.file.id, "earlier");
  } finally {
    await owner.stop();
  }
}, 20_000);
