import { usesManagedWindowsSandbox } from "./wsl-runtime-provider.js";
import { callWindowsSandboxWorker } from "./wsl-runtime-control.js";
import { acquireWindowsSandboxCommand } from "./wsl-runtime-command.js";
import { randomUUID } from "node:crypto";
import { outsideWindowsCommandAccess } from "../../local-host/windows-command-access.js";
import { withSandboxSetupLock } from "./setup-lock.js";
import { scopedArgs } from "./systemd.js";
import { attestation, guestNodeArgs, packageGuest, sha256 } from "./bootstrap.js";
import { LinuxSetupRequirementError, prepareNativeLinuxSandbox } from "./linux-setup.js";
import { openWindowsGuestWarm, type WindowsWarmTarget, type WindowsWarmClient } from "./wsl-keep-warm.js";
import { limaShell, prepareLima } from "./lima.js";
import { readIdentity } from "./ownership.js";
import { hostEnvironment, hostHome, runHost, type HostInvocation } from "./process.js";
import { assertWindowsWslVersion, minimumSandboxWslVersion } from "./wsl-version.js";
import { prepareWsl, wslShell } from "./wsl.js";
import { describeHostOperationError, HostOperationError } from "./operation-diagnostics.js";
import { traceSandboxFailure } from "./command-diagnostics.js";
import { assertSandboxCommandsIdle, registerSandboxCommand } from "./command-activity.js";
import { beginSandboxHelperUpdate, inspectSandboxHelperUpdate, isExistingSandboxInstallation, previousSandboxHelperDigest,
  pendingLimaSetup, readPendingHelperUpdate, readSandboxIdentityHint, readVerifiedSandboxDigest, recordVerifiedSandboxHelper,
  prepareExistingWslPolicy, startExistingSandbox, updateSandboxHelper } from "./helper-update.js";
import { hasVerifiedWslPolicy, readHelperReceipt, recordVerifiedWslPolicy } from "./helper-state.js";
import { acquireForSandboxCommand } from "./command-maintenance.js";
import { sandboxAutoUpdateEnabled } from "./auto-update-preference.js";
import { preparationMessages, type ReportPreparation } from "./preparation-progress.js";

