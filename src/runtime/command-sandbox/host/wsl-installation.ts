import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { exists, replacePrivateFile } from "./ownership.js";
import { readHelperMetadata } from "./helper-state.js";
import { assertNoWslImportDisk, verifyWslDisk } from "./wsl-storage.js";

const guid = /^\{[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\}$/i;
type Claim = { identity: string; nonce: string; image: string; registration?: string };
const receiptAt = (directory: string) => join(directory, "wsl-installation.json");
const location = (directory: string, claim: Claim) => join(directory, "wsl2-" + claim.nonce);
const conflict = () => new Error("wsl_name_conflict");

async function claimFrom(directory: string, identity: string, passive = false): Promise<Claim | undefined> {
  if (!await exists(receiptAt(directory))) return undefined;
  const file = receiptAt(directory);
  const claim = JSON.parse(await readHelperMetadata(file, 1024, passive)) as Claim;
  if (claim.identity !== identity || !/^[a-f0-9]{32}$/.test(claim.nonce) || !/^[a-f0-9]{64}$/.test(claim.image) ||
      (claim.registration !== undefined && !guid.test(claim.registration))) throw conflict();
  return claim;
}

export async function installedWsl(directory: string, identity: string, passive = false): Promise<{ path: string; id: string }> {
  const claim = await claimFrom(directory, identity, passive);
  let storage: {path: string; id: string} | undefined;
  if (claim?.registration) storage = { path: location(directory, claim), id: claim.registration };
  if (!claim && await exists(join(directory, "wsl-id"))) {
    const file = join(directory, "wsl-id");
    const id = await readHelperMetadata(file, 64, passive);
    if (guid.test(id)) storage = { path: join(directory, "wsl2"), id };
  }
  if (!storage) throw new Error("wsl_guest_missing");
  await verifyWslDisk(storage.path, passive);
  return storage;
}

interface WslInstallOperations {
  registration(path: string): Promise<string | undefined>;
  import(path: string): Promise<void>;
  verifyIdentity(path: string): Promise<void>;
}

/** Called under the host setup lock. A status check never completes a pending registration. */
export async function ensureImportedWsl(directory: string, identity: string, image: string, ops: WslInstallOperations) {
  let claim = await claimFrom(directory, identity);
  if (!claim && await exists(join(directory, "wsl-id"))) {
    const previous = await installedWsl(directory, identity);
    const observed = await ops.registration(previous.path);
    if (!observed) throw new Error("wsl_sandbox_disk_exists");
    if (observed !== previous.id) throw conflict();
    return;
  }
  if (!claim) {
    await assertNoWslImportDisk(directory);
    claim = { identity, nonce: randomBytes(16).toString("hex"), image };
    if (await ops.registration(location(directory, claim)) || await exists(location(directory, claim))) throw conflict();
    await replacePrivateFile(receiptAt(directory), JSON.stringify(claim));
  }
  const path = location(directory, claim);
  let observed = await ops.registration(path);
  if (claim.registration) {
    if (!observed) await assertNoWslImportDisk(directory);
    if (observed !== claim.registration) throw conflict();
    await verifyWslDisk(path);
    return;
  }
  if (claim.image !== image) throw conflict();
  if (!observed) {
    await assertNoWslImportDisk(directory);
    await ops.import(path);
    observed = await ops.registration(path);
  }
  if (!observed || !guid.test(observed)) throw conflict();
  await verifyWslDisk(path);
  // A matched private path alone does not authorize privileged bootstrap. The
  // first non-root guest operation must confirm the nonce-bound rootfs and WSL policy.
  await ops.verifyIdentity(path);
  if (await ops.registration(path) !== observed) throw conflict();
  await replacePrivateFile(receiptAt(directory), JSON.stringify({ ...claim, registration: observed }));
}
