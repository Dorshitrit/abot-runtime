import { expect, test } from "vitest";

import { buildToolCompletedEventMetadata } from "../../capabilities/tool-event-metadata.js";
import { createConversationTools } from "../../web-ui/app/components/conversation-tools.js";
import { buildConversationToolActions } from "../../web-ui/app/lib/tool-activity-model.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
import { inspectionDisplays } from "./support/inspection-display-fixture.js";

test.each([40, 41])(
  "external outline activity represents the reported import coverage for %i imports",
  (importCount) => {
    const params = { path: "imports.ts" };
    const partial = importCount > 40;
    const result = {
      ok: true,
      content: "Code outline: imports.ts",
      progress: true,
      producedNewInformation: true,
      data: {
        truncation: {
          importsTruncated: partial,
          returnedImports: 40,
          totalImports: importCount,
          symbolsTruncated: false,
          output: { truncated: false },
        },
      },
    };
    const before = structuredClone(result);
    const tool = "inspect_code_outline";
    const meta = buildToolCompletedEventMetadata(
      { tool, params },
      { tool, ...result },
      {
        name: tool,
        params: {},
        executionEffect: "read_only",
        eventPresentation: inspectionDisplays.inspect_code_outline,
      },
    );
    const requestId = "outline-request";
    const actions = buildConversationToolActions({
      requestId,
      events: [
        {
          requestId,
          name: "tool.completed",
          executionId: "outline-execution",
          tool,
          ok: true,
          meta,
        },
      ],
    });

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      status: "completed",
      target: "imports.ts",
      partial,
    });
    expect(meta).toMatchObject({
      importsTruncated: partial,
      sourceTruncated: false,
      outputTruncated: false,
    });
    const documentRoot = {
      createElement: (tag: string) => new ContextElement(tag),
    } as unknown as Document;
    const node = createConversationTools({ documentRoot }).createNode({
      requestId,
      actions,
    })!;
    const notice = node.querySelector(".conversation-tool-notice");
    expect(notice?.textContent ?? "").toBe(partial ? "Partial result" : "");
    expect(result).toEqual(before);
  },
);
