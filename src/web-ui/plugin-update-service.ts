import { createHmac, randomBytes } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { ABOT_RUNTIME_EXTENSION } from "../plugin-contract/manifest.js";
import {
  parsePluginInstallSource,
  PluginInstallError,
} from "../plugin-contract/install-source.js";
import { readConfigFileSnapshot } from "../runtime/adapters/config-file-transaction.js";
import { withFileLock } from "../runtime/adapters/long-term-memory/file-lock.js";
import { inspectRuntimeConfigFileWithMeta } from "../runtime/config/loader.js";
import { isRecord } from "../runtime/config/utils.js";
import { discoverConfiguredRuntimePluginManifests } from "../runtime/plugins/configured-manifests.js";
import { readPluginConfigurationStore } from "../runtime/plugins/configuration-store.js";
import type { PluginSourceFetcher } from "../runtime/plugins/installation/github-download.js";
import { installedPluginPackage } from "../runtime/plugins/installation/installed-package.js";
import {
  preparePluginPackage,
  requireAvailablePluginIdentity,
} from "../runtime/plugins/installation/package.js";
import { verifyPluginTree } from "../runtime/plugins/installation/package-integrity.js";
import { pluginReplacement } from "../runtime/plugins/installation/replacement.js";
import { writeInstallationReceipt } from "../runtime/plugins/installation/service.js";
import { describePluginUpdate } from "../runtime/plugins/installation/update-review.js";
import type { ConfigurationActivationPreparation } from "./local-runtime/configuration-activation-source.js";
import type { RuntimeSetupActivation } from "./local-runtime/runtime-setup-input.js";
import {
  getRuntimePluginSnapshot,
  type PluginManagementOptions,
} from "./plugin-management-service.js";

export type ApplyPluginUpdate = (
  expectedRevision: string,
  change: ConfigurationActivationPreparation,
) => Promise<RuntimeSetupActivation>;

type UpdateOptions = PluginManagementOptions & {
  download?: PluginSourceFetcher;
  applyConfiguration?: ApplyPluginUpdate;
};
type Prepared = Awaited<ReturnType<typeof preparePluginPackage>>;

// Confirmation binds the reviewed source, installed files and configuration to this Web process.
const reviewKey = randomBytes(32);

function updateChanged(): never {
  throw new PluginInstallError(
    "plugin_review_changed",
    "The plugin or its configuration changed. Review the update again.",
    409,
  );
}

function readUpdateTarget(root: string, pluginId: string) {
  const plugin = discoverConfiguredRuntimePluginManifests(root).find(
    (entry) => entry.manifest.name === pluginId,
  );
  const installed = plugin && installedPluginPackage(root, plugin);
  if (!installed || !plugin)
    throw new PluginInstallError(
      "plugin_not_updatable",
      "Select a community plugin installed by this Runtime.",
      409,
    );
  return { ...installed, manifest: plugin.manifest };
}

function createReview(
  root: string,
  configRevision: string,
  installed: ReturnType<typeof readUpdateTarget>,
  candidate: Prepared,
) {
  const { source, digest, version, id: pluginId } = candidate.review;
  if (source.repository !== installed.receipt.source.repository)
    return updateChanged();
  if (source.path !== installed.receipt.source.path) return updateChanged();
  if (
    source.ref === installed.receipt.source.ref ||
    digest === installed.receipt.digest
  )
    throw new PluginInstallError(
      "plugin_already_current",
      "This revision contains the installed plugin.",
      409,
    );
  const store = readPluginConfigurationStore(root);
  const local = Object.hasOwn(store.plugins, pluginId)
    ? store.plugins[pluginId]
    : undefined;
  const details = describePluginUpdate(
    installed.manifest,
    candidate.manifest,
    local,
  );
  const reviewId = createHmac("sha256", reviewKey)
    .update(
      JSON.stringify([
        installed.identity,
        configRevision,
        store.revision,
        source,
        digest,
        details,
      ]),
    )
    .digest("hex");
  return {
    pluginId,
    installedVersion: installed.manifest.version ?? "",
    installedRef: installed.receipt.source.ref,
    version,
    source,
    digest,
    reviewId,
    ...details,
  };
}

type ReviewRequest = { pluginId: string; ref: string };
type Confirmation = ReviewRequest & { digest: string; reviewId: string };

