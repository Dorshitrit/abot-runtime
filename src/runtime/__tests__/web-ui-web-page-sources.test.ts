import { describe, expect, test } from "vitest";
import { createConversationSources } from "../../web-ui/app/components/conversation-sources.js";
import { formatToolName } from "../../web-ui/app/lib/event-presentation.js";
import {
  buildConversationToolActions,
  summarizeConversationTools,
} from "../../web-ui/app/lib/tool-activity-model.js";
import { projectWebSourceEvent } from "../../web-ui/app/lib/web-source-event.js";
import { buildConversationSources } from "../../web-ui/app/lib/web-sources.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
import { createPlanLifecycleHarness } from "./support/web-ui-plan-lifecycle-harness.js";

const url = "https://example.com/news";
const receipt = {
  version: 1,
  operation: "fetch",
  sources: [
    {
      url,
      title: "Article",
      presentation: "content",
      retrieval: "retrieved",
      contentTruncated: true,
    },
  ],
};

function completion(tool: string) {
  return {
    type: "event",
    name: "tool.completed",
    tool,
    ok: true,
    requestId: "request-1",
    sessionId: "session-1",
    eventSequence: 3,
    executionId: "execution-1",
    meta: { urls: [url], webSources: receipt },
  };
}

describe("web page activity and source cards", () => {
  test.each([
    ["web_open", "Open web page", "Open", "page open"],
    ["web_find", "Find in open page", "Find in open page", "in-page search"],
    ["web_read", "Read open page", "Read open page", "open page read"],
  ])(
    "preserves the recorded %s action alongside the fetch-shaped receipt",
    async (tool, title, heading, category) => {
      const event = completion(tool);
      const live = createPlanLifecycleHarness();
      live.realtime.handle(event);
      expect(live.state.events[0]?.webSources).toEqual(receipt);
      const history = createPlanLifecycleHarness({
        sessionId: "session-1",
        messages: [
          {
            id: "answer",
            role: "assistant",
            content: "Done",
            requestId: event.requestId,
          },
        ],
        requests: [
          {
            requestId: event.requestId,
            status: "completed",
            events: [{ ...event, seqNo: 9, timestamp: 1000 }],
            finalState: { status: "completed", output: "Done" },
          },
        ],
      });
      await history.conversationSession.openSession("session-1");
      const groups = buildConversationSources([
        ...live.state.events,
        ...history.state.events,
      ]);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ ...receipt, tool });
      expect(buildConversationSources(history.state.events)).toEqual(groups);
      const documentRoot = {
        createElement: (tag: string) => new ContextElement(tag),
      } as unknown as Document;
      const node = createConversationSources({ documentRoot }).createNode(
        groups,
      )!;
      expect(
        node.querySelector(".conversation-sources-operation")?.textContent,
      ).toBe(`${heading} · 1`);
      expect(node.querySelector(".conversation-source-link")).toHaveProperty(
        "href",
        url,
      );
      expect(node.querySelector("img") !== null).toBe(tool === "web_open");
      const actions = buildConversationToolActions({
        requestId: event.requestId,
        events: [event],
      });
      expect(actions).toMatchObject([{ status: "completed", title }]);
      expect(summarizeConversationTools(actions)).toBe(`1 ${category}`);
      expect(formatToolName(tool)).toBe(category);
    },
  );

  test.each(["web_open", "web_read", "web_find"])(
    "requires a successful v1 receipt for %s",
    (tool) => {
      const event = completion(tool);
      expect(projectWebSourceEvent({ ...event, ok: false })).toBeNull();
      expect(
        projectWebSourceEvent({ ...event, name: "tool.started" }),
      ).toBeNull();
      expect(
        projectWebSourceEvent({ ...event, meta: { urls: [url] } }),
      ).toBeNull();
      expect(
        projectWebSourceEvent({
          ...event,
          meta: { webSources: { ...receipt, operation: "search" } },
        }),
      ).toBeNull();
      expect(
        buildConversationSources([
          { ...event, webSources: { ...receipt, version: 0 } },
        ]),
      ).toEqual([]);
    },
  );
});
