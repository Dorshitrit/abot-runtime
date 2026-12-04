import { lstat, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join, normalize } from "node:path";
import { assertPrivateRuntimeAccess } from "../../local-host/private-access.js";
import { hostHome } from "./process.js";
import { assertHostDirectory, exists, replacePrivateFile } from "./ownership.js";

export const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// A passive status read cannot run PowerShell to inspect Windows ACLs. Its
// receipt is only a display hint. Any operation trusting a previous digest
// verifies the ACLs independently and checks the existing binary in the guest.
export async function readHelperMetadata(path: string, max: number, passive: boolean): Promise<string> {
  const name = await lstat(path);
  if (!name.isFile() || name.size > max || normalize(await realpath(path)) !== normalize(path)) throw new Error("host_storage_untrusted");
  const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error("host_storage_untrusted");
    if (name.dev !== stat.dev || name.ino !== stat.ino) throw new Error("host_storage_untrusted");
    if (!passive || process.platform !== "win32") await assertPrivateRuntimeAccess(path, stat, "host_storage_untrusted");
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const {bytesRead} = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error("host_storage_untrusted");
    return bytes.toString("utf8", 0, length);
  } finally { await file.close(); }
}

export async function readSandboxIdentityHint(): Promise<string> {
  if (process.platform !== "win32") await assertHostDirectory(hostHome());
  const identity = await readHelperMetadata(join(hostHome(), "identity"), 64, true);
  if (!isDigest(identity)) throw new Error("guest_identity_invalid");
  return identity;
}

const receiptPath = () => join(hostHome(), "verified-helper.json");

type Pending = {target: string; replacing?: {from: string; to: string}};
type HelperState = {identity: string; digest?: string; pending?: Pending; wslBinfmtPolicy?: 1};

async function persist(state: HelperState): Promise<void> {
  await replacePrivateFile(receiptPath(), JSON.stringify(state));
  const file = await open(receiptPath(), "r+");
  try { await file.sync(); } finally { await file.close(); }
  // Windows doesn't support opening a directory for fsync through Node.
  if (process.platform !== "win32") {
    const directory = await open(hostHome(), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

export async function readHelperReceipt(identity: string, passive: boolean): Promise<HelperState> {
  if (!isDigest(identity)) throw new Error("guest_identity_invalid");
  if (!passive || process.platform !== "win32") await assertHostDirectory(hostHome());
  if (!await exists(receiptPath())) return {identity};
  const raw = await readHelperMetadata(receiptPath(), 1024, passive);
  let state: HelperState;
  try { state = JSON.parse(raw); } catch { throw new Error("host_storage_untrusted"); }
  const pending = state?.pending;
  if (state?.identity !== identity || (state.digest !== undefined && !isDigest(state.digest)) ||
      (state.wslBinfmtPolicy !== undefined && state.wslBinfmtPolicy !== 1) ||
      (pending === undefined && state.digest === undefined && !(process.platform === "win32" && state.wslBinfmtPolicy === 1)) ||
      (pending !== undefined && (!isDigest(pending?.target) || (pending.replacing !== undefined &&
        (!isDigest(pending.replacing?.from) || !isDigest(pending.replacing?.to)))))) throw new Error("host_storage_untrusted");
  return state;
}

/** Passive Windows reads are display hints only. Command admission uses the ACL-checked receipt. */
export async function hasVerifiedWslPolicy(identity: string, passive = false): Promise<boolean> {
  return process.platform === "win32" && (await readHelperReceipt(identity, passive)).wslBinfmtPolicy === 1;
}

/** Explicit setup holds the host lock and verifies the claimed guest before recording this policy.
 * Legacy installations can predate the first verified helper digest. */
export async function recordVerifiedWslPolicy(identity: string): Promise<void> {
  if (process.platform !== "win32") throw new Error("sandbox_guest_platform_unsupported");
  const state = await readHelperReceipt(identity, false);
  if (state.wslBinfmtPolicy !== 1) await persist({...state, wslBinfmtPolicy: 1});
}

export async function readPendingHelperUpdate(identity: string, passive = false): Promise<Pending | undefined> {
  return (await readHelperReceipt(identity, passive)).pending;
}

export async function readVerifiedSandboxDigest(identity: string, passive: boolean): Promise<string | undefined> {
  return (await readHelperReceipt(identity, passive)).digest;
}

/** Maintenance writers hold the same host setup lock as command admission.
 * Keep the last attempted physical replacement through a change of target:
 * after interruption the guest may still hold either end of that replacement. */
export async function beginHelperUpdate(identity: string, target: string): Promise<void> {
  if (!isDigest(target)) throw new Error("guest_identity_invalid");
  const state = await readHelperReceipt(identity, false);
  if (state.pending?.target === target) return;
  await persist({...state, pending: {...state.pending, target}});
}

export async function recordHelperReplacement(identity: string, from: string, to: string): Promise<void> {
  if (!isDigest(from) || !isDigest(to)) throw new Error("guest_identity_invalid");
  const state = await readHelperReceipt(identity, false);
  if (state.pending?.target !== to) throw new Error("sandbox_helper_update_required");
  await persist({...state, pending: {target: to, replacing: {from, to}}});
}

/** Called only after a verified installation and a full current-version readiness probe. */
export async function persistVerifiedHelper(identity: string, digest: string): Promise<void> {
  if (!isDigest(identity) || !isDigest(digest)) throw new Error("guest_identity_invalid");
  const state = await readHelperReceipt(identity, false);
  if (state.pending && state.pending.target !== digest) throw new Error("sandbox_helper_update_required");
  const wsl = process.platform === "win32";
  if (!state.pending && state.digest === digest && (!wsl || state.wslBinfmtPolicy === 1)) return;
  // Clearing the pending gate and committing the fully verified digest are
  // one atomic replacement; neither crash order can expose unverified bytes.
  await persist(wsl ? {identity, digest, wslBinfmtPolicy: 1} : {identity, digest});
}
