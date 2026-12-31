import { describe, expect, test } from "vitest";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import * as identity from "../../web-ui/app/components/plugins/identity.js";

const fallback = identity.renderPluginIcon({ id: "community-tool" });

describe("plugin presentation", () => {
  test("uses distinct decorative artwork for known bundled manifests", () => {
    const ids = ["exec", "gmail", "google-calendar", "local-search", "memory", "system", "web"];
    const marks = ids.map((id) => identity.renderPluginIcon({ id, onboardingAvailable: true }));
    expect(new Set(marks).size).toBe(ids.length);
    expect(marks).not.toContain(fallback);
    for (const mark of [...marks, fallback]) {
      expect(mark).toContain('<svg aria-hidden="true"');
    }
  });

  test.each(["gmail", "my-gmail", "Gmail", "google-calendar", "web", "constructor", "__proto__"])(
    "keeps user-provided %s on the generic icon and original copy",
    (id) => {
      const plugin = {
        id, onboardingAvailable: false, name: "Gmail",
        icon: "<script>bad()</script>", description: "Custom plugin",
      };
      const tool = { id: "web_search", description: "Custom search" };
      expect(identity.renderPluginIcon(plugin)).toBe(fallback);
      expect(identity.pluginDescription(plugin)).toBe(plugin.description);
      expect(identity.toolTitle(plugin, tool)).toBe(tool.id);
      expect(identity.toolDescription(plugin, tool)).toBe(tool.description);
    },
  );

  test("requires both bundled provenance and an exact ID", () => {
    expect(identity.renderPluginIcon({ id: "gmail" })).toBe(fallback);
    for (const id of ["gmail-extra", "Gmail", "constructor", "__proto__"]) {
      expect(identity.renderPluginIcon({ id, onboardingAvailable: true })).toBe(fallback);
    }
    expect(identity.pluginTitle({ id: "rss-news" })).toBe("RSS News");
    expect(identity.pluginTitle({ id: "my_custom.plugin" })).toBe("my_custom.plugin");
  });

  test("scopes short tool copy to the bundled plugin and keeps new tools readable", () => {
    const web = { id: "web", onboardingAvailable: true };
    const tool = { id: "web_search", description: "Full manifest text" };
    expect(identity.pluginTitle(web)).toBe("Web");
    expect(identity.toolTitle(web, tool)).toBe("Search the web");
    expect(identity.toolDescription(web, tool)).toContain("public sources");
    expect(identity.toolTitle({ ...web, id: "system" }, tool)).toBe(tool.id);
    const extra = { ...tool, id: "web_search_extra" };
    expect(identity.toolTitle(web, extra)).toBe(extra.id);
    expect(identity.toolDescription(web, extra)).toBe(extra.description);
  });
});
