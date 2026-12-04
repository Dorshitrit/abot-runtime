function hasManagedMacPermissionRuntime(version) {
  if (!Number.isInteger(version)) return false;
  return version >= 6;
}

export function macCompanionPermissionPath(snapshot) {
  if (snapshot?.collectionSource?.mode === "native") return "";
  if (!snapshot?.paired) return "";
  if (snapshot.identity?.os !== "macos") return "";
  if (!hasManagedMacPermissionRuntime(snapshot.companion?.installedVersion))
    return "";
  const home = snapshot.identity.homeDir;
  const prefix =
    typeof home === "string" && home.startsWith("/")
      ? home.replace(/\/+$/u, "")
      : "~";
  return prefix + "/.abot/host-companion/runtime/node";
}
