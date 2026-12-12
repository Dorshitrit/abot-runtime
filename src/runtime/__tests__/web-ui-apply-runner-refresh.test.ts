import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { loadRuntimeConfig } from "../config.js";
import { createLocalRuntimeApplication } from "../local-application.js";
import { loadRuntimeModelCatalog } from "../model/model-catalog.js";
import { loadRequestRunnerConfig } from "../config/runner/loader.js";
import { RuntimeSetupRoutes } from "../../web-ui/local-runtime/runtime-setup-routes.js";
import { RuntimeSetupService } from "../../web-ui/local-runtime/runtime-setup-service.js";
import { setSetupPluginEnabled } from "../../web-ui/plugin-management-service.js";
import {
  getConfigDashboardSnapshot,
  saveConfigDashboardFile,
} from "../../web-ui/config-dashboard-backend.js";
import {
  applyBarrier,
  createApplyFixture,
  type ApplyFixture,
} from "./support/web-ui-apply-fixture.js";

vi.mock("../local-application.js", () => ({
  createLocalRuntimeApplication: vi.fn(),
}));
let fixture: ApplyFixture;
beforeEach(async () => {
  fixture = await createApplyFixture();
});
afterEach(async () => {
  await fixture.cleanup();
});

test("setup selections wait for Apply to finish, then a newer editable connection can save its selection", async () => {
  const setup = new RuntimeSetupService({
    rootDir: fixture.rootDir, getConfigPath: () => fixture.configPath,
    configure: path => fixture.registry.configure(path), activate: () => fixture.registry.applyConfiguration(),
  });
  const routes = new RuntimeSetupRoutes(setup);
  const revision = (await routes.status()).editableConnection!.revision;
  const config = await fixture.readConfig();
  const finalizing = applyBarrier(), resume = applyBarrier();
  const finalize = routes.finalize.bind(routes);
  vi.spyOn(routes, "finalize").mockImplementation(async selected => {
    finalizing.release();
    await resume.waiting;
    return finalize(selected);
  });
  const requireMutationIdle = () => fixture.registry.requirePluginMutationIdle(routes.isApplying, true);
  const select = (selected: string) => setSetupPluginEnabled({ ...fixture, requireMutationIdle },
    { pluginId: "json-inspector", enabled: false }, selected);
  const completion = routes.applyAndComplete(() => fixture.registry.applyConfiguration());
  let newer: string;
  try {
    await finalizing.waiting;
    expect((await routes.status()).editableConnection?.revision).toBe(revision);
    expect(() => fixture.registry.requirePluginMutationIdle()).not.toThrow();
    await expect(select(revision)).rejects.toMatchObject({ code: "plugin_runtime_busy" });
    expect((await fixture.readConfig()).plugins).toEqual(config.plugins);
    const edited = await setup.save({ provider: "ollama", model: "new-connection", deferActivation: true, connectionRevision: revision });
    newer = edited.setup.editableConnection!.revision;
  } finally {
    resume.release();
  }
  expect(await completion).toMatchObject({ status: "restart_required" });
  expect(newer).not.toBe(revision);
  await expect(select(newer)).resolves.toMatchObject({ restartRequired: true });
  expect((await fixture.readConfig()).plugins.disabledPluginIds).toContain("json-inspector");
});

async function saveRunner(profileId: string, timeoutMs = 12345) {
  const snapshot = await getConfigDashboardSnapshot(fixture);
  const current = snapshot.files.requestRunner!;
  const config = await fixture.readRunner();
  const previousDefault = config.models.defaults.profileId;
  config.models.defaults.profileId = profileId;
  for (const [step, target] of Object.entries(config.models.defaults.steps))
    if (target === previousDefault)
      config.models.defaults.steps[step] = profileId;
  config.stepDefaults.timeoutMs = timeoutMs;
  await saveConfigDashboardFile({
    ...fixture,
    kind: "requestRunner",
    config,
    expectedRevision: current.revision,
  });
}

test("Apply reloads saved runner defaults and timeouts without invalidating a different runner cache", async () => {
  await fixture.service.add({
    profileId: "later",
    providerId: "ollama",
    model: "later-model",
  });
  const unrelatedPath = join(
    dirname(fixture.runnerPath),
    "unrelated-runner.json",
  );
  await writeFile(unrelatedPath, await readFile(fixture.runnerPath, "utf8"));
  const unrelated = loadRequestRunnerConfig({ configPath: unrelatedPath });
  const previous = loadRequestRunnerConfig({ configPath: fixture.runnerPath });
  await saveRunner("later");
  fixture.activate.mockImplementation(async (configPath) => {
    loadRuntimeConfig({ rootDir: fixture.rootDir, configPath });
    return { status: "ready" };
  });
  await expect(fixture.registry.applyConfiguration()).resolves.toMatchObject({
    status: "ready",
  });
  expect(fixture.registry.modelCatalog("prod").defaultProfileId).toBe("later");
  const current = loadRequestRunnerConfig({ configPath: fixture.runnerPath });
  expect(current).not.toBe(previous);
  expect(current.steps["supervisor.decision"].timeoutMs).toBe(12345);
  expect(loadRequestRunnerConfig({ configPath: unrelatedPath })).toBe(
    unrelated,
  );
});

