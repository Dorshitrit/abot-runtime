import { describe, expect, test } from "vitest";
import { enrichEventPayload } from "../events/event-status.js";
import { projectRolePresentationEvent } from "../events/role-presentation.js";
// @ts-expect-error Browser-only component has no declaration surface.
import { createConversationStatus } from "../../web-ui/app/components/conversation-status.js";
import { createComposerContextDom } from "./support/composer-context-window-dom.js";
import {
  compactionEvent,
  contextSnapshotEvent,
  createScopedContextHarness,
} from "./support/context-evidence-fixture.js";

function statusHarness() {
  const h = createScopedContextHarness();
  const dom = createComposerContextDom();
  let connected = true;
  const status = createConversationStatus({
    getActiveRequestId: () => h.state.activeRequestId,
    getActivityForMessage: () => ({
      contextWindow: h.current(),
      events: h.state.events,
    }),
    isConnected: () => connected,
    documentRoot: dom.documentRoot,
  });
  const node = status.createNode(h.assistant);
  dom.container.appendChild(node);
  return {
    ...h,
    ...dom,
    status,
    node,
    setConnected: (value: boolean) => {
      connected = value;
    },
  };
}

function decisionActivity(eventSequence: number, reviewing: boolean) {
  const payload = projectRolePresentationEvent("execution_agent", "runtime.state", {
    stage: "supervisor", phase: "working", message: "Processing the request...",
    ...(reviewing ? { reason: "reviewing_earlier_results" } : {}),
  });
  return enrichEventPayload({
    type: "event", name: "runtime.state", requestId: "request-1", eventSequence, ...payload,
  });
}

describe("reviewing earlier results", () => {
  test("keeps one live label across lookups, provider usage and snapshots without timeline rows", () => {
    const h = statusHarness();
    h.send(contextSnapshotEvent());
    h.status.render();
    expect(h.node.textContent).toBe("Making a decision");
    const usage = (eventSequence: number, invocationId: string) => ({
      type: "event", name: "context.window.provider_usage", requestId: "request-1",
      eventSequence, invocationId, inputTokens: 500,
    });
    h.send(usage(11, "invocation-1"));
    for (const event of [
      decisionActivity(12, true),
      contextSnapshotEvent({ eventSequence: 13, invocationId: "second" }),
      usage(14, "second"),
      decisionActivity(15, true),
      contextSnapshotEvent({ eventSequence: 16, invocationId: "third" }),
      usage(17, "third"),
    ]) {
      h.send(event);
      h.status.render();
      expect(h.node.textContent).toBe("Reviewing earlier results");
    }
    expect(h.state.events).toHaveLength(0);
    expect(h.container.children).toEqual([h.node]);
    h.send(contextSnapshotEvent({ eventSequence: 18, invocationId: "file", modelStep: "execution.file_payload.raw" }));
    h.status.render();
    expect(h.node.textContent).toBe("Preparing file content");
    h.send(contextSnapshotEvent({ eventSequence: 19, invocationId: "answer", modelStep: "execution.response" }));
    h.status.render();
    expect(h.node.textContent).toBe("Preparing response");
  });

  test("a fresh decision clears review and delayed or foreign events cannot restore it", () => {
    const h = statusHarness();
    h.send(contextSnapshotEvent());
    h.send(decisionActivity(11, true));
    h.send(decisionActivity(14, false));
    h.send(contextSnapshotEvent({ eventSequence: 15, invocationId: "next" }));
    h.send(decisionActivity(12, true));
    h.send({ ...decisionActivity(16, true), generation: "other" });
    h.send({ ...decisionActivity(17, true), requestId: "other" });
    h.status.render();
    expect(h.node.textContent).toBe("Making a decision");
  });

  test("compaction and active tools take priority over reviewing", () => {
    const h = statusHarness();
    h.send(contextSnapshotEvent());
    h.send(decisionActivity(11, true));
    h.send(compactionEvent("started", 12));
    h.status.render();
    expect(h.node.textContent).toBe("Compacting context");
    h.send(compactionEvent("completed", 13));
    h.send(contextSnapshotEvent({ eventSequence: 14, invocationId: "after-compaction" }));
    h.status.render();
    expect(h.node.textContent).toBe("Making a decision");
    h.send(decisionActivity(15, true));
    h.send({ type: "event", name: "tool.started", requestId: "request-1",
      eventSequence: 16, executionId: "op", tool: "example" });
    h.status.render();
    expect(h.node.textContent).toBe("Running tool");
    h.send({ type: "event", name: "tool.completed", requestId: "request-1",
      eventSequence: 17, executionId: "op", tool: "example" });
    h.status.render();
    expect(h.node.textContent).toBe("Working");
  });
});

