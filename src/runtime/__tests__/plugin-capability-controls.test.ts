import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import type { RuntimeConfig, RuntimePluginConfig } from "../ports.js";
import { loadConfiguredRuntimePlugins } from "../plugins/loader.js";
import {
  getRuntimePluginSnapshot,
  setRuntimePluginEnabled,
  type RuntimePluginSnapshot,
} from "../../web-ui/plugin-management-service.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture(
  plugins: RuntimePluginConfig = { allow: ["web", "local-search"] },
) {
  const rootDir = await mkdtemp(join(tmpdir(), "plugin-capability-controls-"));
  roots.push(rootDir);
  const configPath = join(rootDir, "runtime.config.json");
  const config = {
    models: { providers: { saved: { token: "preserved-test-value" } } },
    plugins,
  };
  await writeFile(configPath, JSON.stringify(config));
  return { rootDir, configPath, config };
}

function capabilityState(snapshot: RuntimePluginSnapshot) {
  return Object.fromEntries(
    snapshot.plugins.flatMap((plugin) =>
      plugin.capabilities.map((capability) => [
        `${plugin.id}.${capability.id}`,
        capability.enabled,
      ]),
    ),
  );
}

function webPlugin(snapshot: RuntimePluginSnapshot) {
  return snapshot.plugins.find((plugin) => plugin.id === "web")!;
}

function compiledCapabilityIds(
  rootDir: string,
  plugins: RuntimePluginConfig,
): string[] {
  const config: RuntimeConfig = {
    runtimeId: "plugin-capability-controls",
    agentBridgeUrl: "ws://unused",
    modelGatewayUrl: "http://unused",
    requestRunner: { configPath: join(rootDir, "request-runner.config.json") },
    plugins,
    paths: {
      rootDir,
      runtimeDir: join(rootDir, ".runtime"),
      agentWorkDir: join(rootDir, "agent-work"),
      sessionsDir: join(rootDir, "sessions"),
      attachmentsDir: join(rootDir, "attachments"),
      workspaceDir: join(rootDir, "workspace"),
      sharedDir: join(rootDir, "shared"),
      compiledDir: join(rootDir, "compiled"),
      traceFile: join(rootDir, "trace.jsonl"),
    },
  };
  return loadConfiguredRuntimePlugins(config)
    .flatMap((plugin) =>
      plugin.capabilities.map(
        (capability) => `${plugin.id}.${capability.definition.name}`,
      ),
    )
    .sort();
}

