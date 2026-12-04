import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { guestMountPolicy } from "./guest-mounts.js";
import { sandboxSlice } from "./systemd.js";
import { guestPath } from "./process.js";
import { installWslBinfmtPolicy, verifyActiveWslBinfmtPolicy, verifyWslBinfmtPolicy } from "./wsl-binfmt.js";
import { wslAccountBeforeSystemd, wslAccountCreation, wslAccountPreflight, wslAccountReadOnlyCheck } from "./wsl-account.js";

declare const __ABOT_COMPANION_SANDBOX_GUEST__: string | undefined;

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const guestNodeArgs = ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LANG=C", "/usr/bin/node", guestPath];

export async function packageGuest(): Promise<Buffer> {
  // The production module sits one directory below the bundled entry.
  const entry = typeof __ABOT_COMPANION_SANDBOX_GUEST__ === "string"
    ? Buffer.from(__ABOT_COMPANION_SANDBOX_GUEST__, "base64") : await readFile(new URL("../guest.cjs", import.meta.url)).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || !import.meta.url.endsWith("/host/bootstrap.ts")) throw new Error("guest_package_unavailable");
        return readFile(new URL("../../../../dist/src/runtime/command-sandbox/guest.cjs", import.meta.url)).catch(() => { throw new Error("guest_package_unavailable"); });
      });
  if (entry.length === 0 || entry.length > 2 * 1024 * 1024) throw new Error("guest_package_unavailable");
  return entry;
}

export const wslConfiguration = [
  "[automount]", "enabled=false", "mountFsTab=false", "[interop]", "enabled=false", "appendWindowsPath=false",
  "[boot]", "systemd=true", "[user]", "default=abot", "",
].join("\n");

const wslMarker = "/etc/abot-sandbox-installation";
const wslConfigPath = "/etc/wsl.conf";
const wslIdentityPaths = wslConfigPath + " " + wslMarker;
const trustedWslDir = [
  'test ! -L "$dir"; test -d "$dir"; test -x "$dir"; test "$(stat -c %u "$dir")" = 0',
  'mode=$(stat -c %a "$dir"); test "$((0$mode & 022))" -eq 0',
].join("\n");
const wslIdentityFiles = [
  "for dir in / /etc; do", trustedWslDir, "done",
  "for file in " + wslIdentityPaths + "; do",
  ' test ! -L "$file"; test -f "$file"; test "$(stat -c %u:%g:%h "$file")" = 0:0:1',
  "done",
].join("\n");
const wslIdentityPermissions = [
  wslIdentityFiles, "test \"$(stat -c %a " + wslConfigPath + ")\" = 644",
  'case "$(stat -c %a ' + wslMarker + ')" in 444|644) ;; *) exit 1 ;; esac',
].join("\n");

const verifyWslConfiguration = "printf '%s  %s\\n' " + sha256(wslConfiguration) + " " + wslConfigPath + " | sha256sum -c - >/dev/null";
const verifyWslMarker = (identity: string) => "printf '%s  %s\\n' " + sha256(identity + "\n") + " " + wslMarker + " | sha256sum -c - >/dev/null";
function wslIdentity(identity: string): string[] {
  return [wslIdentityPermissions, verifyWslMarker(identity), verifyWslConfiguration];
}