export type SandboxHostStatus = { platform: string; state: "ready" | "setup_required" | "unavailable"; message: string; wslInstallGuide?: true; windowsSandboxFromWsl?: true; updateAvailable?: true; busy?: true };
const messages: Record<string, string> = {
  wsl_windows_node_unavailable: "Choose Prepare sandbox to set up the Windows component for ABot’s private WSL 2 distribution.",
  wsl_windows_interop_unavailable: "ABot could not reach Windows from this WSL distribution. Restore Windows interoperability in the Runtime’s WSL distribution, then retry.",
  wsl_windows_worker_missing: "The installed ABot package is missing its Windows sandbox component. Restore this ABot version and retry.",
  sandbox_windows_worker_failed: "The Windows sandbox component did not complete the request. Check this computer again.",
  guest_image_unavailable: "ABot could not download a pinned sandbox release. Check network access and retry.",
  guest_image_invalid: "A sandbox download did not match its published digest. Preparation stopped.",
  wsl_update_required: "Update Windows Subsystem for Linux to the latest stable release from Microsoft, then choose Prepare sandbox again. WSL " +
    minimumSandboxWslVersion + " or later keeps the Windows connection available after the sandbox stops.",
  wsl2_required: "Install WSL 2 from Microsoft, restart Windows if prompted, then choose Prepare sandbox.",
  wsl_name_conflict: "A Windows distribution or directory already uses the ABot sandbox name. Resolve the conflict before preparing it again.",
  wsl_sandbox_disk_exists: "An earlier ABot sandbox disk already exists on this computer. Check its WSL registration in the private ABot sandbox folder before retrying. ABot kept the disk and stopped before creating another one.",
  lima_sandbox_disk_exists: "An earlier Lima sandbox was found in ABot’s private folder. Check the existing installation before retrying. ABot kept it and stopped before creating another VM.",
  lima_sandbox_disk_missing: "ABot could not find the disk for its previously installed Lima sandbox. Restore the existing disk before retrying setup.",
  lima_config_changed: "The managed Lima configuration could not be verified. Restore the ABot sandbox installation before retrying.",
  wsl_policy_required: "Choose Prepare sandbox to protect this computer’s Windows connection when ABot-Sandbox goes to sleep.",
  wsl_guest_stopped: "The ABot WSL 2 guest is stopped. Choose Prepare sandbox to bring it online.",
  lima_not_running: "The ABot Lima guest is stopped. Choose Prepare sandbox to bring it online.",
  lima_tools_untrusted: "ABot could not verify ownership and permissions of its private Lima executable. Check the managed installation before retrying.",
  guest_package_unavailable: "The installed ABot package is missing its command sandbox helper. Reinstall this ABot version.",
  sandbox_setup_busy: "Sandbox preparation is already running on this computer. Check readiness when it finishes.",
  sandbox_commands_active: "A sandbox command is running. Update the sandbox after it finishes.",
  sandbox_helper_update_required: "This Runtime needs a newer sandbox helper. Choose Update sandbox to update the existing installation.",
  sandbox_update_verification_pending: "The sandbox update still needs verification. Choose Update sandbox to finish.",
  lima_running_needs_repair: "The private Lima guest needs preparation. Stop it after its current work finishes, then retry.",
  lima_setup_incomplete: "The first sandbox setup has not finished. Choose Prepare sandbox to finish preparing the existing VM.",
  setup_failed: "Sandbox preparation did not finish. Check the operating system prompt, available disk space and network, then retry.",
  guest_identity_invalid: "ABot could not verify its sandbox installation. Commands are blocked.",
  host_storage_untrusted: "ABot could not verify its private sandbox storage. Check ownership and access permissions before retrying.",
  local_runtime_directory_not_private: "The sandbox directory must be private to your account. Check its ownership and access permissions before retrying.",
  guest_verification_failed: "The isolated guest, its resource limits or its installed helper could not be verified. Prepare the sandbox before running commands.",
};
const unsupported = () => !["linux", "darwin", "win32"].includes(process.platform) || !["x64", "arm64"].includes(process.arch);
const unavailable = (): SandboxHostStatus => ({ platform: process.platform, state: "unavailable", message: "The command sandbox requires a supported x64 or ARM64 Linux, macOS or Windows host." });
const ready = (): SandboxHostStatus => ({ platform: process.platform, state: "ready", message: "This computer is prepared for sandboxed terminal commands." });
function storageDiagnostic(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  switch ((error as NodeJS.ErrnoException).code) {
    case "EACCES": case "EPERM":
      return "ABot could not access its private sandbox storage. Check your account's access permissions before retrying.";
    case "EROFS":
      return "ABot's private sandbox storage is read-only. Make it writable and retry preparation.";
    case "ENOSPC": case "EDQUOT":
      return "There is insufficient disk space for the sandbox. Free disk space and retry preparation.";
    default: return undefined;
  }
}
function needsSetup(error: unknown, fallback?: string): SandboxHostStatus {
  const code = error instanceof Error ? error.message : "";
  const windowsFromWsl = usesManagedWindowsSandbox();
  const message = (error instanceof LinuxSetupRequirementError && error.message) ||
    describeHostOperationError(error) || (Object.hasOwn(messages, code) && messages[code]) ||
    storageDiagnostic(error) || (fallback && messages[fallback]) ||
    (windowsFromWsl && "Prepare a private ABot Linux distribution in WSL 2 on this computer.") || ({
    darwin: "Prepare a private Lima Linux VM on this Mac.",
    win32: "Prepare a private ABot Linux distribution in WSL 2 on this computer.",
    linux: "Prepare bubblewrap and bounded scratch storage on this Linux computer.",
  } as Record<string, string>)[process.platform];
  return { platform: process.platform, state: "setup_required", message, ...(windowsFromWsl ? {windowsSandboxFromWsl: true} : {}), ...(code === "wsl2_required" ? { wslInstallGuide: true } : {}),
    ...(["sandbox_helper_update_required", "sandbox_update_verification_pending"].includes(code) ? {updateAvailable: true} : {}),
    ...(["sandbox_setup_busy", "sandbox_commands_active"].includes(code) ? {busy: true} : {}) };
}