describe("individual plugin capability controls", () => {
  test.each(["system-probe", "system_probe", "system-probe.system_probe"])(
    "keeps a retired selector %s restrictive across an explicit tool selection",
    async (selector) => {
      const options = await fixture({ allow: [selector] });
      const before = getRuntimePluginSnapshot(options);
      expect(before.plugins.map((plugin) => plugin.id)).not.toContain("system-probe");
      expect(before.selection.allow).toEqual([selector]);
      expect(compiledCapabilityIds(options.rootDir, options.config.plugins)).toEqual([]);

      await setRuntimePluginEnabled(options, {
        pluginId: "local-search", capabilityId: "local_search", enabled: true,
      });
      const saved = JSON.parse(await readFile(options.configPath, "utf8"));
      expect(saved.plugins.allow.sort()).toEqual(["local-search.local_search", selector]);
      expect(compiledCapabilityIds(options.rootDir, saved.plugins)).toEqual(["local-search.local_search"]);
    },
  );

  test("disabling web_fetch preserves every sibling and other plugin, with canonical loader parity", async () => {
    const options = await fixture();
    const before = getRuntimePluginSnapshot(options);
    const expected = {
      ...capabilityState(before),
      "web.web_fetch": false,
    };
    const result = await setRuntimePluginEnabled(options, {
      pluginId: "web",
      capabilityId: "web_fetch",
      enabled: false,
    });
    expect(capabilityState(result)).toEqual(expected);
    expect(webPlugin(result)).toMatchObject({
      pluginEnabled: true,
      state: "partial",
    });
    expect(result.selection.deny).toEqual(["web.web_fetch"]);
    const saved = JSON.parse(await readFile(options.configPath, "utf8"));
    expect(saved.models).toEqual(options.config.models);
    expect(compiledCapabilityIds(options.rootDir, saved.plugins)).toEqual(
      Object.entries(expected)
        .filter(([, enabled]) => enabled)
        .map(([id]) => id)
        .sort(),
    );
    const restored = await setRuntimePluginEnabled(options, {
      pluginId: "web",
      capabilityId: "web_fetch",
      enabled: true,
    });
    expect(capabilityState(restored)).toEqual(capabilityState(before));
    expect(webPlugin(restored).pluginEnabled).toBe(true);
  });

  test("concurrent capability saves through aliases preserve both selections", async () => {
    const options = await fixture();
    const aliasPath = join(options.rootDir, "config-alias.json");
    await symlink(options.configPath, aliasPath);
    const before = capabilityState(getRuntimePluginSnapshot(options));
    await Promise.all([
      setRuntimePluginEnabled(options, {
        pluginId: "web",
        capabilityId: "web_fetch",
        enabled: false,
      }),
      setRuntimePluginEnabled(
        { ...options, configPath: aliasPath },
        {
          pluginId: "web",
          capabilityId: "web_search",
          enabled: false,
        },
      ),
    ]);
    const snapshot = getRuntimePluginSnapshot(options);
    expect(snapshot.selection.deny).toEqual([
      "web.web_fetch",
      "web.web_search",
    ]);
    expect(capabilityState(snapshot)).toEqual({
      ...before,
      "web.web_fetch": false,
      "web.web_search": false,
    });
    expect(await readFile(aliasPath, "utf8")).toBe(
      await readFile(options.configPath, "utf8"),
    );
  });

  test("a failed capability update releases its config lock for another update", async () => {
    const options = await fixture();
    const outcomes = await Promise.allSettled([
      setRuntimePluginEnabled(options, {
        pluginId: "web",
        capabilityId: "not_declared",
        enabled: false,
      }),
      setRuntimePluginEnabled(options, {
        pluginId: "web",
        capabilityId: "web_fetch",
        enabled: false,
      }),
    ]);
    expect(outcomes[0]).toMatchObject({
      status: "rejected",
      reason: { code: "plugin_capability_not_found" },
    });
    expect(outcomes[1].status).toBe("fulfilled");
    expect(getRuntimePluginSnapshot(options).selection.deny).toEqual([
      "web.web_fetch",
    ]);
  });

  test("restrictive allow is expanded by exactly one qualified capability", async () => {
    const options = await fixture({
      allow: ["local-search"],
      deny: ["unrelated_rule"],
    });
    const before = getRuntimePluginSnapshot(options);
    expect(webPlugin(before)).toMatchObject({
      pluginEnabled: true,
      state: "disabled",
    });
    const result = await setRuntimePluginEnabled(options, {
      pluginId: "web",
      capabilityId: "web_fetch",
      enabled: true,
    });
    expect(capabilityState(result)).toEqual({
      ...capabilityState(before),
      "web.web_fetch": true,
    });
    expect(result.selection.allow).toEqual([
      "local-search",
      "web.web_fetch",
    ]);
    expect(result.selection.deny).toEqual(["unrelated_rule"]);
    const saved = JSON.parse(await readFile(options.configPath, "utf8"));
    expect(compiledCapabilityIds(options.rootDir, saved.plugins)).toEqual([
      "local-search.local_search",
      "web.web_fetch",
    ]);
  });

  test("all children may be disabled while the parent remains enabled and a child can be restored", async () => {
    const options = await fixture();
    const ids = webPlugin(getRuntimePluginSnapshot(options)).capabilities.map(
      (capability) => capability.id,
    );
    await writeFile(
      options.configPath,
      JSON.stringify({
        ...options.config,
        plugins: {
          allow: ["web"],
          deny: ids.map((id) => `web.${id}`),
        },
      }),
    );
    const before = webPlugin(getRuntimePluginSnapshot(options));
    expect(before).toMatchObject({
      pluginEnabled: true,
      state: "disabled",
      selectedCapabilityCount: 0,
    });
    expect(
      before.capabilities.every((capability) => !capability.blockedByPolicy),
    ).toBe(true);
    const result = await setRuntimePluginEnabled(options, {
      pluginId: "web",
      capabilityId: "web_fetch",
      enabled: true,
    });
    expect(webPlugin(result)).toMatchObject({
      pluginEnabled: true,
      state: "partial",
      selectedCapabilityCount: 1,
    });
  });

  test.each([
    { enabled: false, allow: ["*"] },
    { allow: ["*"], deny: ["*"] },
    { allow: ["*"], deny: ["web"] },
    { allow: ["*"], deny: ["web_fetch", "web.web_fetch"] },
  ])(
    "broad policy remains explicit and blocked updates do not write: %j",
    async (selection) => {
      const options = await fixture(selection);
      const before = await readFile(options.configPath, "utf8");
      const capability = webPlugin(
        getRuntimePluginSnapshot(options),
      ).capabilities.find((entry) => entry.id === "web_fetch")!;
      expect(capability).toMatchObject({
        enabled: false,
        blockedByPolicy: true,
      });
      expect(capability.blockedReason).toEqual(expect.any(String));
      await expect(
        setRuntimePluginEnabled(options, {
          pluginId: "web",
          capabilityId: "web_fetch",
          enabled: true,
        }),
      ).rejects.toMatchObject({
        code: "plugin_capability_blocked",
        statusCode: 409,
      });
      expect(await readFile(options.configPath, "utf8")).toBe(before);
      expect(
        (await readdir(options.rootDir)).filter((name) =>
          name.endsWith(".bak"),
        ),
      ).toEqual([]);
    },
  );

  test.each(["local_search", "*", "__proto__"])(
    "rejects capability outside exact manifest membership: %s",
    async (capabilityId) => {
      const options = await fixture();
      const before = await readFile(options.configPath, "utf8");
      await expect(
        setRuntimePluginEnabled(options, {
          pluginId: "web",
          capabilityId,
          enabled: false,
        }),
      ).rejects.toMatchObject({ code: "plugin_capability_not_found" });
      expect(await readFile(options.configPath, "utf8")).toBe(before);
    },
  );

  test("qualified selectors cannot alias an already disabled sibling", async () => {
    const options = await fixture({
      allow: ["selection-collision"],
      deny: ["selection-collision.selection-collision.x"],
    });
    const manifest = JSON.parse(
      await readFile(
        join(process.cwd(), "plugins", "local-search", "plugin.json"),
        "utf8",
      ),
    );
    manifest.name = "selection-collision";
    const extension = manifest.extensions[ABOT_RUNTIME_EXTENSION];
    const capability = Object.values(extension.capabilities)[0];
    extension.capabilities = {
      x: capability,
      "selection-collision.x": capability,
    };
    const directory = join(options.rootDir, "plugins", manifest.name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plugin.json"), JSON.stringify(manifest));
    const before = await readFile(options.configPath, "utf8");
    const snapshot = getRuntimePluginSnapshot(options);
    expect(
      snapshot.plugins.find((plugin) => plugin.id === manifest.name),
    ).toMatchObject({ selectedCapabilityCount: 1 });
    await expect(
      setRuntimePluginEnabled(options, {
        pluginId: manifest.name,
        capabilityId: "x",
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: "plugin_selection_conflict" });
    expect(await readFile(options.configPath, "utf8")).toBe(before);
  });

  test("whole plugin updates use exact IDs without changing a colliding tool", async () => {
    const options = await fixture({ allow: ["*"] });
    const manifest = JSON.parse(
      await readFile(
        join(process.cwd(), "plugins", "local-search", "plugin.json"),
        "utf8",
      ),
    );
    manifest.name = "selection-collision";
    const extension = manifest.extensions[ABOT_RUNTIME_EXTENSION];
    extension.capabilities = {
      web: Object.values(extension.capabilities)[0],
    };
    const directory = join(options.rootDir, "plugins", manifest.name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plugin.json"), JSON.stringify(manifest));
    const before = getRuntimePluginSnapshot(options);
    const disabled = await setRuntimePluginEnabled(options, {
      pluginId: "web",
      enabled: false,
    });
    expect(
      disabled.plugins.find((plugin) => plugin.id === "web"),
    ).toMatchObject({ state: "disabled", pluginEnabled: false });
    expect(
      disabled.plugins.filter((plugin) => plugin.id !== "web"),
    ).toEqual(before.plugins.filter((plugin) => plugin.id !== "web"));
    const enabled = await setRuntimePluginEnabled(options, {
      pluginId: "web",
      enabled: true,
    });
    expect(enabled.plugins).toEqual(before.plugins);
    expect(
      JSON.parse(await readFile(options.configPath, "utf8")).plugins,
    ).toEqual({ allow: ["*"] });
  });
});