/** Old NTFS-created archive entries arrived as 0666. Recreate only the known fixed input files in trusted /etc. */
export function legacyWslIdentityPermissions(identity: string, repair: boolean, allowIncomplete = true): string {
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("guest_identity_invalid");
  return prefix + ["(",
    wslIdentityFiles, verifyWslMarker(identity), verifyWslConfiguration,
    'configMode=$(stat -c %a ' + wslConfigPath + ')', 'markerMode=$(stat -c %a ' + wslMarker + ')',
    'case "$configMode" in 644|666) ;; *) exit 1 ;; esac',
    'case "$markerMode" in 444|644|666) ;; *) exit 1 ;; esac',
    'if [ "$configMode" != 666 ] && [ "$markerMode" != 666 ]; then', repair ? " exit 0" : " echo protected; exit 0", "fi",
    'test "$markerMode" != 644',
    guestMountPolicy(true), wslAccountReadOnlyCheck,
    "for dir in /usr /usr/local /usr/local/lib; do", trustedWslDir, "done",
    "dir=/usr/local/lib/abot-sandbox",
    'if [ -e "$dir" ] || [ -L "$dir" ]; then', trustedWslDir, "fi",
    'if [ "$markerMode" = 444 ]; then',
    ' test "$abot_account_present" = 1',
    " test ! -L " + guestPath + "; test -f " + guestPath,
    ' test "$(stat -c %u:%g:%h ' + guestPath + ')" = 0:0:1',
    ' mode=$(stat -c %a ' + guestPath + '); test "$((0$mode & 022))" -eq 0',
    "else",
    ...(allowIncomplete ? [" test ! -e " + guestPath + "; test ! -L " + guestPath] : [" exit 1"]), "fi",
    ...(repair ? [
      'test "$(id -u)" = 0',
      'tmp=$(mktemp -d /etc/.abot-wsl-identity.XXXXXXXX)', 'trap \'rm -rf -- "$tmp"\' EXIT',
      'printf \'%s\' \'' + wslConfiguration + '\' > "$tmp/config"',
      "printf '%s\\n' " + identity + ' > "$tmp/marker"',
      'chown 0:0 "$tmp/config" "$tmp/marker"; chmod 0644 "$tmp/config" "$tmp/marker"',
      // All original entries are checked before either atomic replacement.
      wslIdentityFiles, verifyWslMarker(identity), verifyWslConfiguration,
      'test "$(stat -c %a ' + wslConfigPath + ')" = "$configMode"',
      'test "$(stat -c %a ' + wslMarker + ')" = "$markerMode"',
      'if [ "$configMode" = 666 ]; then mv -fT "$tmp/config" ' + wslConfigPath + "; fi",
      'if [ "$markerMode" = 666 ]; then mv -fT "$tmp/marker" ' + wslMarker + "; fi",
      ...wslIdentity(identity),
    ] : ["echo legacy"]),
    ")",
  ].join("\n") + "\n";
}

const prefix = "set -eu\nexport PATH=/usr/sbin:/usr/bin:/sbin:/bin\numask 022\n";
const limits = "size=512m,nr_inodes=32768,nodev,nosuid,mode=0755";

function installHelper(entry: Buffer): string[] {
  if (!entry.length || entry.length > 2 * 1024 * 1024) throw new Error("guest_package_unavailable");
  return [
    "base64 -d > \"$tmp/guest\" <<'ABOT_GUEST'", ...entry.toString("base64").match(/.{1,76}/g)!, "ABOT_GUEST",
    "printf '%s  %s\\n' " + sha256(entry) + " \"$tmp/guest\" | sha256sum -c - >/dev/null",
    'chmod 0444 "$tmp/guest"; mv -fT "$tmp/guest" ' + guestPath,
  ];
}

/** Replace just the existing root-owned helper. A changed installation or
 * unknown binary must never be converted into a trusted installation. */
export function updateGuestHelper(identity: string, previous: string, entry: Buffer, kind: "lima" | "wsl" | number): string {
  if (![identity, previous].every(value => /^[0-9a-f]{64}$/.test(value))) throw new Error("guest_identity_invalid");
  if (typeof kind === "number" && (!Number.isSafeInteger(kind) || kind < 1)) throw new Error("sandbox_uid_invalid");
  const marker = typeof kind === "number" ? "/usr/local/lib/abot-sandbox/installation-" + kind : "/etc/abot-sandbox-installation";
  return prefix + [
    'test "$(id -u)" = 0',
    "for p in /etc /usr /usr/local /usr/local/lib /usr/local/lib/abot-sandbox " + marker + " " + guestPath + "; do",
    '  test ! -L "$p"; test "$(stat -c %u "$p")" = 0; test -z "$(find "$p" -maxdepth 0 -perm /022 -print)"',
    "done",
    "test -f " + marker + "; test -f " + guestPath,
    ...(kind === "wsl" ? wslIdentity(identity) : ['test "$(cat ' + marker + ')" = ' + identity]),
    ...(typeof kind === "number" ? [] : [guestMountPolicy(kind === "wsl")]),
    'actual=$(sha256sum ' + guestPath + ')',
    'case "$actual" in "' + sha256(entry) + '  ' + guestPath + '") exit 0;; "' + previous + '  ' + guestPath + '") :;; *) exit 1;; esac',
    "tmp=$(mktemp -d /usr/local/lib/abot-sandbox/.update.XXXXXXXX)",
    "trap 'rm -rf \"$tmp\"' EXIT",
    ...installHelper(entry),
  ].join("\n") + "\n";
}

export function scratchScript(uid: string): string {
  if (!/^[1-9][0-9]{0,9}$/.test(uid) && uid !== "$(id -u abot)") throw new Error("sandbox_uid_invalid");
  return prefix + [
    "uid=" + uid,
    'test "$uid" -gt 0',
    'root=/run/abot-sandbox',
    'test ! -L "$root"',
    'if ! test -d "$root"; then mkdir -m 0755 "$root"; fi',
    'test "$(stat -c %u:%a "$root")" = 0:755',
    'if ! mountpoint -q "$root"; then',
    '  test -z "$(ls -A "$root")"',
    '  mount -t tmpfs -o ' + limits + ' abot-sandbox "$root"',
    'fi',
    'test "$(findmnt -n -o FSTYPE,SOURCE --mountpoint "$root" | xargs)" = "tmpfs abot-sandbox"',
    'dir="$root/$uid"',
    'test ! -L "$dir"',
    'if ! test -d "$dir"; then mkdir -m 0700 "$dir"; chown "$uid" "$dir"; fi',
    'test "$(stat -c %u:%a "$dir")" = "$uid:700"',
  ].join("\n") + "\n";
}

