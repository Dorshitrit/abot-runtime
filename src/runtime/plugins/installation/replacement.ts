import { mkdtempSync, renameSync, rmdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { evictPluginModules } from "../module-cache.js";
import { PluginInstallError } from "../../../plugin-contract/install-source.js";

/** Runs in Apply's fenced section. The old package stays outside discovery until activation succeeds. */
export function pluginReplacement(options: {
  rootDir: string;
  target: string;
  staging: string;
  verify: () => void;
}) {
  const { rootDir, target, staging } = options;
  let backup: string | undefined;
  let previousMoved = false;
  let candidateMoved = false;

  function restoreConfiguration() {
    if (!backup || !previousMoved) return;
    evictPluginModules(target);
    if (candidateMoved) {
      renameSync(target, staging);
      candidateMoved = false;
    }
    renameSync(join(backup, "previous"), target);
    previousMoved = false;
  }

  function prepareConfiguration() {
    options.verify();
    backup = mkdtempSync(join(rootDir, ".abot-plugin-update-"));
    renameSync(target, join(backup, "previous"));
    previousMoved = true;
    evictPluginModules(target);
    renameSync(staging, target);
    candidateMoved = true;
  }

  return {
    prepareConfiguration,
    restoreConfiguration,
    async finish(activated: boolean) {
      // Preserve a recovery copy on disk if rollback itself could not finish.
      if (!activated) {
        restoreConfiguration();
        if (backup) rmdirSync(backup);
        return;
      }
      if (!candidateMoved || !backup)
        throw new PluginInstallError(
          "plugin_activation_missing",
          "The update was not applied.",
          409,
        );
      await rm(backup, { recursive: true, force: true });
    },
  };
}
