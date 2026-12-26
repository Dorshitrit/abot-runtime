import { afterEach, expect, test, vi } from "vitest";
import { createRequestLifecycleController } from "../../web-ui/app/controllers/request-lifecycle-controller.js";
import { createSteerController } from "../../web-ui/app/controllers/steer-controller.js";
import { createComposerProductionHarness } from "./support/composer-production-harness.js";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const h = createComposerProductionHarness();
  h.workspace.chatDraft().attachments = [];
  h.type("Move it to Friday.");
  const sent: Record<string, unknown>[] = [];
  const onAccepted = vi.fn();
  const steer = createSteerController({
    sendRealtime(message) { sent.push(message); return true; },
    getScope: () => ({ ...h.workspace.chatDraft().scope, requestId: h.state.activeRequestId }),
    getPendingAttachmentCount: () => 0,
    onAccepted,
  });
  h.steer.mockImplementation(steer.steer);
  const state = Object.assign(h.state, { requestMessages: new Map(), requestLifecycles: new Map() });
  const controller = createRequestLifecycleController({
    state,
    updateComposerSendState: h.composer.submit.updateSendState,
    renderMessages: vi.fn(), activeAssistantForRequest: () => ({ streaming: true }),
    addOrMergeMessage: vi.fn(), normalizeChatMessage: vi.fn(), setMessageActivityStatus: vi.fn(),
    markCurrentSessionReadSoon: vi.fn(), cancelScheduledMessageRender: vi.fn(), cancelScheduledThinkingRender: vi.fn(),
  });
  function lifecycle(overrides: Record<string, unknown> = {}) {
    controller.handle({ name: "request.lifecycle.changed", lifecycle: {
      schemaVersion: 1, sessionId: "existing-chat", requestId: "existing-request",
      generation: "generation", revision: 2, status: "awaiting_approval",
      wait: { waitId: "saved", approvals: [{ approvalId: "pending" }] },
      decisionReceipts: [], ...overrides,
    } });
  }
  function acknowledge(accepted: boolean) {
    const message = sent.at(-1)!;
    expect(steer.handleAcknowledgement({
      type: "steer_ack", steerId: message.steerId, requestId: message.requestId,
      accepted, ...(!accepted && { reason: "request_not_active" }),
    })).toBe(true);
  }
  const notice = () => h.dom.composerForm.querySelector(".composer-submission-notice")?.textContent;
  return { ...h, state, lifecycle, sent, acknowledge, onAccepted, notice, disconnect: steer.rejectAll };
}

test("typing during a saved wait explains the blocked update without sending or losing the draft", () => {
  const h = fixture();
  h.type("");
  h.lifecycle();
  expect(h.notice()).toBe("");
  h.type("Change the date");
  expect(h.composer.submit.dispatch()).toBeUndefined();
  expect(h.notice()).toMatch(/not applied.*Approve.*original.*Reject.*send/i);
  expect(h.dom.composerInput.value).toBe("Change the date");
  expect(h.sent).toHaveLength(0);
  expect(h.client.postChatMessage).not.toHaveBeenCalled();
  h.type("");
  expect(h.notice()).toBe("");
});

test.each(["wait first", "refusal first"])("a refused Steer keeps edits and explains only a confirmed wait (%s)", async (order) => {
  const h = fixture();
  const pending = h.composer.submit.dispatch();
  await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  h.type("Keep it at noon.");
  if (order === "wait first") h.lifecycle();
  expect(h.notice()).toBe("");
  h.acknowledge(false);
  expect(await pending).toMatchObject({ status: "refused" });
  if (order === "refusal first") {
    expect(h.notice()).toBe("");
    expect(h.setMessageStatus).toHaveBeenCalledWith(expect.stringMatching(/not applied.*draft/i));
    h.lifecycle();
  }
  expect(h.dom.composerInput.value).toBe("Move it to Friday.\nKeep it at noon.");
  expect(h.notice()).toMatch(/not applied.*Approve.*original.*Reject.*send/i);
  expect(h.composer.submit.dispatch()).toBeUndefined();
  expect(h.sent).toHaveLength(1);
  expect(h.onAccepted).not.toHaveBeenCalled();
  expect(h.setMessageStatus).not.toHaveBeenCalledWith("request_not_active");
  h.lifecycle({ status: "streaming", revision: 3, wait: null });
  expect(h.notice()).toBe("");
  expect(h.dom.composerInput.value).toBe("Move it to Friday.\nKeep it at noon.");
});