/** Fixed Ubuntu/Debian bootstrap supplied only by the local Setup action. */
export function bootstrapGuest(identity: string, entry: Buffer, kind: "lima" | "wsl" | number): string {
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("guest_identity_invalid");
  const native = typeof kind === "number";
  if (native && (!Number.isSafeInteger(kind) || kind < 1)) throw new Error("sandbox_uid_invalid");
  const uid = native ? String(kind) : "$(id -u abot)";
  const root = "/usr/local/lib/abot-sandbox";
  const marker = native ? root + "/installation-" + kind : "/etc/abot-sandbox-installation";
  return prefix + [
    "export DEBIAN_FRONTEND=noninteractive",
    ...(kind === "wsl" ? ['test "$(id -u)" = 0', legacyWslIdentityPermissions(identity, true), ...wslIdentity(identity)] : []),
    ...(native ? [] : [guestMountPolicy(kind === "wsl")]),
    "test -d /run/systemd/system && test -f /sys/fs/cgroup/cgroup.controllers",
    ...(kind === "wsl" ? [wslAccountPreflight(identity), installWslBinfmtPolicy] : []),
    "apt-get update -qq",
    "apt-get install -y --no-install-recommends bubblewrap nodejs npm util-linux dbus-user-session",
    ...(kind === "wsl" ? [wslAccountCreation] : []),
    ...(kind === "lima" ? ["id abot >/dev/null 2>&1 || useradd --create-home --shell /bin/bash abot"] : []),
    "uid=" + uid, 'test "$uid" -gt 0',
    // Linux package defaults may make /usr/local/lib writable by staff. A verified root-owned
    // directory tree is required before installing an executable that will be trusted.
    "for p in /usr /usr/local /usr/local/lib /etc /etc/systemd /etc/systemd/system /etc/systemd/user; do",
    ' test -d "$p"; test ! -L "$p"; test "$(stat -c %u "$p")" = 0; test -z "$(find "$p" -maxdepth 0 -perm /022 -print)"',
    "done",
    "test ! -L " + root, "install -d -m 0755 -o root -g root " + root,
    "tmp=$(mktemp -d " + root + "/.setup.XXXXXXXX)",
    "trap 'rm -rf \"$tmp\"' EXIT",
    "cat > \"$tmp/scratch\" <<'ABOT_SCRATCH'",
    "#!/bin/sh", scratchScript(uid), "ABOT_SCRATCH",
    'chmod 0555 "$tmp/scratch"; mv -fT "$tmp/scratch" ' + root + '/scratch-"$uid"',
    'cat > "$tmp/unit" <<ABOT_UNIT',
    "[Unit]", "Description=Private ABot sandbox scratch", "After=local-fs.target",
    "[Service]", "Type=oneshot", "RemainAfterExit=yes", "ExecStart=" + root + "/scratch-$uid",
    "[Install]", "WantedBy=multi-user.target", "ABOT_UNIT",
    'chmod 0644 "$tmp/unit"; mv -fT "$tmp/unit" "/etc/systemd/system/abot-sandbox-scratch-$uid.service"',
    'cat > "$tmp/slice" <<\'ABOT_SLICE\'', sandboxSlice.trimEnd(), "ABOT_SLICE",
    'chmod 0644 "$tmp/slice"; mv -fT "$tmp/slice" /etc/systemd/user/abot-sandbox.slice',
    ...(kind === "wsl" ? [wslAccountBeforeSystemd] : []),
    "systemctl daemon-reload",
    ...(kind === "wsl" ? [verifyActiveWslBinfmtPolicy] : []),
    'systemctl enable --now "abot-sandbox-scratch-$uid.service"',
    root + '/scratch-"$uid"',
    ...(native ? [] : ['loginctl enable-linger abot']),
    'systemctl start "user@$uid.service"',
    'user=$(getent passwd "$uid" | cut -d: -f1); test -n "$user"',
    'runuser -u "$user" -- /usr/bin/env -i PATH=/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" /usr/bin/systemctl --user daemon-reload',
    "printf '%s\\n' " + identity + ' > "$tmp/identity"',
    'chmod 0444 "$tmp/identity"; mv -fT "$tmp/identity" ' + marker,
    ...installHelper(entry),
  ].join("\n") + "\n";
}

