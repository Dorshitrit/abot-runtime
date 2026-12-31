import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { LocalRuntimeApplication } from "../local-application.js";
import type { LocalRuntimeIdleScope } from "../local-host/contracts.js";
import { LocalRuntimeOwnerActivity } from "../local-host/owner-activity.js";
import { applyRuntimeConfiguration } from "../../web-ui/local-runtime/configuration-activation.js";
import { setRuntimePluginEnabled } from "../../web-ui/plugin-management-service.js";
import { withConfigurationActivationSource } from "../../web-ui/local-runtime/configuration-activation-source.js";
import {
  applyPluginUpdate,
  reviewPluginUpdate,
  type ApplyPluginUpdate,
} from "../../web-ui/plugin-update-service.js";
import type { PluginSourceFetcher } from "../plugins/installation/github-download.js";
import { installedRemovalFixture } from "./support/plugin-removal-fixture.js";
import {
  communityArchive,
  communityManifest,
  pluginSource,
} from "./support/plugin-installation-fixture.js";

const target = { pluginId: "community-example", ref: "b".repeat(40) };
const nextManifest = () => ({ ...communityManifest(), version: "2.0.0" });

async function installed(manifest: unknown = nextManifest()) {
  const f = await installedRemovalFixture();
  const archive = await communityArchive({
    manifest,
    code: 'throw new Error("Do not execute at review")',
  });
  const download = vi.fn<PluginSourceFetcher>(async (source) => ({
    source: { ...source, ref: target.ref },
    archive,
  }));
  const applyConfiguration = vi.fn<ApplyPluginUpdate>((revision, change) =>
    withConfigurationActivationSource(
      f.configPath,
      async (prepare) => {
        prepare.prepareConfiguration();
        return { status: "ready" };
      },
      revision,
      f.rootDir,
      change,
    ),
  );
  const options = {
    rootDir: f.rootDir,
    configPath: f.configPath,
    download,
    applyConfiguration,
  };
  const receipt = () => readFile(join(f.path, ".abot-install.json"), "utf8");
  const original = await receipt();
  const review = async () => {
    const details = await reviewPluginUpdate(options, target);
    return {
      ...target,
      digest: details.digest,
      reviewId: details.reviewId,
      confirmed: true,
    };
  };
  return { f, options, receipt, original, review };
}

test("review and cancellation leave the installed pin and selection alone", async () => {
  const { f, options, receipt, original } = await installed();
  const before = await f.selection();
  const review = await reviewPluginUpdate(options, { ...target, ref: "v2" });
  expect(options.download).toHaveBeenCalledWith({ ...pluginSource, ref: "v2" });
  expect(review.source.ref).toBe(target.ref);
  expect(await receipt()).toBe(original);
  expect(await f.selection()).toEqual(before);
  expect(options.applyConfiguration).not.toHaveBeenCalled();
});

test("updating a disabled plugin preserves its disabled selection and changes the pin", async () => {
  const { f, options, review, receipt } = await installed();
  await setRuntimePluginEnabled(options, { ...f.input, enabled: false });
  const before = await f.selection();
  const result = await applyPluginUpdate(options, await review());
  expect(result.plugins.find((p) => p.id === target.pluginId)?.state).toBe(
    "disabled",
  );
  expect(JSON.parse(await receipt()).source.ref).toBe(target.ref);
  expect(await f.selection()).toEqual(before);
});

test.each([
  "changed bytes",
  "wrong digest",
  "forged review",
  "selection changed",
  "unconfirmed",
  "unpinned",
  "missing source",
] as const)("rejects %s before publishing", async (reason) => {
  const { f, options, review, receipt, original } = await installed();
  const input: Record<string, unknown> = await review();
  if (reason === "changed bytes")
    options.download.mockResolvedValueOnce({
      source: { ...pluginSource, ref: target.ref },
      archive: await communityArchive({ manifest: nextManifest() }),
    });
  if (reason === "wrong digest") input.digest = "e".repeat(64);
  if (reason === "forged review") input.reviewId = "f".repeat(64);
  if (reason === "unconfirmed") input.confirmed = false;
  if (reason === "unpinned") input.ref = "latest";
  if (reason === "selection changed")
    await setRuntimePluginEnabled(options, { ...f.input, enabled: false });
  if (reason === "missing source") input.pluginId = "missing";
  await expect(applyPluginUpdate(options, input)).rejects.toThrow();
  expect(await receipt()).toBe(original);
  expect(options.applyConfiguration).not.toHaveBeenCalled();
});

test("rejects an unrelated package or a capability belonging to another plugin", async () => {
  const { options, receipt, original } = await installed(
    communityManifest("other-plugin"),
  );
  await expect(reviewPluginUpdate(options, target)).rejects.toMatchObject({
    code: "plugin_update_identity",
  });
  const collision = communityManifest(target.pluginId, "local_search");
  options.download.mockResolvedValueOnce({
    archive: await communityArchive({ manifest: collision }),
    source: { ...pluginSource, ref: target.ref },
  });
  await expect(reviewPluginUpdate(options, target)).rejects.toMatchObject({
    code: "plugin_capability_conflict",
  });
  expect(await receipt()).toBe(original);
});

