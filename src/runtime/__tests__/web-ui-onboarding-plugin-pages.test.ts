import { expect, test, vi } from "vitest";
import { createGuideHarness, setupSnapshot } from "./support/runtime-setup-guide-harness.js";

function plugin(id: string, pluginEnabled = true, onboardingAvailable = true) {
  return {
    id, description: `Description for ${id}`, onboardingAvailable, pluginEnabled,
    capabilities: [{ id: "read", description: "Read a document", enabled: pluginEnabled }],
    capabilityCount: 1, selectedCapabilityCount: Number(pluginEnabled),
  };
}

async function openCatalog(plugins: ReturnType<typeof plugin>[]) {
  const snapshot = () => ({ plugins: structuredClone(plugins) });
  const setPlugin = vi.fn(async ({ pluginId, enabled }: { pluginId: string; enabled: boolean }) => {
    const entry = plugins.find(candidate => candidate.id === pluginId)!;
    entry.pluginEnabled = enabled;
    entry.capabilities[0]!.enabled = enabled;
    entry.selectedCapabilityCount = Number(enabled);
    return snapshot();
  });
  const guide = createGuideHarness({
    loadSetup: async () => ({
      setup: { ...setupSnapshot, status: "ready", existingModel: { provider: "ollama", model: "saved" } },
    }),
    loadPlugins: async () => snapshot(), setPlugin,
  });
  await guide.open();
  guide.click("skip-embedding");
  await guide.ready();
  const cards = () => guide.container.querySelectorAll("[data-runtime-plugin-toggle]")
    .filter(input => !input.dataset.runtimeCapability);
  return { ...guide, cards, setPlugin };
}

test("browses catalog pages and takes review edits back to the matching card", async () => {
  const visible = Array.from({ length: 8 }, (_, index) => plugin(`extension-${index}`));
  const hidden = plugin("unavailable-entry", true, false);
  const guide = await openCatalog([...visible, hidden]);
  const first = guide.cards().map(input => input.dataset.runtimePluginToggle);
  expect(first).toEqual(visible.slice(0, 3).map(entry => entry.id));
  expect(guide.container.innerHTML).not.toContain(hidden.id);
  guide.submit();
  const next = guide.cards().map(input => input.dataset.runtimePluginToggle);
  expect(next).toEqual(visible.slice(3, 6).map(entry => entry.id));
  guide.submit();
  expect(guide.cards().map(input => input.dataset.runtimePluginToggle)).toEqual(visible.slice(6).map(entry => entry.id));
  guide.click("back");
  guide.click("back");
  expect(guide.cards().map(input => input.dataset.runtimePluginToggle)).toEqual(first);
  guide.click("plugins-review");
  expect(guide.container.innerHTML).toContain("data-setup-plugins-review");
  expect(guide.container.innerHTML).not.toContain(hidden.id);
  expect(guide.setPlugin).not.toHaveBeenCalled();
  expect(guide.container.querySelectorAll("[data-plugin-id]").map(input => input.dataset.pluginId)).toContain(next[0]);
  guide.click("plugins-edit", next[0]);
  const edit = guide.cards().find(input => input.dataset.runtimePluginToggle === next[0]);
  expect(edit?.checked).toBe(true);
  edit.checked = false;
  edit.dispatch("change");
  await guide.ready();
  expect(guide.setPlugin).toHaveBeenCalledExactlyOnceWith({ pluginId: next[0], enabled: false });
  guide.click("plugins-review");
  guide.submit();
  expect(guide.container.innerHTML).toContain(`${visible.length - 1} selected`);
  guide.click("back");
  expect(guide.container.innerHTML).toContain("data-setup-plugins-review");
  guide.click("back");
  expect(guide.cards().find(input => input.dataset.runtimePluginToggle === next[0])?.checked).toBe(false);
});

test("zero enabled public entries can be reviewed and carried forward without writes", async () => {
  const guide = await openCatalog([plugin("disabled-entry", false), plugin("hidden-entry", true, false)]);
  expect(guide.cards().map(input => input.checked)).toEqual([false]);
  guide.submit();
  expect(guide.container.innerHTML).toContain("data-setup-plugins-review");
  expect(guide.container.innerHTML).not.toContain("hidden-entry");
  guide.submit();
  expect(guide.container.innerHTML).toContain("0 selected");
  expect(guide.setPlugin).not.toHaveBeenCalled();
  expect(guide.applySetup).not.toHaveBeenCalled();
});
