import { attestation, inspectExistingWslHelper, installExistingWslPolicy, legacyWslIdentityPermissions, sha256, updateGuestHelper } from "./bootstrap.js";
import { beginHelperUpdate, hasVerifiedWslPolicy, persistVerifiedHelper, readPendingHelperUpdate, readVerifiedSandboxDigest, recordHelperReplacement } from "./helper-state.js";
import { verifyExistingWslDisk } from "./existing-installation.js";
import { installedLimaHelper, updateLimaHelper } from "./lima-helper-update.js";
import { finishVerifiedLimaSetup, pendingLimaSetup, rememberLimaFirstDisk } from "./lima-installation.js";
import { HostOperationError } from "./operation-diagnostics.js";
import { readIdentity } from "./ownership.js";
import { hostEnvironment, hostHome, limaHome, limaName, runHost } from "./process.js";
import { join } from "node:path";
import { wslShell, wslShellFor } from "./wsl.js";
import type { ReportPreparation } from "./preparation-progress.js";

export { readPendingHelperUpdate, readSandboxIdentityHint, readVerifiedSandboxDigest } from "./helper-state.js";
export { isExistingSandboxInstallation, startExistingSandbox } from "./existing-installation.js";
export { pendingLimaSetup } from "./lima-installation.js";

// The distributed helper before per-reply file outputs. It predates the host
// verification receipt. Only this exact legacy binary qualifies without one.
const legacyDigest = "27a2027915bb6f0c19e9b902818fd915ec5e2ca4a430356e937dda4af0857299";

/** Local display hint only. Never launches a process, authenticates a command,
 * marks an installation ready or writes to disk. */
export async function inspectSandboxHelperUpdate(identity: string, entry: Buffer): Promise<boolean> {
  const target = sha256(entry);
  if (await readPendingHelperUpdate(identity, true)) return true;
  const last = await readVerifiedSandboxDigest(identity, true);
  if (process.platform === "darwin") {
    // The template of an interrupted first boot is not an installed helper.
    if (await pendingLimaSetup(identity)) return false;
    const installed = await installedLimaHelper(identity);
    return installed.helper !== target || (installed.update?.target === target && installed.update.previous !== target && last !== target);
  }
  return last !== undefined && last !== target;
}

/** The caller re-attests this digest against the actual managed guest before
 * classifying a helper mismatch. This never executes an outdated helper. */
export async function previousSandboxHelperDigest(identity: string): Promise<string> {
  if (process.platform === "darwin") {
    const installed = await installedLimaHelper(identity);
    if (installed.update?.target === installed.helper && await readVerifiedSandboxDigest(identity, false) !== installed.helper)
      return installed.update.previous;
    return installed.helper;
  }
  return await readVerifiedSandboxDigest(identity, false) ?? legacyDigest;
}

export function beginSandboxHelperUpdate(identity: string, entry: Buffer): Promise<void> {
  return beginHelperUpdate(identity, sha256(entry));
}

export async function recordVerifiedSandboxHelper(identity: string, entry: Buffer): Promise<void> {
  if (process.platform === "darwin" && await pendingLimaSetup(identity))
    await rememberLimaFirstDisk(hostHome(), join(limaHome(), limaName), identity, true);
  await persistVerifiedHelper(identity, sha256(entry));
  if (process.platform === "darwin") await finishVerifiedLimaSetup(hostHome());
}