test("shows changes to permissions and new credentials, blocks missing secrets even on direct confirmation", async () => {
  const manifest = nextManifest();
  const extension = manifest.extensions["ai.abot.runtime"];
  const ping = extension.capabilities.community_ping.operations.ping;
  Object.assign(ping, { effect: "mutating", approval: "always" });
  Object.assign(extension, {
    secrets: {
      required_key: { env: "ABOT_TEST_614_REQUIRED_SECRET", required: true },
    },
  });
  const { options, review, receipt, original } = await installed(manifest);
  const result = await reviewPluginUpdate(options, target);
  expect(result.changes.join(" ")).toContain("community_ping.ping: approval request_policy → approval always");
  expect(result.changes.join(" ")).not.toContain("mutating");
  expect(result.blockers.join(" ")).toContain("required_key");
  await expect(
    applyPluginUpdate(options, await review()),
  ).rejects.toMatchObject({ code: "plugin_update_blocked" });
  expect(await receipt()).toBe(original);
  expect(options.applyConfiguration).not.toHaveBeenCalled();
});

test("does not overwrite local edits between review and replacement", async () => {
  const { f, options, review, receipt, original } = await installed();
  const input = await review();
  const file = join(f.path, "src/index.cjs");
  await writeFile(file, "local edit");
  await expect(applyPluginUpdate(options, input)).rejects.toMatchObject({
    code: "plugin_package_modified",
  });
  expect(await readFile(file, "utf8")).toBe("local edit");
  expect(await receipt()).toBe(original);
});

test("a busy owner and an aborted Apply each leave the original files installed", async () => {
  const { options, review, receipt, original } = await installed();
  const input = await review();
  const busy = () => {
    throw new Error("busy");
  };
  await expect(
    applyPluginUpdate({ ...options, requireMutationIdle: busy }, input),
  ).rejects.toThrow("busy");
  expect(options.applyConfiguration).not.toHaveBeenCalled();
  options.applyConfiguration.mockImplementationOnce(async (_, change) => {
    change.prepareConfiguration();
    return { status: "restart_required" };
  });
  await expect(applyPluginUpdate(options, input)).rejects.toMatchObject({
    code: "plugin_update_deferred",
  });
  expect(await receipt()).toBe(original);
});

test("does not stage a different repository or folder from the installed receipt", async () => {
  const { options, receipt, original } = await installed();
  const archive = await communityArchive({
    manifest: nextManifest(),
    subpath: "other",
  });
  options.download.mockResolvedValueOnce({
    archive,
    source: { ...pluginSource, ref: target.ref, path: "other" },
  });
  await expect(reviewPluginUpdate(options, target)).rejects.toMatchObject({
    code: "plugin_review_changed",
  });
  expect(await receipt()).toBe(original);
});

test.each(["initial", "gateway", "promoted", "stalled"] as const)(
  "a plugin replacement observes a %s poll without closing a busy owner",
  async (phase) => {
    const { f, options, receipt, original, review } = await installed();
    const input = await review();
    const activity = new LocalRuntimeOwnerActivity();
    let release!: () => void;
    const observed = new Promise<void>((resolve) => { release = resolve; });
    let finish!: () => void;
    const cleanup = new Promise<void>((resolve) => { finish = resolve; });
    const poll = () => activity.runPoll(async (beginWork) => {
      await observed;
      if (phase === "promoted") beginWork();
      if (phase === "promoted" || phase === "stalled") await cleanup;
    });
    let scan: Promise<void> | undefined;
    const stopIfIdle = vi.fn(async () => activity.isIdle());
    const current = {
      start: async () => {},
      getOwnership: () => "owner",
      isOwnerIdle(scope?: LocalRuntimeIdleScope) {
        const idle = activity.isIdle(scope);
        if (!idle) release();
        return idle;
      },
      stopIfIdle,
    } as unknown as LocalRuntimeApplication;
    const fresh = { start: vi.fn(async () => {}) } as unknown as LocalRuntimeApplication;
    const gateway = vi.fn(async () => ({ status: "ready" as const }));
    options.applyConfiguration.mockImplementation((revision, change) =>
      withConfigurationActivationSource(f.configPath, async (preparation) => {
        if (phase === "initial") scan = poll();
        return applyRuntimeConfiguration({
          ...preparation,
          environments: new Map([["dev", current]]),
          defaultEnvironmentId: "dev",
          createEnvironment: () => fresh,
          recreateEnvironment: () => current,
          checkGateway: async () => {
            if (phase !== "initial") scan = poll();
            return { status: "ready" };
          },
          activateGateway: gateway,
        });
      }, revision, f.rootDir, change),
    );
    const result = applyPluginUpdate(options, input);
    try {
      if (phase === "promoted" || phase === "stalled") {
        await expect(result).rejects.toMatchObject({ code: "plugin_update_deferred" });
        expect(stopIfIdle).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
        expect(await receipt()).toBe(original);
      } else {
        await expect(result).resolves.toMatchObject({ activation: { status: "ready" } });
        expect(stopIfIdle).toHaveBeenCalledOnce();
        expect(gateway).toHaveBeenCalledOnce();
        expect(JSON.parse(await receipt()).source.ref).toBe(target.ref);
      }
    } finally {
      release();
      finish();
      await scan;
    }
  },
);
