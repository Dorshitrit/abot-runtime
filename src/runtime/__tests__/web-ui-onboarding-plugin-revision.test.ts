import { expect, test, vi } from "vitest";
import {
  createGuideHarness,
  setupSnapshot,
} from "./support/runtime-setup-guide-harness.js";

const pluginSnapshot = {
  plugins: [{
    id: "filesystem", onboardingAvailable: true, pluginEnabled: true,
    selectedCapabilityCount: 1, capabilities: [{ id: "read_file", enabled: true }],
  }],
};

function configured(model: string, revision?: string) {
  return {
    ...setupSnapshot,
    status: "ready" as const,
    configExists: true,
    existingModel: {
      provider: "ollama" as const, model, baseUrl: "http://127.0.0.1:11434",
      contextWindowTokens: setupSnapshot.defaultContextWindowTokens,
    },
    ...(revision ? { editableConnection: { revision } } : {}),
  };
}

type Guide = ReturnType<typeof createGuideHarness>;

async function openPlugins(guide: Guide) {
  guide.click("skip-embedding");
  await guide.ready();
}

async function deselect(guide: Guide, capabilityId?: string) {
  const checkbox = guide.container.querySelectorAll("[data-runtime-plugin-toggle]")
    .find(input => input.dataset.runtimeCapability === capabilityId)!;
  checkbox.checked = false;
  checkbox.dispatch("change");
  await guide.ready();
}

test("a plugin or tool change uses the revision returned by the latest connection save", async () => {
  const setPlugin = vi.fn(async () => pluginSnapshot);
  const saveSetup = vi.fn()
    .mockResolvedValueOnce({ setup: configured("first", "first-save"), activation: { status: "restart_required" } })
    .mockResolvedValueOnce({ setup: configured("second", "edited-save"), activation: { status: "restart_required" } });
  const guide = createGuideHarness({ saveSetup, loadPlugins: async () => pluginSnapshot, setPlugin });
  await guide.open();
  guide.changeProvider("ollama");
  guide.submit();
  guide.chooseRoute("execution-agent-v1");
  guide.inputModel("first");
  guide.submit();
  await guide.ready();
  await openPlugins(guide);
  await deselect(guide);
  expect(setPlugin).toHaveBeenNthCalledWith(1, { pluginId: "filesystem", enabled: false }, "first-save");

  guide.click("back");
  await guide.ready();
  guide.click("back");
  guide.inputModel("second");
  guide.submit();
  await guide.ready();
  expect(saveSetup).toHaveBeenLastCalledWith(expect.objectContaining({ model: "second", connectionRevision: "first-save" }));
  await openPlugins(guide);
  await deselect(guide, "read_file");
  expect(setPlugin).toHaveBeenNthCalledWith(2, {
    pluginId: "filesystem", capabilityId: "read_file", enabled: false,
  }, "edited-save");
});

test("a restored draft uses its revision until Apply, and a configured connection has no draft revision", async () => {
  const setPlugin = vi.fn(async () => pluginSnapshot);
  const loadSetup = vi.fn()
    .mockResolvedValueOnce({ setup: configured("saved", "restored-draft") })
    .mockResolvedValueOnce({ setup: configured("saved") });
  const guide = createGuideHarness({ loadSetup, loadPlugins: async () => pluginSnapshot, setPlugin });
  await guide.open();
  guide.submit();
  await guide.ready();
  await openPlugins(guide);
  await deselect(guide);
  const input = { pluginId: "filesystem", enabled: false };
  expect(setPlugin).toHaveBeenNthCalledWith(1, input, "restored-draft");
  expect(guide.saveSetup).not.toHaveBeenCalled();

  guide.submit();
  guide.submit();
  guide.click("apply");
  await guide.ready();
  expect(guide.applySetup).toHaveBeenCalledOnce();
  guide.click("back");
  expect(guide.container.querySelectorAll("[data-runtime-plugin-toggle]")).toHaveLength(0);
  guide.guide.render({ status: "ready" });
  await guide.open();
  await openPlugins(guide);
  await deselect(guide);
  expect(setPlugin).toHaveBeenNthCalledWith(2, input);
});