test.each([
  { status: "completed", wait: null },
  { status: "streaming", wait: null },
  { wait: null },
  { wait: { waitId: "saved", approvals: [] } },
  { wait: { waitId: "saved", approvals: [{}] } },
  { decisionReceipts: [{ waitId: "saved", approvalId: "pending" }] },
  { sessionId: "another-chat" },
  { requestId: "another-request" },
])("an inactive refusal and unrelated or incomplete lifecycle %j give no approval advice", async (other) => {
  const h = fixture();
  const pending = h.composer.submit.dispatch();
  await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  h.acknowledge(false);
  await pending;
  h.state.activeRequestId = "";
  h.lifecycle(other);
  expect(h.notice()).toBe("");
  expect(h.dom.composerInput.value).toBe("Move it to Friday.");
});

test("a missing acknowledgement stays uncertain even when an approval and a new edit are visible", async () => {
  const h = fixture();
  const pending = h.composer.submit.dispatch();
  await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  h.type("New text.");
  h.lifecycle();
  h.disconnect("Connection closed");
  expect(await pending).toMatchObject({ status: "uncertain" });
  expect(h.notice()).toContain("Review message");
  expect(h.notice()).not.toMatch(/not applied|Reject/i);
  expect(h.dom.composerInput.value).toBe("New text.");
  const notice = h.dom.composerForm.querySelector(".composer-submission-notice");
  const review = notice.querySelector("button");
  h.composer.submit.updateSendState();
  expect(notice.querySelector("button")).toBe(review);
});

test("the shared Home form never shows the chat approval hint", () => {
  const h = fixture();
  h.lifecycle();
  expect(h.notice()).toContain("Reject");
  h.feature.setWorkspace("home");
  h.composer.changed();
  h.type("Unrelated Home draft");
  expect(h.notice()).toBe("");
  h.feature.setWorkspace("chat");
  h.composer.changed();
  expect(h.notice()).toContain("Reject");
});

test.each(["session", "environment"])("a late refusal follows the original draft across a change of %s", async (scope) => {
  const h = fixture();
  const pending = h.composer.submit.dispatch();
  await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  if (scope === "session") h.switchSession("another-chat");
  else h.setEnvironmentId("other");
  h.type("Separate draft");
  h.acknowledge(false);
  await pending;
  expect(h.dom.composerInput.value).toBe("Separate draft");
  expect(h.notice()).toBe("");
  expect(h.setMessageStatus).not.toHaveBeenCalledWith(expect.stringMatching(/not applied/i));
  if (scope === "session") h.switchSession("existing-chat");
  else h.setEnvironmentId("dev");
  h.lifecycle();
  expect(h.notice()).toContain("Reject");
  expect(h.dom.composerInput.value).toBe("Move it to Friday.");
});

test("a live approval keeps Steer available and an accepted update stays out of the draft", async () => {
  const h = fixture();
  Object.assign(h.state, { events: [{ name: "tool.approval.required", requestId: "existing-request", approvalId: "live" }] });
  h.lifecycle({ status: "streaming", wait: null });
  expect(h.notice()).toBe("");
  const pending = h.composer.submit.dispatch();
  await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  h.acknowledge(true);
  expect(await pending).toMatchObject({ status: "accepted" });
  expect(h.onAccepted).toHaveBeenCalledOnce();
  h.lifecycle({ revision: 3 });
  expect(h.dom.composerInput.value).toBe("");
  expect(h.notice()).toBe("");
});
