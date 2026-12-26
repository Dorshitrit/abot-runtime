import { Parser } from "htmlparser2";
import { expect, test, vi } from "vitest";
// @ts-expect-error Browser view has no declaration.
import { createConversationView } from "../../web-ui/app/components/conversation-view.js";
import { normalizeConversationMessage } from "../../web-ui/app/controllers/conversation-session-controller.js";
import { extractMessageLinks, renderMarkdown } from "../../web-ui/app/lib/message-markdown.js";
import { createFilePreviewDom } from "./support/conversation-file-preview-dom.js";
import { createPlanLifecycleHarness } from "./support/web-ui-plan-lifecycle-harness.js";

const title = "בניית סוכנים";
const output = `מצאתי 🔍 **${title}** שבה דיברנו על ${title}.`;
const start = output.indexOf(title);
const ref = { start, end: start + title.length, sessionId: "chat-2", messageId: "41", createdAt: 123, requestId: "source" };
const stored = { id: "answer", requestId: "request-1", role: "assistant", text: output, sessionReferences: [ref] };

test("only the designated UTF-16 range becomes a link, including inside RTL formatting", () => {
  const html = renderMarkdown(output, [ref]);
  expect(html).toContain('<strong><button class="session-reference"');
  expect(html).toContain(`data-session-reference="0">${title}</button></strong>`);
  expect(html).toContain(`על ${title}.`);
  expect(html).not.toContain(ref.sessionId);
  expect(renderMarkdown(output)).not.toContain("session-reference");
  const second = output.lastIndexOf(title);
  expect(renderMarkdown(output, [ref, { ...ref, start: second, end: second + title.length }]))
    .toContain('data-session-reference="1"');
});

test("conversation titles stay inert and ordinary web links keep their previews", () => {
  const name = '<img src=x onerror=bad> [site](https://title.example)';
  const text = name + " [docs](https://docs.example)";
  const references = [{ ...ref, start: 0, end: name.length }];
  const html = renderMarkdown(text, references);
  expect(html).toContain("&lt;img src=x onerror=bad&gt;");
  expect(html).not.toContain('href="https://title.example');
  expect(extractMessageLinks(text, references)).toEqual([{ url: "https://docs.example/", label: "docs" }]);
  const host = name + ".com";
  expect(renderMarkdown(host, references)).not.toContain("href=");
  expect(extractMessageLinks(host, references)).toEqual([]);
});

test("code and nested references can't reactivate the Markdown in a valid linked title", () => {
  const name = "[site](https://title.example)";
  const text = `\uE0000\uE001 &#57344;0&#57345; ${name} \`code\` [nested](https://docs.example)`;
  const references = [name, "code", "nested"].map(label => ({
    ...ref, start: text.indexOf(label), end: text.indexOf(label) + label.length,
  }));
  const html = renderMarkdown(text, references);
  expect(html.match(/<button/gu)).toHaveLength(1);
  expect(html).toContain(`>${name}</button>`);
  expect(html).toContain("<code>code</code>");
  expect(html).toContain(">nested</a>");
  expect(html).not.toContain('href="https://title.example');
  expect(extractMessageLinks(text, references)).toEqual([]);
});

test("malformed spans, raw markup, user text, code and nested links cannot create conversation controls", () => {
  for (const refs of [[ref, ref], [{ ...ref, start: -1 }], [{ ...ref, end: 500 }], [{ ...ref, sessionId: "../x" }]]) {
    expect(renderMarkdown(output, refs)).toBe(renderMarkdown(output));
  }
  for (const text of ["`text`", "[text](https://example.com)"]) {
    expect(renderMarkdown(text, [{ ...ref, start: 1, end: 5 }])).toBe(renderMarkdown(text));
  }
  expect(renderMarkdown('<button class="session-reference">fake</button>')).not.toContain("<button");
  expect(normalizeConversationMessage({ ...stored, role: "user" }).sessionReferences).toBeUndefined();
});

test("live completion, persisted chat event and fresh page load all retain the same reference", async () => {
  const h = createPlanLifecycleHarness({ sessionId: "session-1", messages: [stored], requests: [] });
  h.realtime.handle({ type: "completed", requestId: "request-1", output, sessionReferences: [ref] });
  expect(h.state.messages.at(-1)).toMatchObject({ text: output, sessionReferences: [ref] });
  h.realtime.handle({ type: "chat_message", sessionId: "session-1", message: stored });
  expect(h.state.messages.at(-1)).toMatchObject({ id: "answer", sessionReferences: [ref] });
  await h.conversationSession.openSession("session-1");
  expect(h.state.messages).toMatchObject([{ text: output, sessionReferences: [ref] }]);
});

test.each(["valid", "stale", "deleted while saving draft"])("click targets an exact historical message (%s)", async scenario => {
  const source = { id: 41, createdAt: scenario === "stale" ? 456 : 123, requestId: "source", role: "user", text: "Earlier" };
  const h = createPlanLifecycleHarness({ sessionId: ref.sessionId, messages: [source], requests: [], newerCursor: "next" });
  if (scenario === "deleted while saving draft") {
    vi.mocked<() => boolean | Promise<boolean>>(h.suspendQueueRecovery).mockImplementationOnce(async () => {
      h.client.loadSession.mockResolvedValueOnce({ sessionId: ref.sessionId, messages: [] });
      return true;
    });
  }
  h.state.messages = [normalizeConversationMessage(stored)];
  const dom = createFilePreviewDom();
  const notify = vi.fn();
  const scrollIntoView = vi.fn();
  const view = createConversationView({
    dom: { messagesList: dom.chat, jumpToLatestButton: dom.element("button") },
    documentRoot: dom.documentRoot, viewport: dom.viewport, getMessages: () => h.state.messages,
    getActivityForMessage: () => ({ events: [] }), showContextWindow: false, showReasoning: false,
    notify, scrollBehavior: { afterRender() {} },
    openSession: async (...args: Parameters<typeof h.conversationSession.openSession>) => {
      const opened = await h.conversationSession.openSession(...args);
      dom.chat.replaceChildren();
      view.render();
      Object.assign(dom.chat.querySelector(".message-row")!, { scrollIntoView });
      return opened;
    },
  });
  view.render();
  const body = dom.chat.querySelectorAll(".markdown-body")[0]!;
  // The test DOM stores innerHTML as a string. Parse the real rendered button.
  new Parser({
    onopentag(tag, attrs) {
      if (tag !== "button") return;
      const button = dom.element(tag);
      button.className = attrs.class;
      button.dataset.sessionReference = attrs["data-session-reference"];
      body.appendChild(button);
      body.dispatch("click", { target: button });
    },
  }).end(body.innerHTML);
  expect(h.client.loadSession).toHaveBeenCalledWith(ref.sessionId, "dev", {
    targetMessageId: "41", targetCreatedAt: 123, targetRequestId: "source", waitingRequestId: undefined,
  });
  if (scenario !== "valid") {
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.any(String), "failed"));
    expect(h.client.loadSession).toHaveBeenCalledTimes(scenario === "stale" ? 1 : 2);
    expect(h.state.currentSessionId).toBe("session-1");
    expect(scrollIntoView).not.toHaveBeenCalled();
  } else {
    await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalledOnce());
    expect(h.state.currentSessionId).toBe(ref.sessionId);
    expect(dom.activeElement?.dataset.messageId).toBe("41");
    expect(notify).not.toHaveBeenCalled();
  }
});