/** Explicit Prepare on an installed WSL guest only. A stale helper remains for the Update action. */
export async function prepareExistingWslPolicy(identity: string, entry: Buffer): Promise<"current" | "previous" | "incomplete"> {
  if (process.platform !== "win32" || await readIdentity() !== identity) throw new Error("guest_identity_invalid");
  await verifyExistingWslDisk(identity, false);
  const shell = await wslShell(identity);
  const nobody = wslShellFor("nobody");
  const inspect = (input: string) => runHost({...nobody, args: [...nobody.args, "/bin/sh", "-s"]},
    {input: Buffer.from(input), stage: "wsl_identity"}).then(value => value.trim());
  let installation: string;
  try { installation = await inspect(inspectExistingWslHelper(identity)); }
  catch (error) {
    if (!(error instanceof HostOperationError) || error.stage !== "wsl_identity" ||
        error.message !== "host_operation_failed" || error.exitCode !== 1) throw error;
    const allowIncomplete = !(await readVerifiedSandboxDigest(identity, false) ||
      await readPendingHelperUpdate(identity) || await hasVerifiedWslPolicy(identity));
    if (await inspect(legacyWslIdentityPermissions(identity, false, allowIncomplete)) !== "legacy") throw error;
    await verifyExistingWslDisk(identity, false);
    await wslShell(identity);
    const root = wslShellFor("root");
    await runHost({...root, args: [...root.args, "/bin/sh", "-s"]},
      {input: Buffer.from(legacyWslIdentityPermissions(identity, true, allowIncomplete)), stage: "wsl_identity"});
    installation = await inspect(inspectExistingWslHelper(identity));
  }
  if (installation === "incomplete") return "incomplete";
  if (installation !== "installed") throw new Error("guest_verification_failed");
  const verify = {...shell, args: [...shell.args, "/bin/sh", "-s"]};
  const attest = async (digest: string, order: true | "prepare-policy") => {
    const uid = (await runHost(verify, {input: Buffer.from(attestation(identity, digest, undefined, order)), stage: "guest_attestation"})).trim();
    if (!/^[1-9][0-9]{0,9}$/.test(uid)) throw new Error("guest_verification_failed");
  };
  const pending = await readPendingHelperUpdate(identity);
  const previous = await previousSandboxHelperDigest(identity);
  const target = sha256(entry);
  let mismatch: unknown = new Error("guest_verification_failed");
  for (const digest of new Set([target, pending?.replacing?.to, pending?.replacing?.from, previous])) {
    if (!digest) continue;
    try { await attest(digest, "prepare-policy"); return digest === target ? "current" : "previous"; }
    catch (error) {
      if (!(error instanceof HostOperationError) || error.stage !== "guest_attestation") throw error;
      if (error.osCode === "ABOT_ATTEST_HELPER") { mismatch = error; continue; }
      if (error.osCode !== "ABOT_ATTEST_BINFMT") throw error;
    }
    // This digest and every other prerequisite passed before the missing policy.
    // Recheck the private registration and account immediately before root access.
    await verifyExistingWslDisk(identity, false);
    await wslShell(identity);
    const root = wslShellFor("root");
    await runHost({...root, args: [...root.args, "/bin/sh", "-s"]},
      {input: Buffer.from(installExistingWslPolicy(identity, digest)), timeout: 120_000, stage: "guest_bootstrap"});
    await attest(digest, true);
    return digest === target ? "current" : "previous";
  }
  throw mismatch;
}

/** Run only under the setup lock after the caller excludes active commands. */
export async function updateSandboxHelper(identity: string, entry: Buffer, report?: ReportPreparation) {
  if (await readIdentity() !== identity) throw new Error("guest_identity_invalid");
  if (process.platform === "darwin" && await pendingLimaSetup(identity)) throw new Error("lima_setup_incomplete");
  await beginSandboxHelperUpdate(identity, entry);
  report?.("update");
  if (process.platform === "darwin") return updateLimaHelper(identity, entry);
  if (process.platform !== "linux" && process.platform !== "win32") throw new Error("sandbox_guest_platform_unsupported");
  const wsl = process.platform === "win32";
  const uid = wsl ? undefined : process.getuid?.();
  if (!wsl && !uid) throw new Error("linux_setup_unavailable");
  const baseline = await previousSandboxHelperDigest(identity);
  const pending = await readPendingHelperUpdate(identity);
  const target = sha256(entry);
  if (wsl) await verifyExistingWslDisk(identity, false);
  const shell = wsl ? await wslShell(identity) : undefined;
  const verify = shell ? {...shell, args: [...shell.args, "/bin/sh", "-s"]} :
    {file: "/bin/sh", args: ["-s"], env: hostEnvironment()};
  const attest = (digest: string) => runHost(verify, {input: Buffer.from(attestation(identity, digest, uid, wsl)), stage: "guest_attestation"});
  // An interrupted update may already have installed the new binary. The
  // caller will still run the full current-version isolation probe.
  try { await attest(target); return; }
  catch (error) {
    if (!(error instanceof HostOperationError) || error.stage !== "guest_attestation" || error.osCode !== "ABOT_ATTEST_HELPER") throw error;
  }
  let previous: string | undefined;
  let mismatch: unknown = new Error("guest_verification_failed");
  for (const digest of new Set([pending?.replacing?.to, pending?.replacing?.from, baseline])) {
    if (digest === undefined || digest === target) continue;
    try { await attest(digest); previous = digest; break; }
    catch (error) {
      if (!(error instanceof HostOperationError) || error.stage !== "guest_attestation" || error.osCode !== "ABOT_ATTEST_HELPER") throw error;
      mismatch = error;
    }
  }
  if (!previous) throw mismatch;
  // WSL registration and the protected account were checked before the
  // unprivileged attestation. Check them again immediately before root access.
  if (wsl) {
    await verifyExistingWslDisk(identity, false);
    await wslShell(identity);
  }
  const root = wsl ? wslShellFor("root") : undefined;
  const install = root ? {...root, args: [...root.args, "/bin/sh", "-s"]} :
    {file: "/usr/bin/pkexec", args: ["--disable-internal-agent", "/bin/sh", "-s"], env: hostEnvironment()};
  await recordHelperReplacement(identity, previous, target);
  await runHost(install, {input: Buffer.from(updateGuestHelper(identity, previous, entry, wsl ? "wsl" : uid!)),
    timeout: 120_000, stage: "guest_update"});
}
