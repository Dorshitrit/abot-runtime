import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { installWslBinfmtPolicy, verifyActiveWslBinfmtPolicy, verifyWslBinfmtPolicy, wslBinfmtPaths, wslBinfmtPolicy } from "../command-sandbox/host/wsl-binfmt.js";

const linuxTest = test.skipIf(process.platform !== "linux");
let root: string;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  root = mkdtempSync(join(tmpdir(), "abot-binfmt-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  // Map the fixture owner's uid to guest root while retaining real modes and hard link counts.
  writeFileSync(join(bin, "stat"), `#!/bin/sh
case "$2" in
  %u|%u:%a:%h)
    uid=0
    [ "$4" != "$FOREIGN_OWNER" ] || uid=1000
    fmt=$(printf '%s' "$2" | sed "s/%u/$uid/")
    exec /usr/bin/stat -c "$fmt" -- "$4" ;;
  *) exec /usr/bin/stat "$@" ;;
esac
`, { mode: 0o755 });
  const manager = join(bin, "systemctl");
  writeFileSync(manager, `#!/bin/sh
printf '%s\n' "$*" >> "$BINFMT_ROOT/manager-calls"
case "$*" in
  daemon-reload) exit 0 ;;
  "show --value --property=LoadState binfmt-support.service") echo not-found ;;
  "show --value --property=LoadState systemd-binfmt.service") echo loaded ;;
  "show --value --property=NeedDaemonReload systemd-binfmt.service") echo "$RELOAD" ;;
  "show --value --property=DropInPaths systemd-binfmt.service") echo "$BINFMT_ROOT/${wslBinfmtPaths[0]}" ;;
  "show --value --property=ExecStop systemd-binfmt.service") echo "$EXEC_STOP" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  function run(script: string, environment: Record<string, string> = {}) {
    const localScript = script
      .replaceAll("base=/etc/systemd/system", 'base="$BINFMT_ROOT/etc/systemd/system"')
      .replace('in / /etc /etc/systemd "$base"', 'in "$BINFMT_ROOT" "$BINFMT_ROOT/etc" "$BINFMT_ROOT/etc/systemd" "$base"')
      .replaceAll("/usr/bin/systemctl", manager);
    return execFileSync("/bin/sh", ["-ec", localScript], {
      env: { BINFMT_ROOT: root, RELOAD: "no", PATH: bin + ":/usr/bin:/bin", ...environment },
      stdio: "pipe",
    });
  }
  return { run, files: wslBinfmtPaths.map(path => join(root, path)), calls: join(root, "manager-calls") };
}

linuxTest("explicit setup installs both policies, removes the active stop action and is repeatable", () => {
  const { run, files, calls } = fixture();
  expect(() => run(verifyWslBinfmtPolicy)).toThrow();
  expect(existsSync(calls)).toBe(false);
  run(installWslBinfmtPolicy);
  for (const file of files) {
    expect(readFileSync(file, "utf8")).toBe("[Unit]\nConditionPathExists=!/etc/abot-sandbox-installation\n[Service]\nExecStop=\n");
    expect(statSync(file).mode & 0o7777).toBe(0o644);
  }
  const requests = readFileSync(calls, "utf8");
  expect(requests.split("\n")[0]).toBe("daemon-reload");
  expect(requests).toContain("show --value --property=ExecStop systemd-binfmt.service");
  run(verifyWslBinfmtPolicy);
  expect(readFileSync(calls, "utf8")).toBe(requests);
  const inodes = files.map(path => statSync(path).ino);
  run(installWslBinfmtPolicy);
  expect(files.map(path => statSync(path).ino)).toEqual(inodes);
  const previousCalls = readFileSync(calls, "utf8");
  run(verifyActiveWslBinfmtPolicy);
  expect(readFileSync(calls, "utf8").slice(previousCalls.length)).not.toContain("daemon-reload");
  expect(() => run(verifyActiveWslBinfmtPolicy, { RELOAD: "yes" })).toThrow();
  expect(() => run(installWslBinfmtPolicy, { EXEC_STOP: "unexpected action" })).toThrow();
});

linuxTest("setup refuses foreign or linked files before changing either unit", () => {
  const { run, files: [first, second], calls } = fixture();
  mkdirSync(dirname(second));
  writeFileSync(second, "private admin settings");
  expect(() => run(installWslBinfmtPolicy)).toThrow();
  expect(readFileSync(second, "utf8")).toBe("private admin settings");
  rmSync(second);
  symlinkSync(first, second); // dangling leaf
  expect(() => run(installWslBinfmtPolicy)).toThrow();
  rmSync(second);
  const other = join(root, "unrelated");
  writeFileSync(other, wslBinfmtPolicy, { mode: 0o644 });
  linkSync(other, second);
  expect(() => run(installWslBinfmtPolicy)).toThrow();
  expect(existsSync(dirname(first))).toBe(false);
  expect(existsSync(calls)).toBe(false);
});

linuxTest("setup and read-only attestation require trusted directory ancestors and guard files", () => {
  const { run, files: [file] } = fixture();
  const directory = dirname(file);
  const systemd = join(root, "etc/systemd");
  symlinkSync(join(root, "etc"), directory);
  expect(() => run(installWslBinfmtPolicy)).toThrow();
  rmSync(directory);
  run(installWslBinfmtPolicy);
  for (const script of [installWslBinfmtPolicy, verifyWslBinfmtPolicy]) {
    for (const path of [systemd, directory, file]) {
      expect(() => run(script, { FOREIGN_OWNER: path })).toThrow();
      const mode = statSync(path).mode & 0o7777;
      chmodSync(path, mode | 0o020);
      expect(() => run(script)).toThrow();
      chmodSync(path, mode);
    }
  }
  writeFileSync(file, wslBinfmtPolicy + "# unexpected\n");
  expect(() => run(verifyWslBinfmtPolicy)).toThrow();
});
