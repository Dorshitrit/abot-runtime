import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NPM_TARBALLS_DIRECTORY, planNpmAcquisition } from "./acquisition-plan.js";
import { openNpmTarball, type NpmRegistryResponse, type OpenNpmTarball } from "./registry-transport.js";

const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const ACQUISITION_TIMEOUT_MS = 120_000;

function checkResponse(response: NpmRegistryResponse, limit: number): void {
  if (response.status !== 200) throw new Error("sandbox_npm_registry_response");
  if (response.contentEncoding && response.contentEncoding !== "identity") throw new Error("sandbox_npm_registry_encoding");
  if (response.length === undefined) return;
  if (!/^\d{1,12}$/u.test(response.length) || Number(response.length) > limit) {
    throw new Error("sandbox_npm_tarball_size");
  }
}

async function saveVerifiedTarball(input: {
  response: NpmRegistryResponse; destination: string; digest: string; limit: number; signal: AbortSignal;
}): Promise<number> {
  const { response, destination, digest, signal, limit } = input;
  checkResponse(response, limit);
  const partial = destination + ".part";
  const file = await open(partial, "wx", 0o600);
  const hash = createHash("sha512");
  let size = 0;
  try {
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      size += chunk.byteLength;
      if (size > limit) throw new Error("sandbox_npm_tarball_size");
      hash.update(chunk);
      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }
  signal.throwIfAborted();
  if (response.length !== undefined && size !== Number(response.length)) throw new Error("sandbox_npm_tarball_size");
  if (hash.digest("hex") !== digest) throw new Error("sandbox_npm_integrity_mismatch");
  await rename(partial, destination);
  return size;
}

/** Caller supplies the trusted staging parent and owns disposal after importing these three entries. */
export async function prepareSandboxNpmDependencies(lockfile: Uint8Array, options: {
  stagingParent: string; registryOrigin?: string; signal?: AbortSignal; openTarball?: OpenNpmTarball;
}) {
  const timeout = AbortSignal.timeout(ACQUISITION_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const plan = planNpmAcquisition(lockfile, options.registryOrigin);
  const directory = await mkdtemp(join(options.stagingParent, "sandbox-npm-"));
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const tarballsDirectory = join(directory, NPM_TARBALLS_DIRECTORY);
    await mkdir(tarballsDirectory, { mode: 0o700 });
    let total = 0;
    for (const tarball of plan.tarballs) {
      signal.throwIfAborted();
      const response = await (options.openTarball ?? openNpmTarball)(tarball.registryUrl, signal);
      try {
        total += await saveVerifiedTarball({
          response, destination: join(tarballsDirectory, tarball.fileName), digest: tarball.digest,
          limit: Math.min(MAX_TARBALL_BYTES, MAX_TOTAL_BYTES - total), signal,
        });
      } finally {
        response.close();
      }
    }
    const lockfilePath = join(directory, "package-lock.json");
    const manifestPath = join(directory, "package.json");
    await writeFile(lockfilePath, JSON.stringify(plan.lockfile), { flag: "wx", mode: 0o600 });
    await writeFile(manifestPath, JSON.stringify(plan.manifest), { flag: "wx", mode: 0o600 });
    signal.throwIfAborted();
    return { directory, lockfilePath, manifestPath, tarballsDirectory, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
