import { describe, expect, test, vi } from "vitest";
import { createGuideHarness, setupSnapshot } from "./support/runtime-setup-guide-harness.js";

function dashboard(revision: string, config: Record<string, unknown>) {
  return { dashboard: { files: { runtime: { id: "runtime", exists: true, config, revision } } } };
}

async function openSettings(
  load: () => Promise<Record<string, unknown>>,
  getEnvironmentId = () => "dev",
) {
  const client = { loadConfigDashboard: vi.fn(load), saveConfigFile: vi.fn(async () => ({})) };
  const harness = createGuideHarness({
    toolSandboxClient: client, getEnvironmentId,
    loadSetup: async () => ({ setup: { ...setupSnapshot, status: "ready", existingModel: { provider: "ollama", model: "chat" } } }),
  });
  await harness.open();
  harness.click("skip-embedding");
  await harness.ready();
  harness.submit();
  const input = () => harness.container.querySelectorAll("[data-setup-tool-sandbox]")[0]!;
  function toggle(enabled: boolean) {
    input().checked = enabled;
    input().dispatch("change");
  }
  return { ...harness, client, input, toggle };
}

describe("local onboarding sandbox preference", () => {
  test("keeps legacy setups off, preserves intervening plugin edits, and defers activation until Finish", async () => {
    const load = vi.fn().mockResolvedValueOnce(dashboard("one", {}))
      .mockResolvedValue(dashboard("two", { plugins: { deny: ["example"] } }));
    const h = await openSettings(load);
    expect(h.input().checked).toBe(false);
    expect(h.client.saveConfigFile).not.toHaveBeenCalled();
    expect(h.container.innerHTML).toContain("Sandbox terminal commands");
    h.toggle(true);
    await h.ready();
    expect(h.client.saveConfigFile).toHaveBeenCalledWith({
      environmentId: "dev", id: "runtime", kind: "runtime", expectedRevision: "two",
      config: { plugins: { deny: ["example"] }, toolSandboxEnabled: true },
    });
    expect(h.input().checked).toBe(true);
    expect(h.applySetup).not.toHaveBeenCalled();
    h.submit();
    h.click("apply");
    await vi.waitFor(() => expect(h.applySetup).toHaveBeenCalledOnce());
  });

  test("requires reloading an externally changed preference before continuing and can save a fresh choice", async () => {
    const load = vi.fn().mockResolvedValueOnce(dashboard("one", {}))
      .mockResolvedValue(dashboard("two", { toolSandboxEnabled: true }));
    const h = await openSettings(load);
    h.toggle(true);
    await h.ready();
    expect(h.client.saveConfigFile).not.toHaveBeenCalled();
    expect(h.container.innerHTML).toContain("Reload the selection");
    h.submit();
    expect(h.container.innerHTML).toContain("data-setup-plugins-review");
    h.click("plugins-reload");
    await h.ready();
    expect(h.input().checked).toBe(true);
    h.toggle(false);
    await h.ready();
    expect(h.client.saveConfigFile).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: "two", config: { toolSandboxEnabled: false },
    }));
  });

  test("requires a confirmed read after an ambiguous write even if the first reload fails", async () => {
    const load = vi.fn().mockResolvedValue(dashboard("one", {}));
    const h = await openSettings(load);
    h.client.saveConfigFile.mockRejectedValueOnce(new Error("Connection lost after sending"));
    h.toggle(true);
    await h.ready();
    load.mockRejectedValueOnce(new Error("Temporarily unavailable"));
    h.click("plugins-reload");
    await h.ready();
    h.submit();
    expect(h.container.innerHTML).toContain("data-setup-plugins-review");
    expect(h.input().disabled).toBe(true);
    load.mockResolvedValueOnce(dashboard("two", { toolSandboxEnabled: true }));
    h.click("plugins-reload");
    await h.ready();
    expect(h.input().disabled).toBe(false);
    expect(h.input().checked).toBe(true);
    expect(h.client.saveConfigFile).toHaveBeenCalledOnce();
  });

  test("discards a delayed root read when the user switches environment", async () => {
    let finish!: (value: Record<string, unknown>) => void;
    let environment = "dev";
    const read = vi.fn().mockResolvedValueOnce(dashboard("one", {}))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const h = await openSettings(read, () => environment);
    h.toggle(true);
    environment = "prod";
    h.guide.render({ status: "setup_required", showGuide: true });
    finish(dashboard("two", {}));
    await h.ready();
    expect(h.client.saveConfigFile).not.toHaveBeenCalled();
  });
});
