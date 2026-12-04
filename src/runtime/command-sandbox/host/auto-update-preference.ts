import { usesManagedWindowsSandbox } from "./wsl-runtime-provider.js";
import { callWindowsSandboxWorker } from "./wsl-runtime-control.js";
import { join } from "node:path";
import { readHelperMetadata, readSandboxIdentityHint } from "./helper-state.js";
import { isExistingSandboxInstallation } from "./helper-update.js";
import { readIdentity, replacePrivateFile } from "./ownership.js";
import { hostHome } from "./process.js";

const preferencePath = () => join(hostHome(), "auto-update.json");

/** A previous installation's preference cannot grant maintenance on its replacement. */
async function readPreference(identity: string, passive: boolean): Promise<boolean> {
  let raw: string;
  try { raw = await readHelperMetadata(preferencePath(), 512, passive); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const record = JSON.parse(raw);
  if (record?.identity !== identity) return false;
  if (typeof record.enabled !== "boolean") throw new Error("host_storage_untrusted");
  return record.enabled;
}

export async function readSandboxAutoUpdate() {
  if (usesManagedWindowsSandbox()) {
    try { return await callWindowsSandboxWorker("preference"); }
    catch (error) {
      if (error instanceof Error && error.message === "wsl_windows_node_unavailable") return {available: false, enabled: false};
      throw error;
    }
  }
  try {
    const identity = await readSandboxIdentityHint();
    if (await isExistingSandboxInstallation(identity, true))
      return {available: true, enabled: await readPreference(identity, true)};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return {available: false, enabled: false};
}

export async function sandboxAutoUpdateEnabled(): Promise<boolean> {
  if (usesManagedWindowsSandbox()) return (await readSandboxAutoUpdate()).enabled;
  return readPreference(await readIdentity(), false);
}

export async function setSandboxAutoUpdate(enabled: boolean): Promise<void> {
  if (usesManagedWindowsSandbox()) {
    await callWindowsSandboxWorker(enabled ? "enable" : "disable");
    if (enabled) (await import("./automatic-maintenance-scheduler.js")).scheduleSandboxAutoUpdate();
    return;
  }
  const identity = await readIdentity().catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("sandbox_auto_update_unavailable");
    throw error;
  });
  if (enabled && !await isExistingSandboxInstallation(identity, false)) throw new Error("sandbox_auto_update_unavailable");
  await replacePrivateFile(preferencePath(), JSON.stringify({identity, enabled}));
  if (enabled) {
    const {scheduleSandboxAutoUpdate} = await import("./automatic-maintenance-scheduler.js");
    scheduleSandboxAutoUpdate();
  }
}
