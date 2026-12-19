import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { LocalRuntimeApplication } from "../local-application.js";
import type { CompiledRuntimePlugin } from "../plugins/compiled-catalog.js";
import type { PluginSourceFetcher } from "../plugins/installation/github-download.js";
import {
  inspectPluginPackage,
  installPluginPackage,
} from "../plugins/installation/service.js";
import { loadConfiguredRuntimePlugins } from "../plugins/loader.js";
import { evictPluginModules } from "../plugins/module-cache.js";
import { readPluginConfigurationStore } from "../plugins/configuration-store.js";
import { applyRuntimeConfiguration } from "../../web-ui/local-runtime/configuration-activation.js";
import {
  withConfigurationActivationSource,
  type ConfigurationActivationPreparation,
} from "../../web-ui/local-runtime/configuration-activation-source.js";
import { setRuntimePluginEnabled } from "../../web-ui/plugin-management-service.js";
import {
  applyPluginUpdate,
  reviewPluginUpdate,
} from "../../web-ui/plugin-update-service.js";
import {
  configurableManifest,
  pluginConfigurationFixture,
} from "./support/plugin-configuration-fixture.js";
import {
  communityArchive,
  pluginSource,
  sourceFetcher,
} from "./support/plugin-installation-fixture.js";

const pluginId = "community-example";
const nextRef = "b".repeat(40);
const environments = ["dev", "prod"];

function archive(marker: string, version: string, failInProd = false) {
  const manifest = configurableManifest();
  manifest.version = version;
  const { capabilities } = manifest.extensions["ai.abot.runtime"];
  capabilities.community_secondary = capabilities.community_ping!;
  return communityArchive({
    manifest,
    code: `
      const helper = require("./helper.cjs");
      require("node:fs").appendFileSync(${JSON.stringify(marker)}, "${version} ");
      module.exports = (context) => {
        if (${failInProd} && context.runtimeId === "prod") {
          require("node:fs").appendFileSync(${JSON.stringify(marker)}, "failed-prod ");
          throw new Error("Second owner failed");
        }
        const ping = async () => ({
          ok: true, producedNewInformation: true,
          content: JSON.stringify({
            entry: "${version}", helper, query: context.config.query, state: context.stateDir,
            authorized: context.secrets.get("token") === "fixture-private-key"
          })
        });
        return { handlers: { community_ping: ping, community_secondary: ping } };
      };`,
    extra: {
      "repository-commit/src/helper.cjs": `module.exports = "${version}";`,
    },
  });
}

async function configuredInstallation() {
  const fixture = await pluginConfigurationFixture(false);
  const { rootDir, configPath } = fixture;
  const marker = join(rootDir, "module-loads.txt");
  const download = sourceFetcher(await archive(marker, "0.1.0"));
  const review = await inspectPluginPackage(rootDir, pluginSource, download);
  await installPluginPackage({
    rootDir,
    configPath,
    download,
    input: { source: review.source, digest: review.digest },
    saveSelection: (id, transaction) =>
      setRuntimePluginEnabled(
        fixture,
        { pluginId: id, enabled: true },
        transaction,
      ),
  });
  await fixture.save(
    { query: "custom search" },
    {
      token: { action: "set", value: "fixture-private-key" },
    },
  );
  await setRuntimePluginEnabled(fixture, {
    pluginId,
    capabilityId: "community_secondary",
    enabled: false,
  });
  return { ...fixture, marker };
}

type Fixture = Awaited<ReturnType<typeof configuredInstallation>>;

function load(f: Fixture, id: string) {
  const { plugins } = JSON.parse(readFileSync(f.configPath, "utf8"));
  return loadConfiguredRuntimePlugins({
    ...f.config,
    plugins,
    runtimeId: id,
    paths: { ...f.config.paths, runtimeDir: join(f.rootDir, ".runtime", id) },
  }).find((plugin) => plugin.id === pluginId)!;
}

async function verifyLoaded(
  f: Fixture,
  id: string,
  plugin: CompiledRuntimePlugin,
  version: string,
) {
  expect(plugin.version).toBe(version);
  expect(plugin.capabilities.map((tool) => tool.definition.name)).toEqual([
    "community_ping",
  ]);
  const result = await plugin.capabilities[0]!.execute({});
  expect(JSON.parse(result.content)).toEqual({
    entry: version,
    helper: version,
    query: "custom search",
    authorized: true,
    state: join(f.rootDir, ".runtime", id, "plugins", pluginId),
  });
}

