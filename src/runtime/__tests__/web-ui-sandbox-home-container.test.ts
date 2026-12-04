import { afterEach, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only JavaScript module.
import { createSandboxHome } from "../../web-ui/app/components/home-connections/sandbox.js";
import { createHomeWidgetsHarness } from "./support/home-widgets-harness.js";

afterEach(() => vi.useRealTimers());

test("Home retains the container support message and its existing Settings navigation", async () => {
  vi.useFakeTimers();
  const h = createHomeWidgetsHarness();
  const panel = h.createElement("section");
  h.root.append(panel);
  const message = "Docker sandbox support is planned for a future release.";
  const client = {
    getToolSandboxHome: vi.fn().mockResolvedValue({
      ok: true, enabled: true,
      preparation: { state: "checked", finishedAt: 100,
        status: { platform: "linux", state: "unavailable", message } },
    }),
  };
  const openSettings = vi.fn();
  const home = createSandboxHome({
    panel, client, getEnvironmentId: () => "prod",
    supported: () => true, ready: () => true, openSettings,
    documentRoot: h.documentRoot, page: h.viewport, intervalMs: 100,
  });
  try {
    home.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.querySelector("[data-connection-detail]")?.textContent).toBe(message);
    expect(panel.querySelector("[data-connection-status]")?.textContent).toContain("Unavailable");
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.getToolSandboxHome).toHaveBeenCalledOnce();
    panel.querySelector("button")!.dispatch("click");
    expect(openSettings).toHaveBeenCalledWith("prod");
    expect(h.composer.value).toBe("Keep my unsent draft");
  } finally { home.setActive(false); }
});
