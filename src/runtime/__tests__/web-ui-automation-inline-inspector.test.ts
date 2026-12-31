import { describe, expect, test } from "vitest";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { renderAutomationEditor } from "../../web-ui/app/components/automations/editor.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { renderAutomationTimeline } from "../../web-ui/app/components/automations/timeline.js";

const agent = (id: string) => ({
  kind: "agent", id, title: id, modelProfileId: "local", agentMode: "fast", onFailure: "stop",
  prompt: "Check the input", roleInstructions: "", inputs: {}, tools: [], result: { kind: "text" },
});

const definition = (children: object[]) => ({
  schemaVersion: 1, automationId: "automation-one", revision: 1, title: "", objective: "", inputs: {},
  trigger: { kind: "manual" }, limits: {}, body: { kind: "sequence", id: "root", children },
});

describe("ABot Studio step panel", () => {
  test("keeps the step panel and step picker separate from the graph", () => {
    const markup = renderAutomationEditor({
      automations: [], selectedAutomationId: "automation-one", selectedNodeId: "first", runs: [],
      draft: { revision: 1, definition: definition([agent("first"), agent("second")]) },
      catalog: { operations: [], models: [], savedAgents: [] },
      grant: null, validation: null, error: "", feedback: "",
    });
    const card = markup.indexOf('data-graph-item="first"');
    const preview = markup.indexOf('id="automation-step-settings"');
    const nextConnector = markup.indexOf('data-insert-index="1"');
    const nextCard = markup.indexOf('data-graph-item="second"');
    const agents = markup.indexOf('aria-label="Agents"');
    const tools = markup.indexOf('aria-label="Tools"');
    const canvas = markup.indexOf('class="automation-canvas"');
    expect(agents).toBeGreaterThan(-1);
    expect(tools).toBeGreaterThan(agents);
    expect(canvas).toBeGreaterThan(-1);
    expect(agents).toBeGreaterThan(canvas);
    expect(card).toBeGreaterThan(-1);
    expect(card).toBeGreaterThan(canvas);
    expect(preview).toBeGreaterThan(card);
    expect(nextConnector).toBeGreaterThan(card);
    expect(preview).toBeGreaterThan(nextCard);
    expect(markup).toContain('class="studio-palette" aria-label="Add step" hidden');
    expect(nextCard).toBeGreaterThan(nextConnector);
    expect(markup).not.toContain("data-automation-node-form");
    expect(markup).toContain('data-action="edit-step" aria-haspopup="dialog"');
    expect(markup).toContain("Check the input");
    expect(markup).toContain('aria-expanded="true" aria-controls="studio-step-panel"');
    expect(markup).toContain('data-select-node="" aria-label="Close step preview"');
    expect(markup).toContain('<h3 dir="auto">ABot Automation</h3>');
    expect(markup.slice(canvas, agents)).not.toContain("data-automation-node-form");
  });

  test("links branch steps to a single external panel and keeps run mode read-only", () => {
    const graph = definition([{
      kind: "parallel", id: "fork", branches: [
        { kind: "sequence", id: "left", children: [agent("branch-step")] },
        { kind: "sequence", id: "right", children: [agent("other-branch")] },
      ],
    }, agent("after-fork")]);
    const editor = renderAutomationEditor({ draft: { revision: 2, definition: graph },
      selectedNodeId: "branch-step", automations: [], runs: [] });
    expect(editor.match(/id="studio-step-panel"/g)).toHaveLength(1);
    expect(editor.match(/aria-controls="studio-step-panel"/g)).toHaveLength(1);
    expect(editor.indexOf('data-graph-item="branch-step"')).toBeLessThan(editor.indexOf('class="automation-join"'));
    expect(editor.indexOf('class="automation-join"')).toBeLessThan(editor.indexOf('data-graph-item="after-fork"'));
    expect(editor.indexOf('data-graph-item="after-fork"')).toBeLessThan(editor.indexOf('id="studio-step-panel"'));
    const run = renderAutomationTimeline(graph, { run: { nodes: [] }, selectedNodeId: "branch-step" });
    expect(run).not.toContain("studio-step-panel");
    expect(run).not.toContain("aria-expanded");
  });
});