async function verifiedGuest({signal, checkReadiness, installation, saveVersion, allowPendingVerification, forCommand}: {
  signal?: AbortSignal; checkReadiness?: boolean; installation?: string; saveVersion?: boolean; allowPendingVerification?: boolean; forCommand?: boolean;
}): Promise<HostInvocation & {warmTarget?: WindowsWarmTarget; openWarm?: (signal: AbortSignal) => WindowsWarmClient | undefined}> {
  const identity = installation ?? await readIdentity();
  const entry = await packageGuest();
  const digest = sha256(entry);
  const firstSetup = process.platform === "darwin" && await pendingLimaSetup(identity);
  if (firstSetup && !checkReadiness) throw new Error("lima_setup_incomplete");
  const commandReceipt = forCommand && process.platform === "win32" ? await readHelperReceipt(identity, false) : undefined;
  const transaction = commandReceipt ? commandReceipt.pending : await readPendingHelperUpdate(identity);
  if (transaction && !(allowPendingVerification && checkReadiness && transaction.target === digest))
    throw new Error("sandbox_update_verification_pending");
  const nativeUid = process.platform === "linux" ? process.getuid?.() : undefined;
  if (process.platform === "linux" && !nativeUid) throw new LinuxSetupRequirementError("account");
  // Only command admission may cold-start a previously prepared Windows guest.
  if (commandReceipt?.wslBinfmtPolicy && commandReceipt.digest && commandReceipt.digest !== digest)
    throw new Error("sandbox_helper_update_required");
  const wake = commandReceipt?.wslBinfmtPolicy === 1 && commandReceipt.digest === digest;
  const shell: (HostInvocation & {registrationId?: string}) | undefined = nativeUid ? undefined : process.platform === "darwin" ? await limaShell(identity, signal) : await wslShell(identity, signal, !wake);
  const invoke = (args: string[]): HostInvocation => shell ? { ...shell, args: [...shell.args, ...args] } :
    { file: args[0], args: args.slice(1), env: hostEnvironment() };
  const attest = (expected: string) => runHost(invoke(["/bin/sh", "-s"]),
    { input: Buffer.from(attestation(identity, expected, nativeUid, process.platform === "win32")), signal, stage: "guest_attestation" });
  let observedUid: string;
  try { observedUid = (await attest(digest)).trim(); }
  catch (error) {
    if (error instanceof HostOperationError && error.osCode === "ABOT_ATTEST_BINFMT") throw new Error("wsl_policy_required");
    if (!(error instanceof HostOperationError) || error.stage !== "guest_attestation" || error.osCode !== "ABOT_ATTEST_HELPER") throw error;
    if (firstSetup) throw new Error("lima_setup_incomplete");
    const previous = await previousSandboxHelperDigest(identity);
    // Only a fully identified previous helper qualifies. Never execute its JS.
    if (previous !== digest && /^[1-9][0-9]{0,9}$/.test((await attest(previous).catch(() => "")).trim()))
      throw new Error("sandbox_helper_update_required");
    throw error;
  }
  if (!/^[1-9][0-9]{0,9}$/.test(observedUid) || (nativeUid && nativeUid !== Number(observedUid))) throw new Error("guest_verification_failed");
  const args = scopedArgs(Number(observedUid), guestNodeArgs);
  if (checkReadiness) {
    const output = await runHost(invoke([...args, "--ready"]), { signal, stage: "guest_readiness" });
    if (output.trim() !== "ready") throw new Error("guest_verification_failed");
    if (saveVersion || transaction || firstSetup) await recordVerifiedSandboxHelper(identity, entry);
  }
  const registration = shell?.registrationId;
  if (forCommand && process.platform === "win32" && registration) {
    const warmTarget = {registration, installation: sha256(identity + "\n"), uid: Number(observedUid)};
    return {...invoke(args), warmTarget, openWarm: signal => openWindowsGuestWarm(warmTarget, signal)};
  }
  return invoke(args);
}

