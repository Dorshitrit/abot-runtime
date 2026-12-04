import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath, readdir, rmdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { sha256 } from "./bootstrap.js";
import { isDigest, readHelperMetadata } from "./helper-state.js";
import { exists, replacePrivateFile } from "./ownership.js";
import { hostHome, limaHome, limaName } from "./process.js";

type ConfigReceipt = { identity: string; current: string; next?: string };
const conflict = () => new Error("lima_config_changed");
const reserved = new Set(["_config", "_cache", "_networks", "_templates", "_disks", "_images"]);
const diskMarkers = ["disk", "diffdisk", "basedisk", "lima.yaml"];
const looksLikeDisk = (name: string) => diskMarkers.includes(name) || /\.(?:img|raw|qcow2)$/i.test(name);

async function readClaim(path: string, identity: string) {
  if (!await exists(path)) return;
  const claim = JSON.parse(await readHelperMetadata(path, 512, true)) as {identity?: unknown; nonce?: unknown; disk?: unknown} | null;
  if (claim?.identity !== identity || typeof claim.nonce !== "string" || !/^[a-f0-9]{32}$/.test(claim.nonce)) throw conflict();
  if (claim.disk !== undefined && (typeof claim.disk !== "string" || !/^[0-9]+:[0-9]+$/.test(claim.disk))) throw conflict();
  return {identity, nonce: claim.nonce, disk: claim.disk as string | undefined};
}

