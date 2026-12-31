import { describe, expect, test, vi } from "vitest";
import {
  capabilitySnapshot,
  pluginCapabilityHarness,
} from "./support/plugin-capability-ui-harness.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { renderPluginManager } from "../../web-ui/app/components/plugins/rendering.js";

describe("individual plugin capability controls", () => {
  test("saves one exact tool through its native control and preserves the other tool", async () => {
    const harness = pluginCapabilityHarness();
    await harness.manager.load();
    expect(harness.toolsPanel().hidden).toBe(false);
    harness.openTools();
    harness.toolsList().scrollTop = 140;
    await harness.changeCapability("read_file", false);
    expect(harness.dependencies.setPlugin).toHaveBeenCalledExactlyOnceWith({
      pluginId: "filesystem",
      capabilityId: "read_file",
      enabled: false,
    });
    expect(harness.capabilityControl("read_file").checked).toBe(false);
    expect(harness.capabilityControl("write_file").checked).toBe(true);
    expect(harness.dependencies.onConfigurationSaved).toHaveBeenCalledOnce();
    expect(harness.root.innerHTML).toContain("Apply changes");
    expect(harness.toolsPanel().hidden).toBe(false);
    expect(harness.document.activeElement).toBe(
      harness.capabilityControl("read_file"),
    );
  });

  test("preserves the tools view, keyboard focus and both scroll positions through a full configuration remount", async () => {
    let harness!: ReturnType<typeof pluginCapabilityHarness>;
    harness = pluginCapabilityHarness({
      refresh: async () => {
        harness.viewport.inert = true;
        harness.remount();
        harness.viewport.scrollTop = 0;
        await harness.manager.load();
        harness.viewport.inert = false;
        return true;
      },
    });
    await harness.manager.load();
    harness.openTools();
    harness.toolsList().scrollTop = 140;
    await harness.changeCapability("read_file", false);
    expect(harness.toolsPanel().hidden).toBe(false);
    expect(harness.document.activeElement).toBe(
      harness.capabilityControl("read_file"),
    );
    expect(harness.viewport.scrollTop).toBe(280);
    expect(harness.toolsList().scrollTop).toBe(140);
    harness.manager.markApplied();
    expect(harness.toolsPanel().hidden).toBe(false);
    expect(harness.root.innerHTML).toContain("applied to this environment");
  });

  test("keeps the master on when all tools are off and lets one child be enabled", async () => {
    const snapshot = structuredClone(capabilitySnapshot);
    snapshot.plugins[0]!.capabilities = snapshot.plugins[0]!.capabilities.map(
      (capability) => ({ ...capability, enabled: false }),
    );
    snapshot.plugins[0]!.selectedCapabilityCount = 0;
    snapshot.plugins[0]!.state = "disabled";
    const harness = pluginCapabilityHarness({ snapshot });
    await harness.manager.load();
    expect(harness.root.innerHTML).toContain('aria-label="Disable filesystem"');
    expect(harness.root.innerHTML).toContain("No tools selected");
    expect(harness.capabilityControl("read_file").disabled).toBe(false);
    harness.openTools();
    await harness.changeCapability("read_file", true);
    expect(harness.capabilityControl("read_file").checked).toBe(true);
    expect(harness.capabilityControl("write_file").checked).toBe(false);
  });

  test.each(["parent", "global", "capability"])(
    "disables a tool blocked by %s policy and exposes the reason",
    async (policy) => {
      const snapshot = structuredClone(capabilitySnapshot);
      const plugin = snapshot.plugins[0]!;
      if (policy === "parent") plugin.pluginEnabled = false;
      if (policy === "global") plugin.blockedByGlobalPolicy = true;
      plugin.capabilities[0] = {
        ...plugin.capabilities[0]!,
        enabled: false,
        blockedByPolicy: true,
        blockedReason: `Blocked by ${policy} policy.`,
      };
      const harness = pluginCapabilityHarness({ snapshot });
      await harness.manager.load();
      expect(harness.capabilityControl("read_file").disabled).toBe(true);
      expect(harness.root.innerHTML).toContain(`Blocked by ${policy} policy.`);
      expect(harness.root.innerHTML).toContain(
        'aria-describedby="plugin-tool-policy-filesystem-read_file"',
      );
      expect(
        await harness.manager.toggleCapability("filesystem", "read_file", true),
      ).toBe(false);
      expect(harness.dependencies.setPlugin).not.toHaveBeenCalled();
    },
  );

  test("rejects a duplicate child save and keeps the same open tool group after failure", async () => {
    let reject!: (error: Error) => void;
    const setPlugin = vi.fn(
      () =>
        new Promise<typeof capabilitySnapshot>((_resolve, no) => {
          reject = no;
        }),
    );
    const harness = pluginCapabilityHarness({ setPlugin });
    await harness.manager.load();
    harness.openTools();
    harness.toolsList().scrollTop = 140;
    const changing = harness.changeCapability("read_file", false);
    expect(harness.toolsList().scrollTop).toBe(140);
    expect(
      await harness.manager.toggleCapability("filesystem", "write_file", false),
    ).toBe(false);
    reject(new Error("Configuration file is read-only."));
    await changing;
    expect(setPlugin).toHaveBeenCalledOnce();
    expect(harness.toolsPanel().hidden).toBe(false);
    expect(harness.capabilityControl("read_file").checked).toBe(true);
    expect(harness.dependencies.onConfigurationSaved).not.toHaveBeenCalled();
    expect(harness.root.innerHTML).toContain('role="alert"');
  });

  test("keeps a successfully saved child pending when canonical refresh fails", async () => {
    const harness = pluginCapabilityHarness({
      refresh: async () => {
        throw new Error("Reload unavailable");
      },
    });
    await harness.manager.load();
    harness.openTools();
    await harness.changeCapability("read_file", false);
    expect(harness.capabilityControl("read_file").checked).toBe(false);
    expect(harness.dependencies.onConfigurationSaved).toHaveBeenCalledOnce();
    expect(harness.root.innerHTML).toContain(
      "Plugin selection saved; configuration refresh failed",
    );
  });

  test("escapes full descriptions and policy text while labeling individual switches", () => {
    const snapshot = structuredClone(capabilitySnapshot);
    snapshot.plugins[0]!.capabilities[0] = {
      id: "read_file",
      description: '<img src=x onerror="bad()">',
      enabled: false,
      blockedByPolicy: true,
      blockedReason: "Parent <disabled>",
    };
    const html = renderPluginManager({
      snapshot,
      busy: false,
      message: "",
      error: "",
      selectedPluginId: "filesystem",
    });
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-label="read_file in filesystem"');
    expect(html).toContain(
      'class="plugin-capability-description" title="&lt;img',
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("Parent &lt;disabled&gt;");
  });
  test("only mounts controls for the selected plugin and targets its exact ID after a remount", async () => {
    const snapshot = structuredClone(capabilitySnapshot);
    snapshot.plugins.push({ ...snapshot.plugins[0]!, id: "custom-files" });
    const harness = pluginCapabilityHarness({ snapshot });
    await harness.manager.load();
    const choices = harness.root.querySelectorAll("[data-plugin-tools-open]");
    expect(choices).toHaveLength(2);
    expect(harness.toolsPanel().dataset.pluginToolsPanel).toBe("filesystem");
    choices[1]!.dispatch("click");
    harness.remount();
    expect(harness.toolsPanel().dataset.pluginToolsPanel).toBe("custom-files");
    expect(harness.root.querySelectorAll("[data-plugin-toggle]")).toHaveLength(1);
    await harness.changeCapability("write_file", false);
    expect(harness.dependencies.setPlugin).toHaveBeenCalledExactlyOnceWith({
      pluginId: "custom-files",
      capabilityId: "write_file",
      enabled: false,
    });
    expect(harness.capabilityControl("write_file").checked).toBe(false);
    expect(harness.snapshot.plugins[0]!.capabilities[1]!.enabled).toBe(true);
    harness.opener().dispatch("click");
    expect(harness.capabilityControl("write_file").checked).toBe(true);
  });

  test("toggles the whole plugin without targeting an individual tool", async () => {
    const harness = pluginCapabilityHarness();
    await harness.manager.load();
    const master = harness.root.querySelector("[data-plugin-toggle]")!;
    expect(master.checked).toBe(true);
    await master.dispatch("click");
    expect(harness.dependencies.setPlugin).toHaveBeenCalledExactlyOnceWith({
      pluginId: "filesystem",
      enabled: false,
    });
  });

  test("shares a single accessible explanation for a disabled plugin", async () => {
    const snapshot = structuredClone(capabilitySnapshot);
    snapshot.plugins[0]!.pluginEnabled = false;
    const harness = pluginCapabilityHarness({ snapshot });
    await harness.manager.load();
    expect(harness.root.innerHTML.match(/Enable filesystem to choose its tools/g)).toHaveLength(1);
    expect(harness.root.innerHTML.match(/aria-describedby="plugin-tools-reason"/g)).toHaveLength(2);
    expect(harness.capabilityControl("read_file").disabled).toBe(true);
    expect(harness.capabilityControl("write_file").disabled).toBe(true);
    expect(harness.root.querySelector("[data-plugin-toggle]")!.disabled).toBe(false);
  });

  test("keeps selection when switching views with the keyboard", async () => {
    const snapshot = structuredClone(capabilitySnapshot);
    snapshot.plugins.push({ ...snapshot.plugins[0]!, id: "other" });
    const harness = pluginCapabilityHarness({ snapshot });
    await harness.manager.load();
    harness.root.querySelectorAll("[data-plugin-tools-open]")[1]!.dispatch("click");
    const press = (index: number, key: string) => {
      const tab = harness.root.querySelectorAll("[data-view-control]")[index]!;
      const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      tab.dispatch("keydown", event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    };
    press(0, "ArrowRight");
    expect(harness.manager.activeTab()).toBe("discover");
    press(1, "Home");
    expect(harness.manager.activeTab()).toBe("installed");
    expect(harness.toolsPanel().dataset.pluginToolsPanel).toBe("other");
    expect(harness.dependencies.setPlugin).not.toHaveBeenCalled();
  });

  test("returns from mobile details to the plugin list with Back or Escape", async () => {
    const harness = pluginCapabilityHarness({ narrow: true });
    await harness.manager.load();
    expect(harness.toolsPanel().hidden).toBe(true);
    expect(harness.opener().hidden).toBe(false);
    harness.openTools();
    expect(harness.toolsPanel().hidden).toBe(false);
    expect(harness.opener().hidden).toBe(true);
    expect(harness.document.activeElement).toBe(harness.back());
    harness.opener().focus();
    expect(harness.document.activeElement).toBe(harness.back());
    harness.toolsList().scrollTop = 120;
    harness.closeTools();
    expect(harness.toolsPanel().hidden).toBe(true);
    expect(harness.opener().hidden).toBe(false);
    expect(harness.document.activeElement).toBe(harness.opener());
    harness.openTools();
    expect(harness.toolsList().scrollTop).toBe(120);
    const event = harness.escapeTools();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(harness.document.activeElement).toBe(harness.opener());
    expect(harness.toolsPanel().hidden).toBe(true);
    expect(harness.dependencies.setPlugin).not.toHaveBeenCalled();
  });

});