async function acquireGuest(signal?: AbortSignal) {
  const identity = await readIdentity();
  const release = await registerSandboxCommand(hostHome(), {signal, canWait: () => sandboxAutoUpdateEnabled().catch(() => false)});
  try {
    signal?.throwIfAborted();
    return {...await verifiedGuest({signal, installation: identity, forCommand: true}), release};
  } catch (error) {
    await release();
    throw error;
  }
}

export async function getNativeManagedGuestInvocation(signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (unsupported()) throw new Error("sandbox_guest_platform_unsupported");
  return acquireForSandboxCommand(signal, {acquire: () => acquireGuest(signal), autoUpdateEnabled: sandboxAutoUpdateEnabled,
    maintain: async () => await outsideWindowsCommandAccess(() => runAutomaticSandboxMaintenance("command")) ?? needsSetup(new Error("sandbox_guest_unavailable"))});
}

export async function getManagedGuestInvocation(signal?: AbortSignal, requestId?: string) {
  signal?.throwIfAborted();
  if (unsupported()) throw new Error("sandbox_guest_platform_unsupported");
  const observed = preparation;
  try {
    if (usesManagedWindowsSandbox()) return await acquireWindowsSandboxCommand(signal);
    return await getNativeManagedGuestInvocation(signal);
  } catch (error) {
    signal?.throwIfAborted();
    await traceSandboxFailure("acquire", error, requestId, messages);
    if (error instanceof Error && error.message === "sandbox_setup_busy") throw error;
    if (preparation === observed && !pending && !latestCheck && !("status" in Object(error))) {
      recordPreparation({state: "checked", finishedAt: Date.now(), status: needsSetup(error)});
    }
    if (error instanceof Error && ["sandbox_helper_update_required", "sandbox_update_verification_pending"].includes(error.message)) throw error;
    throw new Error("sandbox_guest_unavailable");
  }
}

async function checkSandboxHost(publicCheck = false): Promise<SandboxHostStatus> {
  if (unsupported()) return unavailable();
  let release: (() => Promise<void>) | undefined;
  try {
    if (usesManagedWindowsSandbox()) return await callWindowsSandboxWorker("status");
    const installation = await readIdentity();
    if (publicCheck) release = await registerSandboxCommand(hostHome());
    try {
      await verifiedGuest({installation, checkReadiness: true, allowPendingVerification: publicCheck});
    } catch (error) {
      if (process.platform !== "win32" || !(error instanceof Error) || error.message !== "wsl_guest_stopped") throw error;
      const receipt = await readHelperReceipt(installation, false);
      if (!receipt.wslBinfmtPolicy) throw new Error("wsl_policy_required");
      if (receipt.pending) throw new Error("sandbox_update_verification_pending");
      if (!receipt.digest) throw error;
      if (receipt.digest !== sha256(await packageGuest())) throw new Error("sandbox_helper_update_required");
      return {...ready(), message: "This computer is prepared. ABot-Sandbox will wake when a terminal command runs."};
    }
    return ready();
  } finally { await release?.(); }
}

export type SandboxHostPreparation =
  | {state: "idle"; windowsSandboxFromWsl?: true}
  | {state: "preparing"; message: string; operation?: "update"}
  | {state: "finished"; status: SandboxHostStatus; finishedAt: number; operation?: "update"}
  | {state: "checked"; status: SandboxHostStatus; finishedAt: number};

export type SandboxObservation = {instanceId: string; revision: number};
const observationInstance = randomUUID();
const revisions = new WeakMap<object, number>();
let revision = 0;
let preparation: SandboxHostPreparation = {state: "idle"};
revisions.set(preparation, revision);
let display = preparation as SandboxHostPreparation;
let projection = "";

export function sandboxObservation(value: SandboxHostPreparation | SandboxHostStatus): SandboxObservation {
  return {instanceId: observationInstance, revision: revisions.get(value) ?? revision};
}

function transientStatus(status: SandboxHostStatus) {
  revisions.set(status, revision);
  return status;
}