export async function limaDiskIdentity(instance: string) {
  const disk = join(instance, "disk");
  let stat;
  try { stat = await lstat(disk, {bigint:true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() || !stat.size || stat.nlink !== 1n || Number(stat.uid) !== process.getuid?.() ||
      (stat.mode & 0o022n) !== 0n || await realpath(disk) !== disk) throw conflict();
  return {dev:stat.dev, ino:stat.ino};
}

async function hasUnverifiedLimaClaim(directory: string, instance: string, identity: string) {
  const claim = await readClaim(join(directory, "lima-create.json"), identity);
  if (!claim) return false;
  const receipt = join(directory, "verified-helper.json");
  if (await exists(receipt)) {
    const verified = JSON.parse(await readHelperMetadata(receipt, 1024, true));
    if (verified?.identity !== identity || !isDigest(verified.digest)) throw conflict();
    return false;
  }
  if (claim.disk) {
    const disk = await limaDiskIdentity(instance);
    if (!disk) throw new Error("lima_sandbox_disk_missing");
    if (claim.disk !== disk.dev + ":" + disk.ino) throw conflict();
  }
  const config = join(instance, "lima.yaml");
  const stamp = join(directory, "lima-config.json");
  // Ownership of an unstamped, interrupted create is reconciled by Prepare
  // only. There is no installation eligible for commands or an update yet.
  if (!await exists(stamp)) return true;
  await verifiedLimaConfig(stamp, config, identity);
  if (!(await readFile(config, "utf8")).includes(claim.nonce)) throw conflict();
  return true;
}

export const pendingLimaSetup = (identity: string) => hasUnverifiedLimaClaim(hostHome(), join(limaHome(), limaName), identity);

/** A failed Lima start may already have allocated the only disk for this claim. */
export async function rememberLimaFirstDisk(directory: string, instance: string, identity: string, required = false) {
  const path = join(directory, "lima-create.json");
  const claim = await readClaim(path, identity);
  if (!claim) return;
  const disk = await limaDiskIdentity(instance);
  if (!disk) {
    if (required || claim.disk) throw new Error("lima_sandbox_disk_missing");
    return;
  }
  const id = disk.dev + ":" + disk.ino;
  if (!claim.disk) await replacePrivateFile(path, JSON.stringify({...claim, disk:id}));
  else if (claim.disk !== id) throw conflict();
}

/** Check only ABot's private Lima root. An existing canonical disk can be reused.
 * Without one, never allocate alongside another instance or a detached disk. */
export async function assertLimaSetupStorage(directory: string, instance: string, identity: string) {
  if (await exists(instance) && await realpath(instance) !== instance) throw conflict();
  const stamped = await exists(join(directory, "lima-config.json"));
  if (await limaDiskIdentity(instance)) {
    if (!stamped && !await readClaim(join(directory, "lima-create.json"), identity)) throw new Error("lima_sandbox_disk_exists");
    if (stamped) await hasUnverifiedLimaClaim(directory, instance, identity);
    return;
  }
  const home = dirname(instance);
  if (await realpath(home) !== home) throw conflict();
  for (const item of await readdir(home, {withFileTypes:true})) {
    if (item.name === basename(instance)) continue;
    if (item.isDirectory() && reserved.has(item.name)) continue;
    if (item.isSymbolicLink() || (item.isFile() && looksLikeDisk(item.name)))
      throw new Error("lima_sandbox_disk_exists");
    if (!item.isDirectory()) continue;
    if ((await readdir(join(home, item.name))).some(looksLikeDisk)) throw new Error("lima_sandbox_disk_exists");
  }
  if (await exists(join(directory, "verified-helper.json"))) throw new Error("lima_sandbox_disk_missing");
  if (stamped && !await hasUnverifiedLimaClaim(directory, instance, identity)) throw new Error("lima_sandbox_disk_missing");
  if (!stamped && await exists(instance) && (await readdir(instance)).some(looksLikeDisk) &&
      !await readClaim(join(directory, "lima-create.json"), identity)) throw new Error("lima_sandbox_disk_exists");
}

export async function finishVerifiedLimaSetup(directory: string) {
  await rm(join(directory, "lima-create.json"), {force:true});
}

export async function verifiedLimaConfig(receiptPath: string, configPath: string, identity: string) {
  if (await realpath(configPath) !== configPath) throw conflict();
  const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as ConfigReceipt;
  const digest = sha256(await readFile(configPath));
  if (receipt.identity !== identity || (digest !== receipt.current && digest !== receipt.next)) throw conflict();
  return digest;
}

interface LimaInstallOperations {
  template(nonce: string): string;
  create(template: string): Promise<void>;
  state(): Promise<string>;
  stopUnverified?(): Promise<void>;
}

/** A pending first-create record is written before invoking Lima. Only a stopped
 * instance created from that exact private transaction may receive a new config. */
export async function prepareLimaConfig(directory: string, instance: string, identity: string, ops: LimaInstallOperations) {
  const stamp = join(directory, "lima-config.json"), intent = join(directory, "lima-create.json");
  const config = join(instance, "lima.yaml");
  let claim = await readClaim(intent, identity);
  if (await exists(stamp)) {
    const previous = await verifiedLimaConfig(stamp, config, identity);
    let state = await ops.state();
    if (state === "Running") {
      if (!ops.stopUnverified || !await hasUnverifiedLimaClaim(directory, instance, identity)) throw new Error("lima_running_needs_repair");
      const disk = await limaDiskIdentity(instance);
      if (!disk) throw new Error("lima_sandbox_disk_missing");
      await ops.stopUnverified();
      const after = await limaDiskIdentity(instance);
      if (after?.dev !== disk.dev || after.ino !== disk.ino || await verifiedLimaConfig(stamp, config, identity) !== previous) throw conflict();
      state = await ops.state();
    }
    if (state !== "Stopped") throw conflict();
    const template = ops.template(claim?.nonce ?? identity);
    const next = sha256(template);
    await replacePrivateFile(stamp, JSON.stringify({ identity, current: previous, next }));
    await replacePrivateFile(config, template);
    await replacePrivateFile(stamp, JSON.stringify({ identity, current: next }));
  } else {
    if (!claim) {
      if (await exists(instance)) throw conflict();
      claim = { identity, nonce: randomBytes(16).toString("hex"), disk: undefined };
      await replacePrivateFile(intent, JSON.stringify(claim));
    }
    const template = ops.template(claim.nonce);
    if (await exists(instance)) {
      if (await realpath(instance) !== instance) throw conflict();
      if (!(await readdir(instance)).length) await rmdir(instance);
    }
    if (!await exists(instance)) await ops.create(template);
    if (await realpath(config) !== config || !(await readFile(config, "utf8")).includes(claim.nonce) || await ops.state() !== "Stopped") throw conflict();
    // Replacing the full document before the first start removes any extra fields
    // from generated YAML and pins every authority-bearing option to this package.
    await replacePrivateFile(config, template);
    await replacePrivateFile(stamp, JSON.stringify({ identity, current: sha256(template) }));
  }
  await verifiedLimaConfig(stamp, config, identity);
}
