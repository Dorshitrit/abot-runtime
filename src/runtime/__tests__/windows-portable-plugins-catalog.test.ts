import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "vitest";

import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { resolvePluginPlatformCompatibility } from "../plugins/platform-compatibility.js";

test.each(["local-search", "memory", "web", "exec"])("%s declares compatibility without dropping existing platforms", async (name) => {
  const manifest = parseAgentPluginManifest(JSON.parse(await readFile(
    join(process.cwd(), "plugins", name, "plugin.json"), "utf8",
  )), name);
  for (const platform of ["linux", "darwin", "win32"] as const) {
    expect(resolvePluginPlatformCompatibility(manifest, platform)).toMatchObject({
      supported: true,
      status: "declared",
      runtimePlatform: platform,
    });
  }
});