function recordPreparation(next: SandboxHostPreparation, result?: SandboxHostStatus) {
  preparation = "status" in next ? {...next, status: {...next.status}} : {...next};
  projection = "";
  display = preparation;
  revisions.set(preparation, ++revision);
  if ("status" in preparation) revisions.set(preparation.status, revision);
  if (result) revisions.set(result, revision);
}

function projectPreparation(key: string, next: SandboxHostPreparation) {
  if (projection !== key) {
    projection = key;
    display = {...next};
    revisions.set(display, ++revision);
  }
  return display;
}
let pending: Promise<SandboxHostStatus> | undefined;
let latestCheck: Promise<SandboxHostStatus> | undefined;
let activeOperation: "setup" | "update" | undefined;
const reportPreparation: ReportPreparation = phase => {
  recordPreparation({state: "preparing", message: preparationMessages[phase],
    ...(activeOperation === "update" ? {operation: "update"} : {})});
};

/** Last explicit setup or readiness observation in this process. Reading it never probes the host. */
export function readSandboxPreparation(): SandboxHostPreparation {
  return preparation;
}

/** A local version hint survives a Runtime restart. Never open a guest to render Home or Plugins. */
async function hasRecordedUpdate() {
  if (unsupported()) return false;
  const identity = await readSandboxIdentityHint();
  return Boolean(identity && (await readPendingHelperUpdate(identity, true) || await inspectSandboxHelperUpdate(identity, await packageGuest())));
}

type PassiveRead = {base: SandboxHostPreparation; result: Promise<SandboxHostPreparation>};
let passiveRead: PassiveRead | undefined;
let lastWindowsRead: (PassiveRead & {until: number}) | undefined;
export function readPassiveSandboxPreparation(): Promise<SandboxHostPreparation> {
  const observed = preparation;
  if (observed.state === "preparing" || pending) return Promise.resolve(observed);
  if (passiveRead?.base === observed) return passiveRead.result;
  const windowsFromWsl = usesManagedWindowsSandbox() && !unsupported();
  if (windowsFromWsl && lastWindowsRead?.base === observed && Date.now() < lastWindowsRead.until) return lastWindowsRead.result;
  const result = projectRecordedInstallation(observed, windowsFromWsl).finally(() => {
    if (passiveRead?.result === result) passiveRead = undefined;
  });
  passiveRead = {base: observed, result};
  // Home and Settings share one passive receipt read. Explicit actions always query the Windows owner.
  if (windowsFromWsl) lastWindowsRead = {...passiveRead, until: Date.now() + 15_000};
  return result;
}

async function projectRecordedInstallation(observed: Exclude<SandboxHostPreparation, {state: "preparing"}>, windowsFromWsl: boolean): Promise<SandboxHostPreparation> {
  if (windowsFromWsl) {
    try {
      const hint = await callWindowsSandboxWorker("passive");
      if (observed !== preparation) return preparation;
      if (hint.state === "checked") return projectPreparation("windows:" + hint.status.message, hint);
      if (observed.state === "idle") return projectPreparation("windows-idle", {state: "idle", windowsSandboxFromWsl: true});
    } catch (error) {
      if (observed !== preparation) return preparation;
      if (observed.state === "idle") {
        const status = needsSetup(error);
        return projectPreparation("windows:" + status.message, {state: "checked", status, finishedAt: Date.now()});
      }
    }
    return projectPreparation("", observed);
  }
  let available = false, verifiedCurrent = false;
  try {
    available = await hasRecordedUpdate();
    if (process.platform === "win32") {
      const id = await readSandboxIdentityHint();
      if ((available || await readVerifiedSandboxDigest(id, true)) && !await hasVerifiedWslPolicy(id, true) && observed === preparation)
        return projectPreparation("wsl-policy", {state: "checked", finishedAt: Date.now(), status: needsSetup(new Error("wsl_policy_required"))});
    }
    if (!available && observed.state !== "idle" && observed.status.updateAvailable) {
      const identity = await readSandboxIdentityHint();
      verifiedCurrent = Boolean(identity && await readVerifiedSandboxDigest(identity, true) === sha256(await packageGuest()));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && observed === preparation) {
      const status = needsSetup(error);
      return projectPreparation("error:" + status.message, {state: "checked", finishedAt: Date.now(), status});
    }
  }
  if (observed !== preparation) return preparation;
  if (verifiedCurrent) return projectPreparation("verified", {state: "idle"});
  if (!available || (observed.state !== "idle" && observed.status.updateAvailable)) return projectPreparation("", observed);
  return projectPreparation("update", {state: "checked", finishedAt: Date.now(), status: needsSetup(new Error("sandbox_helper_update_required"))});
}

