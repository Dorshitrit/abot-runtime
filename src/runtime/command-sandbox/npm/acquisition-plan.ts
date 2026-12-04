import {
  packageBinMetadata, packageNameFromInstallPath, packagePlatformMetadata, requireObject,
  requirePackageName, requireVersion, safeDependencyMetadata, type JsonObject,
} from "./package-inputs.js";

export const NPM_TARBALLS_DIRECTORY = ".abot-npm-tarballs";
export const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
const MAX_LOCK_BYTES = 4 * 1024 * 1024;
const MAX_PACKAGE_ENTRIES = 1500;

type NpmTarball = Readonly<{ registryUrl: string; digest: string; fileName: string }>;

function trustedRegistryOrigin(origin: string): string {
  const url = new URL(origin);
  if (url.protocol !== "https:" || (origin !== url.origin && origin !== url.origin + "/")) {
    throw new Error("sandbox_npm_registry_origin");
  }
  return url.origin;
}

function requireTarball(name: string, version: string, pkg: JsonObject, origin: string): NpmTarball {
  const baseName = name.split("/").at(-1)!;
  const registryUrl = origin + "/" + name + "/-/" + baseName + "-" + version + ".tgz";
  if (pkg.resolved !== registryUrl) throw new Error("sandbox_npm_tarball_source");
  if (typeof pkg.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(pkg.integrity)) {
    throw new Error("sandbox_npm_integrity_required");
  }
  const encoded = pkg.integrity.slice(7);
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new Error("sandbox_npm_integrity_required");
  const digest = bytes.toString("hex");
  return { registryUrl, digest, fileName: digest + ".tgz" };
}

function inertProjectManifest(root: JsonObject): JsonObject {
  if (Object.hasOwn(root, "resolved") || Object.hasOwn(root, "workspaces")) {
    throw new Error("sandbox_npm_dependency_source");
  }
  return {
    ...(Object.hasOwn(root, "name") ? { name: requirePackageName(root.name) } : {}),
    ...(Object.hasOwn(root, "version") ? { version: requireVersion(root.version) } : {}),
    ...safeDependencyMetadata(root),
    private: true,
  };
}

export function planNpmAcquisition(input: Uint8Array, registryOrigin = NPM_REGISTRY_ORIGIN) {
  if (input.byteLength > MAX_LOCK_BYTES) throw new Error("sandbox_npm_lock_size");
  const origin = trustedRegistryOrigin(registryOrigin);
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
  } catch {
    throw new Error("sandbox_npm_lock_invalid");
  }
  const lock = requireObject(decoded);
  if (lock.lockfileVersion !== 3 || Object.hasOwn(lock, "dependencies")) throw new Error("sandbox_npm_lock_version");
  const packages = requireObject(lock.packages);
  const entries = Object.entries(packages);
  if (entries.length > MAX_PACKAGE_ENTRIES + 1) throw new Error("sandbox_npm_package_limit");
  const manifest = inertProjectManifest(requireObject(packages[""]));
  const outputEntries: [string, JsonObject][] = [["", manifest]];
  const tarballs = new Map<string, NpmTarball>();
  const urlDigests = new Map<string, string>();
  for (const [path, value] of entries) {
    if (path === "") continue;
    const name = packageNameFromInstallPath(path);
    const pkg = requireObject(value);
    if (Object.hasOwn(pkg, "name") && pkg.name !== name) throw new Error("sandbox_npm_alias");
    const version = requireVersion(pkg.version);
    const tarball = requireTarball(name, version, pkg, origin);
    const priorDigest = urlDigests.get(tarball.registryUrl);
    if (priorDigest && priorDigest !== tarball.digest) throw new Error("sandbox_npm_integrity_conflict");
    tarballs.set(tarball.digest, tarball);
    urlDigests.set(tarball.registryUrl, tarball.digest);
    outputEntries.push([path, {
      ...safeDependencyMetadata(pkg), ...packagePlatformMetadata(pkg), ...packageBinMetadata(pkg, name),
      version, integrity: pkg.integrity, resolved: "file:" + NPM_TARBALLS_DIRECTORY + "/" + tarball.fileName,
    }]);
  }
  return {
    manifest,
    lockfile: { lockfileVersion: 3, requires: true, packages: Object.fromEntries(outputEntries) },
    tarballs: [...tarballs.values()],
  };
}