describe("context status accessibility acceptance", () => {
  test.each(["completed", "failed"])(
    "B13 %s updates the same accessible status node with no utility fallback",
    (phase) => {
      const h = statusHarness();
      h.send(compactionEvent("started", 10));
      h.send(
        contextSnapshotEvent({
          eventSequence: 11,
          modelStep: "context.compact",
          contextWindowTokens: null,
        }),
      );
      h.status.render();
      expect(h.node.textContent).toBe("Compacting context");
      expect(h.node.getAttribute("role")).toBe("status");
      expect(h.node.getAttribute("aria-live")).toBe("polite");
      expect(h.node.getAttribute("aria-atomic")).toBe("true");
      h.send(compactionEvent(phase, 12));
      h.status.render();
      expect(h.node.textContent).toBe("Working");
      expect(h.container.children).toEqual([h.node]);
    },
  );

  test.each([false, true])(
    "B14 tool completion retires a model label only on a comparable transport clock (originalSnapshot=%s)",
    (originalSnapshot) => {
      const h = statusHarness();
      h.send(
        contextSnapshotEvent({
          eventSequence: originalSnapshot ? 10 : undefined,
          ...(originalSnapshot ? {} : { seqNo: 10 }),
        }),
      );
      h.status.render();
      expect(h.node.textContent).toBe("Making a decision");
      h.send({
        type: "event",
        name: "tool.completed",
        requestId: "request-1",
        seqNo: 20,
        tool: "write_file",
        executionId: "execution-1",
      });
      h.status.render();
      expect(h.node.textContent).toBe(
        originalSnapshot ? "Making a decision" : "Working",
      );
    },
  );

  test("B7/B10 retained or foreign generation tool terminals cannot retire the current model step", () => {
    const h = statusHarness();
    h.send({
      type: "event",
      name: "tool.completed",
      requestId: "request-1",
      eventSequence: 20,
      tool: "write_file",
      executionId: "old-tool",
    });
    h.send({
      type: "event",
      name: "request.lifecycle.changed",
      requestId: "request-1",
      generation: "generation-2",
      lifecycle: {
        schemaVersion: 1,
        requestId: "request-1",
        generation: "generation-2",
        revision: 1,
        status: "streaming",
      },
    });
    h.send(
      contextSnapshotEvent({ eventSequence: 10, generation: "generation-2" }),
    );
    h.status.render();
    expect(h.node.textContent).toBe("Making a decision");
    h.send({
      type: "event",
      name: "tool.completed",
      requestId: "request-1",
      eventSequence: 21,
      tool: "write_file",
      executionId: "foreign-tool",
    });
    h.status.render();
    expect(h.node.textContent).toBe("Making a decision");
    h.send({
      type: "event",
      name: "tool.completed",
      requestId: "request-1",
      generation: "generation-2",
      eventSequence: 22,
      tool: "write_file",
      executionId: "current-tool",
    });
    h.status.render();
    expect(h.node.textContent).toBe("Working");
  });

  test("B14 disconnect, approval and running-tool priorities stay above compaction; cancellation never revives work", () => {
    const h = statusHarness();
    h.send(compactionEvent("started", 10));
    h.status.render();
    expect(h.node.textContent).toBe("Compacting context");
    h.setConnected(false);
    h.status.render();
    expect(h.node.textContent).toBe("Reconnecting");
    expect(h.node.classList.contains("is-animated")).toBe(false);
    h.setConnected(true);
    h.send({
      type: "event",
      name: "tool.approval.required",
      requestId: "request-1",
      eventSequence: 11,
      tool: "write_file",
      executionId: "execution-1",
    });
    h.status.render();
    expect(h.node.textContent).toBe("Waiting for approval");
    expect(h.node.classList.contains("is-animated")).toBe(false);
    h.send({
      type: "event",
      name: "tool.started",
      requestId: "request-1",
      eventSequence: 12,
      tool: "write_file",
      executionId: "execution-1",
    });
    h.status.render();
    expect(h.node.textContent).toBe("Running tool");
    h.send({
      type: "failed",
      requestId: "request-1",
      eventSequence: 20,
      error: "request_cancelled",
    });
    h.status.render();
    expect(h.node.hidden).toBe(true);
    expect(h.node.textContent).toBe("");
    expect(h.node.classList.contains("is-animated")).toBe(false);
    h.send(compactionEvent("completed", 19));
    h.status.render();
    expect(h.node.hidden).toBe(true);
    expect(h.node.textContent).toBe("");
  });
});
