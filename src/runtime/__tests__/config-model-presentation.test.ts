import { describe, expect, test } from "vitest";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { createConfigWorkspaceModel } from "../../web-ui/app/components/config-workspace/config-model.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { createConfigModelRendering } from "../../web-ui/app/components/config-workspace/model-rendering.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { renderModelSetupEntry } from "../../web-ui/app/components/config-workspace/model-setup-entry.js";

function modelEditor() {
  const { state, configFileKey } = createConfigWorkspaceModel();
  const model = {
    kind: "model",
    id: "local",
    path: "models/local.json",
    registered: true,
    config: {
      provider: "ollama",
      model: "local",
      calibration: { draft: { name: "Draft" } },
    },
  };
  const rendering = createConfigModelRendering({
    state,
    configFileKey,
    calibrationProfileLabel: (step: string) => step,
    configProviderOptions: () => ["ollama"],
    configStepOptions: () => ["draft", "review"],
    getConfigPathValue: () => undefined,
    renderConfigInput: () => "<input>",
    renderConfigTextarea: () => "<textarea></textarea>",
    renderExecutionRoute: () => "",
    renderFileActions: () => "<button data-save>Save</button>",
    renderSelectOptions: () => '<option value="review">Review</option>',
  });
  return { state, render: () => rendering.renderSelectedModelEditor([model]) };
}

describe("Configuration model presentation", () => {
  test("opens only the first provider by default and retains each group's disclosure on redraw", () => {
    const models = [
      { id: "a", config: { provider: "local" } },
      { id: "b", config: { provider: "cloud" } },
      { id: "c", config: { provider: "local" } },
      { id: "orphan", config: null },
    ];
    const { renderModelList } = createConfigModelRendering({ state: { selectedConfigModelId: "b" } });
    function groups(markup: string) {
      return [...markup.matchAll(/<details\b([^>]*)>([\s\S]*?)<\/details>/gu)].map(([, attrs, body]) => ({
        open: /\sopen\b/u.test(attrs),
        ids: [...body.matchAll(/data-model-id="([^"]+)"/gu)].map((match) => match[1]),
      }));
    }
    expect(groups(renderModelList(models))).toEqual([
      { open: true, ids: ["a", "c"] }, { open: false, ids: ["b"] }, { open: false, ids: ["orphan"] },
    ]);
    const disclosure = new Map([["local", false], ["cloud", true], ["", true]]);
    expect(groups(renderModelList(models, disclosure)).map((group) => group.open)).toEqual([false, true, true]);
  });

  test("shows calibration actions immediately but keeps individual profiles collapsible", () => {
    const { state, render } = modelEditor();
    let markup = render();
    const root = new FakeElement("section", { activeElement: null } as FakeDocument);
    root.innerHTML = markup;
    const panel = root.querySelector('[id="model-editor-calibration-panel"]')!;
    const add = panel.querySelector('[data-config-action="add-calibration"]')!;
    expect(add.closest("details")).toBeNull();
    const profile = panel.querySelector("details[data-calibration-key]")!;
    expect(profile.hasAttribute("open")).toBe(false);
    expect(profile.parentElement?.closest("details")).toBeNull();
    expect(markup).toContain('data-calibration-key="model:local:draft"');
    expect(markup).toContain('data-config-action="delete-path"');
    expect(markup).toContain('data-config-action="add-calibration"');
    expect(markup).toContain("data-new-calibration-key");
    expect(markup).toContain("<textarea>");
    expect(markup).toContain('data-config-action="remove-model"');
    expect(markup).toContain("data-save");

    state.expandedCalibrationKeys.add("model:local:draft");
    markup = render();
    expect(
      markup.match(/<details\s+class="config-calibration-card"[\s\S]*?>/)?.[0],
    ).toMatch(/\sopen(?:\s|>)/);
  });

  test("offers one Add model entry and retains provider identity, type, and model counts", () => {
    const runtime = {
      config: {
        models: {
          providers: {
            local: { type: "ollama" },
            cloud: { type: "openai" },
          },
        },
      },
    };
    const markup = renderModelSetupEntry(runtime, [
      { config: { provider: "local" } },
    ]);
    expect(markup.match(/data-config-action="add-model"/g)).toHaveLength(1);
    expect(markup).toContain("<h3>local</h3>");
    expect(markup).toContain("<h3>cloud</h3>");
    expect(markup).toContain("<span>ollama</span>");
    expect(markup).toContain("<span>openai</span>");
    expect(markup).toContain("1 model");
    expect(markup).toContain("0 models");
    expect(
      renderModelSetupEntry(null, []).match(/data-config-action="add-model"/g),
    ).toHaveLength(1);
  });
});
