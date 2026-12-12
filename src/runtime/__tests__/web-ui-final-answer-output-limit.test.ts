import { expect, test, vi } from "vitest";
// @ts-expect-error Browser view has no declaration.
import { createConversationView } from "../../web-ui/app/components/conversation-view.js";
import type { ConversationSessionMessage } from "../../web-ui/app/controllers/conversation-session-controller.js";
import { hasCompletedConversationAnswer } from "../../web-ui/app/lib/conversation-final-answer.js";
import { createFilePreviewDom } from "./support/conversation-file-preview-dom.js";
import { createPlanLifecycleHarness } from "./support/web-ui-plan-lifecycle-harness.js";

const output = "A visible part of the answer";
const requestId = "request-1";
const stored = { id: "saved-answer", role: "assistant", content: output, requestId, outputStopReason: "max_output_tokens" };

function renderChat(messages: ConversationSessionMessage[]) {
  const dom = createFilePreviewDom();
  const copyText = vi.fn(async () => undefined);
  const view = createConversationView({
    dom: { messagesList: dom.chat, jumpToLatestButton: dom.element("button") },
    documentRoot: dom.documentRoot, viewport: dom.viewport, getMessages: () => messages,
    getActivityForMessage: () => ({ events: [] }), showContextWindow: false, showReasoning: false,
    copyText, notify() {}, scrollBehavior: { afterRender() {} },
  });
  view.render();
  return { chat: dom.chat, copyText };
}

function expectCutoffAnswer(messages: ConversationSessionMessage[]) {
  const answers = messages.filter((message) => message.role === "assistant");
  expect(answers).toHaveLength(1);
  expect(answers[0]?.text).toBe(output);
  expect(hasCompletedConversationAnswer(answers[0]!, [])).toBe(true);
  const { chat, copyText } = renderChat(messages);
  const notes = chat.querySelectorAll(".message-output-limit");
  expect(notes).toHaveLength(1);
  expect(notes[0]?.getAttribute("role")).toBe("note");
  expect(notes[0]?.textContent).toContain("output limit");
  const row = notes[0]!.closest("article")!;
  expect(row.querySelectorAll(".markdown-body")[0]?.innerHTML).toContain(output);
  row.querySelectorAll(".message-action-button")[0]!.dispatch("click");
  expect(copyText).toHaveBeenCalledWith(output);
}

test("a capped live completion and its saved chat message show one cue outside the answer", () => {
  const h = createPlanLifecycleHarness();
  h.realtime.handle({ type: "completed", requestId, output, outputStopReason: "max_output_tokens" });
  expectCutoffAnswer(h.state.messages);
  h.realtime.handle({ type: "chat_message", requestId, message: stored });
  expectCutoffAnswer(h.state.messages);
});

test("a fresh session load restores the cutoff cue from the saved message without replay", async () => {
  const h = createPlanLifecycleHarness({ sessionId: "session-1", messages: [stored], requests: [] });
  await h.conversationSession.openSession("session-1");
  expectCutoffAnswer(h.state.messages);
});

test.each([undefined, "other"])("completion with stop reason %s shows the answer without a cutoff cue", (reason) => {
  const h = createPlanLifecycleHarness();
  h.realtime.handle({ type: "completed", requestId, output, outputStopReason: reason });
  expect(h.state.messages.at(-1)?.text).toBe(output);
  expect(renderChat(h.state.messages).chat.querySelectorAll(".message-output-limit")).toHaveLength(0);
});