test("Apply validates newly saved model IDs against the newly saved runner references", async () => {
  const snapshot = await getConfigDashboardSnapshot(fixture);
  const model = snapshot.files.models.find(
    ({ id }) => id === "default",
  )!.config;
  const config = await fixture.readConfig();
  config.models.profiles = {
    replacement: { ...model, model: "replacement-model" },
  };
  await saveConfigDashboardFile({ ...fixture, kind: "runtime", config });
  await saveRunner("replacement");
  fixture.activate.mockImplementation(async (configPath) => {
    loadRuntimeConfig({ rootDir: fixture.rootDir, configPath });
    return { status: "ready" };
  });
  await expect(fixture.registry.applyConfiguration()).resolves.toMatchObject({
    status: "ready",
  });
  expect(fixture.registry.modelCatalog("prod").defaultProfileId).toBe(
    "replacement",
  );
  expect(fixture.owners[0]!.stopIfIdle).toHaveBeenCalledOnce();
});

test("Apply rejects invalid saved cross-references before stopping current owners", async () => {
  await saveRunner("unknown-profile");
  await expect(fixture.registry.applyConfiguration()).rejects.toThrow(
    "unknown model profile unknown-profile",
  );
  expect(fixture.owners[0]!.stopIfIdle).not.toHaveBeenCalled();
  expect(fixture.activate).not.toHaveBeenCalled();
  expect(fixture.registry.get("prod")).toBe(fixture.owners[0]);
  expect(fixture.registry.modelCatalog("prod").defaultProfileId).toBe(
    "default",
  );
});

test("a busy owner blocks Apply without refreshing its cached runner", async () => {
  const previous = loadRequestRunnerConfig({ configPath: fixture.runnerPath });
  vi.spyOn(fixture.owners[0]!, "isOwnerIdle").mockReturnValue(false);
  await saveRunner("unknown-profile");
  await expect(fixture.registry.applyConfiguration()).resolves.toMatchObject({
    status: "restart_required",
  });
  expect(loadRequestRunnerConfig({ configPath: fixture.runnerPath })).toBe(
    previous,
  );
  expect(fixture.owners[0]!.stopIfIdle).not.toHaveBeenCalled();
});

test.each(["throw", "pending"] as const)(
  "%s gateway activation restores the previous cached runner before old-owner startup",
  async (outcome) => {
    const previousConfig = fixture.owners[0]!.services.config;
    const previousRunner = loadRequestRunnerConfig({
      configPath: fixture.runnerPath,
    });
    await fixture.service.add({
      profileId: "later",
      providerId: "ollama",
      model: "later-model",
    });
    await saveRunner("later");
    const failure = new Error("gateway apply failed");
    fixture.activate.mockImplementation(async () => {
      if (outcome === "throw") throw failure;
      return {
        status: "restart_required",
        message: "Gateway is externally managed",
      };
    });
    const startedDefaults: string[] = [];
    const create = vi
      .mocked(createLocalRuntimeApplication)
      .getMockImplementation()!;
    vi.mocked(createLocalRuntimeApplication).mockImplementation(
      (config, options) => {
        const owner = create(config, options);
        if (config === previousConfig)
          vi.mocked(owner.start).mockImplementationOnce(async () => {
            startedDefaults.push(
              loadRuntimeModelCatalog(config!).defaultProfileId,
            );
          });
        return owner;
      },
    );
    const applying = fixture.registry.applyConfiguration();
    if (outcome === "throw") await expect(applying).rejects.toBe(failure);
    else
      await expect(applying).resolves.toMatchObject({
        status: "restart_required",
      });
    expect(startedDefaults).toEqual(["default"]);
    expect(loadRequestRunnerConfig({ configPath: fixture.runnerPath })).toBe(
      previousRunner,
    );
    expect(fixture.registry.modelCatalog("prod").defaultProfileId).toBe(
      "default",
    );
    expect((await fixture.readRunner()).models.defaults.profileId).toBe(
      "later",
    );
  },
);