/** Import leaves its marker at 0644. A completed setup seals it to 0444 just before installing the helper. */
export function inspectExistingWslHelper(identity: string): string {
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("guest_identity_invalid");
  return prefix + [
    ...wslIdentity(identity), guestMountPolicy(true),
    'set -- /usr /usr/local /usr/local/lib',
    'if [ -e /usr/local/lib/abot-sandbox ] || [ -L /usr/local/lib/abot-sandbox ]; then set -- "$@" /usr/local/lib/abot-sandbox; fi',
    'for dir do',
    ' test ! -L "$dir"; test -d "$dir"; test -x "$dir"; test "$(stat -c %u "$dir")" = 0',
    ' mode=$(stat -c %a "$dir"); test "$((0$mode & 022))" -eq 0',
    'done',
    "if [ -e " + guestPath + " ] || [ -L " + guestPath + " ]; then",
    " test ! -L " + guestPath + "; test -f " + guestPath,
    " echo installed",
    "else",
    ' test "$(stat -c %a:%h /etc/abot-sandbox-installation)" = 644:1',
    " echo incomplete",
    "fi",
  ].join("\n");
}

/** Policy-only migration. Recheck the installation before writing even after an unprivileged attestation. */
export function installExistingWslPolicy(identity: string, digest: string): string {
  if (![identity, digest].every(value => /^[a-f0-9]{64}$/.test(value))) throw new Error("guest_identity_invalid");
  return prefix + [
    'test "$(id -u)" = 0', ...wslIdentity(identity), guestMountPolicy(true), wslAccountReadOnlyCheck,
    'test "$abot_account_present" = 1',
    "printf '%s  %s\\n' " + digest + " " + guestPath + " | sha256sum -c - >/dev/null",
    installWslBinfmtPolicy,
  ].join("\n");
}

/** Verify identity and root ownership before invoking any installed guest JS. */
export function attestation(identity: string, digest: string, nativeUid?: number, wsl: boolean | "prepare-policy" = false): string {
  if (![identity, digest].every(value => /^[a-f0-9]{64}$/.test(value))) throw new Error("guest_identity_invalid");
  if (nativeUid !== undefined && (!Number.isSafeInteger(nativeUid) || nativeUid < 1)) throw new Error("sandbox_uid_invalid");
  const marker = nativeUid ? "/usr/local/lib/abot-sandbox/installation-" + nativeUid : "/etc/abot-sandbox-installation";
  const policy = ["check=BINFMT", verifyWslBinfmtPolicy];
  return prefix + [
    // Preserve the shell's exit status and keep diagnostics off the UID output channel.
    "check=ACCOUNT",
    `trap 'status=$?; if [ "$status" -ne 0 ]; then printf "ABOT_ATTEST_%s\\n" "$check" >&2; fi; exit "$status"' 0`,
    "uid=$(id -u)", 'test "$uid" -gt 0',
    nativeUid ? 'test "$uid" = ' + nativeUid : 'test "$(id -un)" = abot',
    ...(wsl ? ["check=PERMISSIONS", wslIdentityPermissions] : []),
    "check=IDENTITY",
    wsl ? verifyWslMarker(identity) : 'test "$(cat ' + marker + ')" = ' + identity,
    "check=PERMISSIONS",
    "for p in " + marker + " /usr /usr/bin /usr/bin/node /usr/bin/systemd-run /usr/bin/bwrap /usr/local /usr/local/lib /usr/local/lib/abot-sandbox " + guestPath + "; do",
    ' test ! -L "$p"; test "$(stat -c %u "$p")" = 0; test -z "$(find "$p" -maxdepth 0 -perm /022 -print)"',
    "done",
    ...(nativeUid ? [] : ["check=MOUNTS", guestMountPolicy(Boolean(wsl))]),
    ...(wsl ? [verifyWslConfiguration] : []),
    ...(wsl === true ? policy : []),
    "check=NODE",
    '/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/node -e \'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 12)) process.exit(1)\'',
    "check=SCRATCH",
    'test "$(findmnt -n -o FSTYPE,SOURCE --mountpoint /run/abot-sandbox | xargs)" = "tmpfs abot-sandbox"',
    "check=HELPER",
    "printf '%s  %s\\n' " + digest + " " + guestPath + " | sha256sum -c - >/dev/null",
    // Only Prepare may diagnose a missing policy on an otherwise fully attested legacy helper.
    ...(wsl === "prepare-policy" ? [...policy, verifyActiveWslBinfmtPolicy] : []),
    "trap - 0",
    'printf "%s\\n" "$uid"',
  ].join("\n");
}
