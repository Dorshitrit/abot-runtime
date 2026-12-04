export type JsonObject = Record<string, unknown>;

export function requireObject(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("sandbox_npm_lock_invalid");
  }
  return value as JsonObject;
}

const componentPattern = /^[a-z0-9][a-z0-9._-]*$/u;
const reservedPath = /^(?:con|aux|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function isPackageComponent(value: string): boolean {
  return componentPattern.test(value) && !value.endsWith(".") &&
    value !== "node_modules" && !reservedPath.test(value);
}

export function requirePackageName(name: unknown): string {
  if (typeof name !== "string" || name.length > 214) throw new Error("sandbox_npm_package_name");
  const parts = name.split("/");
  if (parts.length === 1 && isPackageComponent(name)) return name;
  if (parts.length === 2 && parts[0].startsWith("@") &&
      isPackageComponent(parts[0].slice(1)) && isPackageComponent(parts[1])) return name;
  throw new Error("sandbox_npm_package_name");
}

export function packageNameFromInstallPath(path: string): string {
  if (path.length > 2048) throw new Error("sandbox_npm_install_path");
  const segments = path.split("/");
  let name = "";
  for (let index = 0; index < segments.length;) {
    if (segments[index++] !== "node_modules") throw new Error("sandbox_npm_install_path");
    const scopeOrName = segments[index++];
    if (!scopeOrName) throw new Error("sandbox_npm_install_path");
    name = requirePackageName(scopeOrName.startsWith("@")
      ? scopeOrName + "/" + (segments[index++] ?? "")
      : scopeOrName);
  }
  return name;
}

const exactVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/u;

export function requireVersion(value: unknown): string {
  if (typeof value !== "string" || value.length > 128 || !exactVersion.test(value)) {
    throw new Error("sandbox_npm_package_version");
  }
  return value;
}

// Registry tags and common semver ranges only. Reject file, URL, alias and hosted git specs.
function requireRegistrySpec(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) throw new Error("sandbox_npm_dependency_spec");
  if (value !== value.trim() || /\.(?:tgz|tar\.gz|tar)$/iu.test(value)) throw new Error("sandbox_npm_dependency_spec");
  if (/^[a-zA-Z][a-zA-Z0-9._-]*$/u.test(value)) return value;
  const range = value.trim();
  if (/^(?:[0-9vVxX*<>=^]|~\s*[vV0-9xX*])/u.test(range) &&
      /^[vV0-9a-zA-Z.*~^<>+=| -]+$/u.test(range)) return value;
  throw new Error("sandbox_npm_dependency_spec");
}

const dependencySets = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

export function safeDependencyMetadata(pkg: JsonObject): JsonObject {
  for (const field of ["link", "inBundle", "bundleDependencies", "bundledDependencies", "overrides"]) {
    if (Object.hasOwn(pkg, field)) throw new Error("sandbox_npm_dependency_source");
  }
  const result: JsonObject = {};
  for (const field of dependencySets) {
    if (!Object.hasOwn(pkg, field)) continue;
    result[field] = Object.fromEntries(Object.entries(requireObject(pkg[field])).map(([name, spec]) =>
      [requirePackageName(name), requireRegistrySpec(spec)]));
  }
  if (Object.hasOwn(pkg, "peerDependenciesMeta")) {
    result.peerDependenciesMeta = Object.fromEntries(Object.entries(requireObject(pkg.peerDependenciesMeta))
      .map(([name, meta]) => {
        const optional = requireObject(meta).optional;
        if (typeof optional !== "boolean") throw new Error("sandbox_npm_peer_metadata");
        return [requirePackageName(name), { optional }];
      }));
  }
  return result;
}

export function packagePlatformMetadata(pkg: JsonObject): JsonObject {
  // Published packages may describe workspaces from their source repository. Ignore these
  // inert relative globs, but refuse links or parent/absolute paths in their declarations.
  if (Object.hasOwn(pkg, "workspaces")) {
    const patterns = pkg.workspaces;
    if (!Array.isArray(patterns) || !patterns.every(pattern => typeof pattern === "string" &&
        pattern.length <= 256 && pattern.split("/").every(part => /^(?:\*{1,2}|[A-Za-z0-9_-]+)$/u.test(part)))) {
      throw new Error("sandbox_npm_dependency_source");
    }
  }
  const result: JsonObject = {};
  for (const field of ["os", "cpu", "libc"]) {
    if (!Object.hasOwn(pkg, field)) continue;
    const entries = pkg[field];
    if (!Array.isArray(entries) || entries.length > 64 ||
        !entries.every(entry => typeof entry === "string" && /^!?[a-z0-9_-]{1,64}$/u.test(entry))) {
      throw new Error("sandbox_npm_platform");
    }
    result[field] = entries;
  }
  for (const field of ["dev", "optional", "devOptional", "peer"]) {
    if (!Object.hasOwn(pkg, field)) continue;
    if (typeof pkg[field] !== "boolean") throw new Error("sandbox_npm_package_flags");
    result[field] = pkg[field];
  }
  return result;
}

export function packageBinMetadata(pkg: JsonObject, name: string): JsonObject {
  if (!Object.hasOwn(pkg, "bin")) return {};
  const entries = typeof pkg.bin === "string"
    ? { [name.split("/").at(-1)!]: pkg.bin }
    : requireObject(pkg.bin);
  const safeBins = Object.entries(entries).map(([bin, target]) => {
    if (!isPackageComponent(bin) || typeof target !== "string" || target.length > 1024) {
      throw new Error("sandbox_npm_bin_path");
    }
    const parts = target.replace(/^\.\//u, "").split("/");
    if (!parts.every(part => /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/u.test(part) &&
        !reservedPath.test(part) && !part.endsWith("."))) throw new Error("sandbox_npm_bin_path");
    return [bin, parts.join("/")];
  });
  return { bin: Object.fromEntries(safeBins) };
}