/** A live status request must not probe a guest while the local setup is changing it. */
export function describeSandboxHost(): Promise<SandboxHostStatus> {
  if (pending) return pending;
  const check: Promise<SandboxHostStatus> = checkSandboxHost(true).catch(error => needsSetup(error)).then(status => {
    if (latestCheck === check) {
      latestCheck = undefined;
      if (status.busy) return transientStatus(status);
      recordPreparation({state: "checked", status, finishedAt: Date.now()}, status);
      return status;
    }
    // A newer check or setup owns the display. Its caller and any older callers see the same outcome.
    if (pending) return pending;
    if (latestCheck) return latestCheck;
    return preparation.state === "finished" || preparation.state === "checked" ? preparation.status : transientStatus(status);
  });
  latestCheck = check;
  return check;
}

async function prepare(): Promise<SandboxHostStatus> {
  let missingPolicy = false;
  const current = await checkSandboxHost().catch(error => {
    missingPolicy = error instanceof Error && error.message === "wsl_policy_required";
    return needsSetup(error);
  });
  try {
    if (process.platform === "win32") {
      const identity = await readIdentity(true);
      const receipt = await readHelperReceipt(identity, false);
      if ((missingPolicy || !receipt.digest || !receipt.wslBinfmtPolicy) && await isExistingSandboxInstallation(identity, false)) {
        await assertSandboxCommandsIdle(hostHome());
        const entry = await packageGuest();
        reportPreparation("wsl_start");
        const installed = await prepareExistingWslPolicy(identity, entry);
        if (installed !== "incomplete") {
          await recordVerifiedWslPolicy(identity);
          if (receipt.pending) return needsSetup(new Error("sandbox_update_verification_pending"));
          if (installed === "previous") return needsSetup(new Error("sandbox_helper_update_required"));
          reportPreparation("verify");
          await verifiedGuest({checkReadiness: true, installation: identity, saveVersion: true});
          return ready();
        }
        if (receipt.digest || receipt.pending || receipt.wslBinfmtPolicy) throw new Error("guest_verification_failed");
      }
    }
    if (current.state === "ready" || current.updateAvailable) return current;
    if (await hasRecordedUpdate().catch(() => false)) return needsSetup(new Error("sandbox_helper_update_required"));
    const [identity, entry] = await Promise.all([readIdentity(true), packageGuest()]);
    if (await readPendingHelperUpdate(identity)) return needsSetup(new Error("sandbox_update_verification_pending"));
    await assertSandboxCommandsIdle(hostHome());
    if (process.platform === "linux") {
      await prepareNativeLinuxSandbox(identity, entry, reportPreparation);
    } else {
      if (process.platform === "darwin") await prepareLima(identity, entry, reportPreparation);
      else await prepareWsl(identity, entry, reportPreparation);
    }
    reportPreparation("verify");
    await verifiedGuest({checkReadiness: true, installation: identity, saveVersion: true});
    return ready();
  } catch (error) { return needsSetup(error, "setup_failed"); }
}

