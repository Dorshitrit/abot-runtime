export const sandboxSlice = String.raw`[Unit]
Description=ABot sandboxed terminal commands

[Slice]
CPUAccounting=yes
CPUQuota=100%
MemoryAccounting=yes
MemoryMax=1G
MemorySwapMax=0
TasksAccounting=yes
TasksMax=128
`;

// Build argv with fixed binaries. The D-Bus socket belongs to the OS user
// owning this instance; no user-supplied environment or unit path is accepted.
export function scopedArgs(uid: number, command: string[]): string[] {
  if (!Number.isSafeInteger(uid) || uid < 1) throw new Error("sandbox_uid_invalid");
  const runtime = "/run/user/" + uid;
  return ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LANG=C", "XDG_RUNTIME_DIR=" + runtime,
    "DBUS_SESSION_BUS_ADDRESS=unix:path=" + runtime + "/bus", "/usr/bin/systemd-run", "--user", "--scope", "--quiet",
    "--slice=abot-sandbox.slice", "--", ...command];
}
