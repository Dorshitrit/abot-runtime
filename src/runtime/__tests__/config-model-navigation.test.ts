import { describe, expect, test, vi } from "vitest";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { captureViewTabs, mountViewTabs, renderViewTabs } from "../../web-ui/app/components/view-tabs.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { captureModelList, mountModelList, renderModelProfiles } from "../../web-ui/app/components/config-workspace/model-list.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { modelRoutePresentation, renderRouteOptions } from "../../web-ui/app/components/config-workspace/model-route.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { renderModelSetupEntry } from "../../web-ui/app/components/config-workspace/model-setup-entry.js";
// @ts-expect-error Browser presentation module has no declaration surface.
import { renderModelProviderChoices } from "../../web-ui/app/components/model-setup/rendering.js";

function panel(markup: string) {
  const root = new FakeElement("section", { activeElement: null } as FakeDocument);
  root.innerHTML = markup;
  return root;
}

describe("Model library navigation", () => {
  test("restores nested tabs independently and leaves form fields intact while switching", () => {
    const editor = renderViewTabs({
      id: "editor",
      label: "Model settings",
      items: [
        { id: "general", label: "General", content: "<input>" },
        { id: "tools", label: "Tools", content: "Tools" },
      ],
    });
    const markup = renderModelSetupEntry(null, [], editor);
    const root = panel(markup);
    const find = (id: string) => root.querySelector(`[id="${id}"]`)!;
    mountViewTabs(root);
    const draft = root.querySelector("input")!;
    draft.value = "unsaved";
    const press = (id: string, key: string) => {
      const listener = find(id).listeners.get("keydown")![0];
      listener({ key, preventDefault: vi.fn() });
    };
    press("editor-general-tab", "ArrowLeft");
    expect(root.ownerDocument.activeElement).toBe(find("editor-tools-tab"));
    expect(find("editor-general-panel").hidden).toBe(true);
    expect(find("editor-tools-tab").getAttribute("aria-selected")).toBe("true");
    expect(find("model-library-profiles-panel").hidden).toBe(false);
    press("model-library-profiles-tab", "End");
    expect(find("model-library-embeddings-panel").hidden).toBe(false);
    expect(root.querySelector("input")?.value).toBe("unsaved");
    const previous = captureViewTabs(root);
    root.innerHTML = markup;
    mountViewTabs(root, previous);
    expect(find("model-library-embeddings-panel").hidden).toBe(false);
    press("model-library-embeddings-tab", "Home");
    expect(find("editor-tools-panel").isBlocked()).toBe(false);
    expect(find("editor-general-panel").hidden).toBe(true);
  });

  test("filters the effective route, respects linked overrides and restores provider disclosure", () => {
    const models = [
      { id: "one", config: { label: "Example", provider: "local" } },
      { id: "two", config: { provider: "office", model: "family:20b" } },
    ];
    const runtime = { config: { models: {
      providers: { local: { type: "ollama" }, office: { type: "llamacpp" } },
      profiles: { two: { configRef: "two.json", execution: { policy: "execution-agent-v1" } } },
    } } };
    const state = { selectedConfigModelId: "one", configDashboard: { files: { runtime, models } } };
    const root = panel(renderModelProfiles(models, state));
    const find = (selector: string) => root.querySelector(selector)!;
    mountModelList(root, {});
    const second = find('[data-model-provider="office"]');
    second.open = false;
    const filter = find('[data-view-control="model-route"]');
    filter.value = "EA";
    filter.dispatch("change");
    expect(find('[data-model-id="one"]').hidden).toBe(true);
    expect(find('[data-model-id="two"]').hidden).toBe(false);
    expect(second.open).toBe(true);
    const search = find('[data-view-control="model-search"]');
    search.value = "FAMILY";
    search.dispatch("input");
    const provider = find('[data-view-control="model-connection"]');
    provider.value = "provider:local";
    provider.dispatch("change");
    expect(find("[data-model-list-empty]").hidden).toBe(false);
    provider.value = "";
    provider.dispatch("change");
    const previous = captureModelList(root);
    root.innerHTML = renderModelProfiles(models, state, previous.disclosure);
    mountModelList(root, previous);
    expect(find("[data-model-list-empty]").hidden).toBe(true);
    expect(find('[data-view-control="model-search"]').value).toBe("FAMILY");
    find('[data-view-control="model-search"]').value = "";
    find('[data-view-control="model-route"]').value = "";
    find('[data-view-control="model-route"]').dispatch("change");
    expect(find('[data-model-provider="office"]').open).toBe(false);
    expect(find('[data-model-id="one"]').hidden).toBe(false);
    expect(state.selectedConfigModelId).toBe("one");
    expect(models[1].config).not.toHaveProperty("execution");
  });

  test("does not silently select a supported route for an unknown policy", () => {
    const file = { id: "local", kind: "model", config: { execution: { policy: "<unknown>" } } };
    const route = modelRoutePresentation({}, file);
    expect(route.supported).toBe(false);
    const markup = renderRouteOptions(file, route);
    expect(markup).toContain("&lt;unknown&gt;");
    expect(markup).not.toContain("<unknown>");
    const root = panel(markup);
    expect(root.querySelectorAll('input[type="radio"]')).toHaveLength(2);
    expect(root.querySelector("input[checked]")).toBeNull();
  });

  test("shows embedding identity without credentials and keeps saved and new choices distinct", () => {
    const providers = { local: { type: "ollama", settings: { private: "never-render" } } };
    const embeddingProfiles = { "docs<1>": { provider: "local" } };
    const root = panel(renderModelSetupEntry({ config: { models: { providers, embeddingProfiles } } }, []));
    const embeddings = root.querySelector('[id="model-library-embeddings-panel"]')!;
    expect(embeddings.textContent).toContain("docs<1>");
    expect(embeddings.textContent).toContain("local");
    expect(root.innerHTML).not.toContain("never-render");
    const choices = panel(renderModelProviderChoices({
      providers: [{ id: "local", type: "ollama" }], choice: "existing:local",
    }));
    expect(choices.querySelectorAll('[role="group"]')).toHaveLength(2);
    expect(choices.querySelector("input[checked]")?.value).toBe("existing:local");
    expect(choices.querySelector('input[value="new:ollama"]')).not.toBeNull();
    expect(choices.querySelectorAll(".model-provider-icon")).toHaveLength(choices.querySelectorAll("input").length);
    expect(choices.querySelectorAll(".chatgpt-logo")).toHaveLength(1);
    const saved = panel(renderModelProviderChoices({
      providers: [{ id: "ollama", type: "ollama", label: "ollama" }], providerList: "saved",
    }));
    expect(saved.querySelector(".runtime-provider-copy")?.textContent).toBe("ollama");
    expect(saved.querySelectorAll(".runtime-provider-options")).toHaveLength(1);
    expect(saved.querySelectorAll("input")).toHaveLength(1);
  });
});