function readUpdateRequest(input: unknown): ReviewRequest {
  if (
    !isRecord(input) ||
    typeof input.pluginId !== "string" ||
    typeof input.ref !== "string" ||
    !input.ref
  )
    throw new PluginInstallError(
      "invalid_plugin_update",
      "Choose a plugin and a specific revision.",
    );
  return { pluginId: input.pluginId, ref: input.ref };
}

function readConfirmation(input: unknown): Confirmation {
  const target = readUpdateRequest(input);
  if (
    !isRecord(input) ||
    input.confirmed !== true ||
    typeof input.digest !== "string" ||
    typeof input.reviewId !== "string" ||
    !/^[a-f0-9]{40}$/u.test(target.ref)
  )
    throw new PluginInstallError(
      "plugin_review_required",
      "Review and confirm the exact commit before updating.",
    );
  return { ...target, digest: input.digest, reviewId: input.reviewId };
}

async function withUpdateCandidate<T>(
  options: UpdateOptions,
  request: ReviewRequest,
  use: (context: {
    root: string;
    installed: ReturnType<typeof readUpdateTarget>;
    configRevision: string;
    candidate: Prepared;
    review: ReturnType<typeof createReview>;
  }) => Promise<T>,
) {
  const root = await realpath(options.rootDir);
  const configPath = inspectRuntimeConfigFileWithMeta(
    root,
    options.configPath,
  ).path;
  const config = await readConfigFileSnapshot(configPath);
  if (!config.exists)
    throw new PluginInstallError(
      "runtime_setup_required",
      "Complete Runtime setup before updating plugins.",
      409,
    );
  const installed = readUpdateTarget(root, request.pluginId);
  const source = parsePluginInstallSource({
    ...installed.receipt.source,
    ref: request.ref,
  });
  const candidate = await preparePluginPackage(
    root,
    source,
    options.download,
    request.pluginId,
  );
  try {
    if (
      /^[a-f0-9]{40}$/u.test(request.ref) &&
      request.ref !== candidate.review.source.ref
    )
      return updateChanged();
    const review = createReview(root, config.revision, installed, candidate);
    return await use({
      root,
      configRevision: config.revision,
      installed,
      candidate,
      review,
    });
  } finally {
    await rm(candidate.staging, { recursive: true, force: true });
  }
}

export function reviewPluginUpdate(options: UpdateOptions, input: unknown) {
  return withUpdateCandidate(
    options,
    readUpdateRequest(input),
    async ({ review }) => review,
  );
}

export async function applyPluginUpdate(
  options: UpdateOptions,
  input: unknown,
) {
  const confirmation = readConfirmation(input);
  const apply = options.applyConfiguration;
  if (!apply)
    throw new PluginInstallError(
      "plugin_update_unavailable",
      "This Runtime cannot apply plugin updates.",
      409,
    );
  options.requireMutationIdle?.();
  return withUpdateCandidate(
    options,
    confirmation,
    async ({ root, installed, configRevision, candidate, review }) => {
      if (
        review.digest !== confirmation.digest ||
        review.reviewId !== confirmation.reviewId
      )
        return updateChanged();
      if (review.blockers.length)
        throw new PluginInstallError(
          "plugin_update_blocked",
          review.blockers.join(" "),
          409,
        );
      await writeInstallationReceipt(candidate);
      return withFileLock(join(root, ".abot-plugin-installation"), async () => {
        options.requireMutationIdle?.();
        const change = pluginReplacement({
          rootDir: root,
          target: installed.path,
          staging: candidate.staging,
          verify() {
            // Apply holds the configuration and settings locks at this point.
            const current = readUpdateTarget(root, review.pluginId);
            const checked = createReview(
              root,
              configRevision,
              current,
              candidate,
            );
            if (checked.reviewId !== review.reviewId) return updateChanged();
            requireAvailablePluginIdentity(
              root,
              candidate.manifest.name,
              Object.keys(
                candidate.manifest.extensions[ABOT_RUNTIME_EXTENSION]
                  .capabilities,
              ),
              review.pluginId,
            );
            verifyPluginTree(current.path, current.receipt.digest);
            verifyPluginTree(candidate.staging, review.digest);
          },
        });
        let activated = false;
        try {
          const activation = await apply(configRevision, change);
          if (activation.status !== "ready")
            throw new PluginInstallError(
              "plugin_update_deferred",
              "The Runtime cannot apply this update now. Wait until it is idle and try again.",
              409,
            );
          activated = true;
          return { ...getRuntimePluginSnapshot(options), activation };
        } finally {
          await change.finish(activated);
        }
      });
    },
  );
}