// Use the real Apply and loader. Only the owner lifecycle and gateway are simulated.
function activation(f: Fixture) {
  const active = new Map<string, LocalRuntimeApplication>();
  const loaded = new Map<LocalRuntimeApplication, CompiledRuntimePlugin>();
  function owner(id: string) {
    const instance = {
      start: async () => {
        if (!loaded.has(instance)) loaded.set(instance, load(f, id));
      },
      stopIfIdle: async () => loaded.delete(instance),
      stop: async () => {
        loaded.delete(instance);
      },
      getOwnership: () => "owner",
      isOwnerIdle: () => true,
    } as unknown as LocalRuntimeApplication;
    return instance;
  }
  for (const id of environments) active.set(id, owner(id));
  return {
    async verify(version: string) {
      for (const id of environments) {
        const instance = active.get(id)!;
        await verifyLoaded(f, id, loaded.get(instance)!, version);
      }
    },
    async start() {
      for (const instance of active.values()) await instance.start();
    },
    applyConfiguration(
      revision: string,
      change: ConfigurationActivationPreparation,
    ) {
      return withConfigurationActivationSource(
        f.configPath,
        (preparation) =>
          applyRuntimeConfiguration({
            ...preparation,
            environments: active,
            defaultEnvironmentId: "dev",
            createEnvironment: owner,
            recreateEnvironment: owner,
            activateGateway: async () => ({ status: "ready" }),
          }),
        revision,
        f.rootDir,
        change,
      );
    },
  };
}

test.each([
  { outcome: "activates", failInProd: false, expected: "0.2.0" },
  {
    outcome: "restores both owners when the second rejects startup",
    failInProd: true,
    expected: "0.1.0",
  },
])(
  "community update $outcome and preserves configuration across reload",
  async ({ failInProd, expected }) => {
    const f = await configuredInstallation();
    const runtime = activation(f);
    await runtime.start();
    await runtime.verify("0.1.0");
    const settings = readPluginConfigurationStore(f.rootDir).raw;
    const selection = readFileSync(f.configPath, "utf8");
    const receipt = () =>
      JSON.parse(
        readFileSync(join(f.pluginRoot, ".abot-install.json"), "utf8"),
      );
    const original = receipt();
    const candidate = await archive(f.marker, "0.2.0", failInProd);
    const download: PluginSourceFetcher = async (source) => ({
      source: { ...source, ref: nextRef },
      archive: candidate,
    });
    const options = {
      rootDir: f.rootDir,
      configPath: f.configPath,
      download,
      applyConfiguration: runtime.applyConfiguration,
    };
    const review = await reviewPluginUpdate(options, {
      pluginId,
      ref: nextRef,
    });
    expect(review).toMatchObject({
      installedVersion: "0.1.0",
      version: "0.2.0",
      blockers: [],
    });
    expect(JSON.stringify(review)).not.toContain("fixture-private-key");
    expect(readFileSync(f.marker, "utf8")).toBe("0.1.0 ");
    const result = applyPluginUpdate(options, {
      pluginId,
      ref: review.source.ref,
      digest: review.digest,
      reviewId: review.reviewId,
      confirmed: true,
    });
    if (failInProd) {
      await expect(result).rejects.toThrow();
      expect(readFileSync(f.marker, "utf8")).toContain("failed-prod ");
      expect(receipt()).toEqual(original);
    } else {
      const updated = await result;
      expect(updated.activation.status).toBe("ready");
      expect(JSON.stringify(updated)).not.toContain("fixture-private-key");
      expect(receipt()).toMatchObject({
        source: review.source,
        digest: review.digest,
      });
    }
    expect(readFileSync(f.marker, "utf8")).toContain("0.2.0 ");
    await runtime.verify(expected);
    expect(readFileSync(f.configPath, "utf8")).toBe(selection);
    expect(readPluginConfigurationStore(f.rootDir).raw).toBe(settings);
    evictPluginModules(f.pluginRoot);
    for (const id of environments)
      await verifyLoaded(f, id, load(f, id), expected);
  },
);