async function update(automatic?: "startup" | "command"): Promise<SandboxHostStatus> {
  const identity = await readIdentity();
  if (process.platform === "darwin" && await pendingLimaSetup(identity)) return needsSetup(new Error("lima_setup_incomplete"));
  if (process.platform === "win32" && !await hasVerifiedWslPolicy(identity)) return needsSetup(new Error("wsl_policy_required"));
  const entry = await packageGuest();
  const transaction = await readPendingHelperUpdate(identity);
  let updating = Boolean(transaction) || await inspectSandboxHelperUpdate(identity, entry);
  try {
    if (automatic && (!await sandboxAutoUpdateEnabled() || !await isExistingSandboxInstallation(identity, false)))
      return needsSetup(new Error("guest_verification_failed"));
    if (!updating) {
      try {
        await verifiedGuest({installation: identity, checkReadiness: true, saveVersion: Boolean(automatic)});
        return ready();
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if ((automatic && code === "lima_not_running") || (process.platform === "win32" && code === "wsl_guest_stopped")) {
          await assertSandboxCommandsIdle(hostHome());
          await startExistingSandbox(identity);
          // The previous build may have left an older helper in the sleeping guest.
          try { await verifiedGuest({installation: identity, checkReadiness: true, saveVersion: true}); return ready(); }
          catch (afterWake) {
            if (!needsSetup(afterWake).updateAvailable) throw afterWake;
          }
        } else if (!needsSetup(error).updateAvailable) throw error;
        updating = true;
      }
    }
    await assertSandboxCommandsIdle(hostHome());
    await beginSandboxHelperUpdate(identity, entry);
    reportPreparation("update");
    await updateSandboxHelper(identity, entry, reportPreparation);
    reportPreparation("verify");
    await verifiedGuest({checkReadiness: true, installation: identity, saveVersion: true, allowPendingVerification: true});
    return ready();
  } catch (error) {
    return {...needsSetup(error, "setup_failed"), ...(updating ? {updateAvailable: true} : {})};
  }
}

function startMaintenance(operation: "setup" | "update", automatic?: "startup" | "command"): Promise<SandboxHostStatus> {
  if (pending) return activeOperation === operation ? pending : Promise.resolve(transientStatus(needsSetup(new Error("sandbox_setup_busy"))));
  const previous = preparation;
  latestCheck = undefined;
  activeOperation = operation;
  reportPreparation("check");
  pending = Promise.resolve().then(async () => {
    if (unsupported()) return unavailable();
    if (usesManagedWindowsSandbox()) return callWindowsSandboxWorker(operation, reportPreparation);
    if (process.platform === "win32") await assertWindowsWslVersion();
    return withSandboxSetupLock(hostHome(), operation === "update" ? () => update(automatic) : prepare);
  })
    .catch(error => needsSetup(error, "setup_failed")).then(status => {
      recordPreparation(status.busy ? previous : {state: "finished", status, finishedAt: Date.now(),
        ...(operation === "update" ? {operation} : {})}, status);
      activeOperation = undefined;
      pending = undefined;
      return status;
    });
  return pending;
}

/** Only explicit local setup/update actions may invoke maintenance. */
export const setupSandboxHost = () => startMaintenance("setup");
export const updateSandboxHost = () => startMaintenance("update");

export async function runAutomaticSandboxMaintenance(trigger: "startup" | "command" = "startup"): Promise<SandboxHostStatus | undefined> {
  if (usesManagedWindowsSandbox() && !unsupported()) {
    if (pending) return activeOperation === "update" ? pending : needsSetup(new Error("sandbox_setup_busy"));
    // Native command admission already checks its installation and maintenance consent.
    if (trigger === "command") return;
    const observed = preparation;
    const status = await callWindowsSandboxWorker("auto").catch(() => undefined);
    if (status && !status.busy && observed === preparation && !pending && !latestCheck)
      recordPreparation({state: "finished", operation: "update", finishedAt: Date.now(), status}, status);
    return status;
  }
  if (!await sandboxAutoUpdateEnabled().catch(() => false)) return;
  const identity = await readIdentity();
  if (!await isExistingSandboxInstallation(identity, false)) return;
  if (pending) return activeOperation === "update" ? pending : needsSetup(new Error("sandbox_setup_busy"));
  if (trigger === "startup" && !await hasRecordedUpdate()) {
    // Lima's pinned template identifies its helper even before the first version receipt.
    if (process.platform === "darwin" || await readVerifiedSandboxDigest(identity, false)) return;
  }
  return startMaintenance("update", trigger);
}
