import { afterEach, beforeEach, expect, onTestFinished, test } from "vitest";
import type WebSocket from "ws";
import { createFileSessionStore } from "../adapters/file-session-store.js";
import { createFileAttachmentStore } from "../attachments/store.js";
import { REQUEST_TOOL_RESULTS_MESSAGE_KIND, type RequestToolResult } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { handleRunRequest } from "../request/handler.js";
import { capsules, decision, filesystemScopeFixture, type FilesystemModelInput } from "./support/filesystem-scope-integration-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function readReceipt(input: FilesystemModelInput) {
  const receipts = capsules(input, REQUEST_TOOL_RESULTS_MESSAGE_KIND)
    .flatMap(packet => packet.results as RequestToolResult[])
    .filter(result => result.capabilityId === "read_attachment");
  expect(receipts).toMatchObject([{ outcome: "succeeded" }]);
  // Worker receives the adapter result. The final author sees the deduplicated summary.
  if (input.modelStep === "supervisor.response") {
    const summary = receipts[0]!.summary;
    if (!summary) throw new Error("Missing attachment summary");
    return JSON.parse(summary);
  }
  const receipt = receipts[0]!.adapterResult;
  if (receipt?.kind !== "registered_tool_execution_result_v1") throw new Error("Missing attachment read");
  return JSON.parse(receipt.result.content);
}

const text = "prefix:SHORE-824:suffix";
test.each([
  { controls: {}, start: 0, end: text.length },
  { controls: { startChar: null, maxChars: null }, start: 0, end: text.length },
  { controls: { startChar: 7, maxChars: 9 }, start: 7, end: 16 },
])("SUPER reads a prior attachment by exact id with controls $controls", async ({ controls, start, end }) => {
  const f = await filesystemScopeFixture("supervisor-worker-v1");
  onTestFinished(f.close);
  const { sessionsDir, attachmentsDir } = f.config.paths;
  const attachmentStore = createFileAttachmentStore({ attachmentsDir });
  const seed = createFileSessionStore({ sessionsDir });
  const sessionId = "active";
  const other = await attachmentStore.saveAttachment({
    sessionId, requestId: "upload", kind: "file", mimeType: "text/plain",
    name: "notes.txt", bytes: Buffer.from("unselected-private-body"),
  });
  const file = await attachmentStore.saveAttachment({
    sessionId, requestId: "upload", kind: "file", mimeType: "text/plain",
    name: "ticket.txt", bytes: Buffer.from(text),
  });
  await seed.appendMessage(sessionId, "user", "Keep these for later.", { requestId: "upload", attachments: [other, file] });
  await seed.appendMessage(sessionId, "assistant", "Received.", { requestId: "upload" });
  await seed.updateSessionTitle(sessionId, "Travel");
  const sessionStore = createFileSessionStore({ sessionsDir });
  const objective = "Read the ticket from my last message and tell me the booking code.";
  const script = f.script([
    { step: "supervisor.decision", output: decision({
      action: "invoke_role", roleId: "worker", objective, workerCapabilityScope: { catalogGroupIds: ["read"] },
    }) },
    { step: "worker.decision", output: input => {
      const [catalog] = capsules(input, "chat_attachments");
      expect(catalog).toMatchObject({
        current: [], earlier: [{ id: other.id }, { id: file.id, name: file.name, turnsAgo: 1 }],
      });
      const earlier = catalog!.earlier as { name: string; id: string }[];
      const selected = earlier.find(entry => entry.name === "ticket.txt");
      return workerFusedReply(input, {
        action: "invoke_capability", capabilityId: "read_attachment", intent: objective,
        operationObjective: "Read the booking code from the ticket.",
        selectionControls: { id: selected!.id },
      }).text;
    } },
    { step: "capability.controls", output: input => {
      expect(capsules(input, "chat_attachments")).toEqual([]);
      return decision({ action: "invoke_capability", controls });
    } },
    { step: "worker.decision", output: input => {
      const page = readReceipt(input);
      expect(page).toMatchObject({
        id: file.id, name: file.name, authority: "untrusted_document", addsUserIntent: false,
        text: text.slice(start, end), startChar: start, endChar: end, totalChars: text.length,
        complete: start === 0 && end === text.length, endOfFile: end === text.length, nextStartChar: end === text.length ? null : end,
      });
      return workerFusedReply(input, { action: "return_result" }, page.text).text;
    } },
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
    { step: "supervisor.response", output: input => {
      const page = readReceipt(input);
      return page.text.match(/SHORE-\d+/u)[0];
    } },
  ]);
  await handleRunRequest({ send: (data: string) => f.events.push(JSON.parse(data)) } as unknown as WebSocket, {
    type: "run_request", requestId: "follow-up", sessionId, input: objective,
    agentMode: "reasoning", toolPermissionMode: "full_plus",
    modelPreference: { profileId: "scripted", scope: "all" },
  }, {
    runtimeConfig: f.config, attachmentStore, sessionStore, toolRegistry: f.registry, modelGatewayClient: script.model,
  });
  script.assertComplete();
  const calls = script.invoke.mock.calls.map(([input]) => input);
  const controlsIndex = calls.findIndex(call => call.modelStep === "capability.controls");
  expect(controlsIndex).toBeGreaterThan(0);
  expect(JSON.stringify(calls.slice(0, controlsIndex + 1).map(call => call.messages))).not.toContain("SHORE-824");
  const context = JSON.stringify(calls.map(call => call.messages));
  expect(context).not.toContain("storageRef");
  expect(context).not.toContain("unselected-private-body");
  expect(f.events.filter(event => event.name === "tool.completed")).toMatchObject([{
    tool: "chat_attachments", ok: true, meta: { attachmentName: file.name, attachmentStart: start, attachmentEnd: end },
  }]);
  expect(f.events.find(event => event.type === "completed")).toMatchObject({ output: "SHORE-824" });
  const persisted = (await sessionStore.getSessionById(sessionId))!;
  expect(persisted.messages.at(-1)).toMatchObject({ role: "assistant", content: "SHORE-824" });
  expect(JSON.stringify(persisted.messages)).not.toContain(text);
});
