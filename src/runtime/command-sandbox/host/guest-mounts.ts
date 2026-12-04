/** Operates on /proc/self/mountinfo. The allowlist is outside every bwrap bind
 * root, which is rechecked separately in linux/preflight.ts before launch. */
export function guestMountPolicy(wsl: boolean): string {
  const allowWsl = wsl ? "1" : "0";
  return [
    "/usr/bin/awk -v wsl=" + allowWsl + " '",
    "{",
    "  sep = 7; while (sep <= NF && $sep != \"-\") sep++",
    "  if (NF < sep + 3 || $5 !~ /^\\//) exit 1",
    "  fs = $(sep+1); source = $(sep+2); options = $(sep+3)",
    "  if (fs != \"9p\" && fs != \"drvfs\" && fs != \"virtiofs\" && fs != \"fuse.sshfs\") next",
    "  if (!wsl || fs != \"9p\" || $6 !~ /(^|,)ro(,|$)/) exit 1",
    "  if ($5 == \"/usr/lib/wsl/drivers\" && source == \"drivers\" && options ~ /(^|,)aname=drivers([,;]|$)/) next",
    "  if ($5 == \"/usr/lib/wsl/lib\" && source == \"lib\" && options ~ /(^|,)aname=lib([,;]|$)/) next",
    "  exit 1",
    "}",
    "END { if (!NR) exit 1 }' /proc/self/mountinfo",
  ].join("\n");
}
