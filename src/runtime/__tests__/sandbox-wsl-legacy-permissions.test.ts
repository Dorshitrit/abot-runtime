import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { legacyWslIdentityPermissions, wslConfiguration } from "../command-sandbox/host/bootstrap.js";
import { guestMountPolicy } from "../command-sandbox/host/guest-mounts.js";
import { wslAccountReadOnlyCheck } from "../command-sandbox/host/wsl-account.js";

const linuxTest = test.skipIf(process.platform !== "linux");
const identity = "a".repeat(64), markerPath = "etc/abot-sandbox-installation", configPath = "etc/wsl.conf";
const helperPath = "usr/local/lib/abot-sandbox/guest.cjs";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(markerMode = 0o444, configMode = 0o666) {
  const root = mkdtempSync(join(tmpdir(), "abot-wsl-identity-"));
  roots.push(root);
  const path = (name: string) => join(root, name);
  for (const dir of ["etc", "usr/local/lib/abot-sandbox", "bin"]) mkdirSync(path(dir), { recursive: true });
  writeFileSync(path(markerPath), identity + "\n");
  writeFileSync(path(configPath), wslConfiguration);
  chmodSync(path(markerPath), markerMode);
  chmodSync(path(configPath), configMode);
  writeFileSync(path("etc/unrelated"), "keep");
  if (markerMode === 0o444) writeFileSync(path(helperPath), "installed", { mode: 0o444 });
  // The runner is unprivileged. Simulate only the guest IDs and keep GNU stat's real link counts and modes.
  writeFileSync(path("bin/stat"), [
    "#!/bin/sh", 'uid=0; gid=0',
    'if [ "$3" = "$FOREIGN_OWNER" ]; then uid=1000; fi',
    'if [ "$3" = "$FOREIGN_GROUP" ]; then gid=1000; fi',
    'case "$2" in %u) echo "$uid";; %u:%g:%h) /usr/bin/stat -c "$uid:$gid:%h" "$3";; *) exec /usr/bin/stat "$@";; esac',
  ].join("\n"), { mode: 0o700 });
  writeFileSync(path("bin/id"), '#!/bin/sh\n[ "$*" = "-u" ] && echo "$QA_UID"\n', { mode: 0o700 });
  writeFileSync(path("bin/chown"), '#!/bin/sh\n[ "$#" = 3 ] && [ "$1" = 0:0 ] && [ -f "$2" ] && [ -f "$3" ]\n', { mode: 0o700 });

  function run(repair: boolean, extra: Record<string, string> = {}, allowIncomplete = true) {
    // Mount and account probing have dedicated suites. Substitute their outcomes, retaining their exact position.
    const script = legacyWslIdentityPermissions(identity, repair, allowIncomplete)
      .replace(guestMountPolicy(true), 'test "$MOUNTS_OK" = yes')
      .replace(wslAccountReadOnlyCheck, 'test "$ACCOUNT_OK" = yes\nabot_account_present="$ACCOUNT_PRESENT"')
      .replaceAll("for dir in / /etc;", "for dir in . /etc;")
      .replace(/(?<=[\s=])\/(etc|usr)(?=[/\s;"])/g, "./$1")
      .replace(/^export PATH=.*$/m, "export PATH=./bin:/usr/bin:/bin");
    const result = spawnSync("/bin/sh", ["-s"], { cwd: root, input: script, encoding: "utf8",
      env: { QA_UID: "0", MOUNTS_OK: "yes", ACCOUNT_OK: "yes", ACCOUNT_PRESENT: "1",
        FOREIGN_OWNER: "", FOREIGN_GROUP: "", ...extra } });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }
  function state(file: string) {
    const stat = lstatSync(path(file));
    return { ino: stat.ino, mode: stat.mode & 0o7777, bytes: readFileSync(path(file), "utf8") };
  }
  return { path, run, state };
}

linuxTest.each([0o444, 0o666])("repairs only the legacy inodes with marker mode %i", markerMode => {
  const f = fixture(markerMode);
  const before = [f.state(markerPath), f.state(configPath), f.state("etc/unrelated")];
  expect(f.run(false)).toEqual({ status: 0, stdout: "legacy\n", stderr: "" });
  expect([f.state(markerPath), f.state(configPath)]).toEqual(before.slice(0, 2));
  const fd = openSync(f.path(configPath), "r+");
  try {
    expect(f.run(true)).toEqual({ status: 0, stdout: "", stderr: "" });
    writeSync(fd, "old handle", 0, "utf8");
    expect(f.state(configPath)).toMatchObject({ mode: 0o644, bytes: wslConfiguration });
    expect(f.state(configPath).ino).not.toBe(before[1]!.ino);
    if (markerMode === 0o666) {
      expect(f.state(markerPath)).toMatchObject({ mode: 0o644, bytes: identity + "\n" });
      expect(f.state(markerPath).ino).not.toBe(before[0]!.ino);
    } else expect(f.state(markerPath)).toEqual(before[0]);
    const fixed = [f.state(markerPath), f.state(configPath), before[2]];
    expect(f.run(false).stdout).toBe("protected\n");
    expect(f.run(true).status).toBe(0);
    expect([f.state(markerPath), f.state(configPath), f.state("etc/unrelated")]).toEqual(fixed);
    expect(readdirSync(f.path("etc")).sort()).toEqual(["abot-sandbox-installation", "unrelated", "wsl.conf"]);
  } finally { closeSync(fd); }
});

linuxTest.each([
  "hardlink", "symlink", "changed config", "changed marker", "bad mode", "wrong owner",
  "wrong group", "foreign parent", "writable parent", "linked parent", "mount failure", "account conflict", "missing installed account", "unrecognized legacy pair",
  "absent helper", "foreign helper", "linked helper", "writable helper", "writable helper parent",
])("both operations reject %s before replacing either inode", problem => {
  const f = fixture();
  const env: Record<string, string> = {};
  switch (problem) {
    case "hardlink": linkSync(f.path(configPath), f.path("other-config")); break;
    case "symlink":
      renameSync(f.path(markerPath), f.path("original"));
      symlinkSync(f.path("original"), f.path(markerPath));
      break;
    case "changed config": writeFileSync(f.path(configPath), wslConfiguration + "\n"); break;
    case "changed marker":
      chmodSync(f.path(markerPath), 0o600);
      writeFileSync(f.path(markerPath), identity + "\n\n");
      chmodSync(f.path(markerPath), 0o444);
      break;
    case "unrecognized legacy pair": chmodSync(f.path(markerPath), 0o644); break;
    case "bad mode": chmodSync(f.path(configPath), 0o664); break;
    case "wrong owner": env.FOREIGN_OWNER = "./" + markerPath; break;
    case "wrong group": env.FOREIGN_GROUP = "./" + configPath; break;
    case "foreign parent": env.FOREIGN_OWNER = "./etc"; break;
    case "writable parent": chmodSync(f.path("etc"), 0o777); break;
    case "linked parent":
      renameSync(f.path("etc"), f.path("saved"));
      symlinkSync(f.path("saved"), f.path("etc"));
      break;
    case "mount failure": env.MOUNTS_OK = "no"; break;
    case "account conflict": env.ACCOUNT_OK = "no"; break;
    case "missing installed account": env.ACCOUNT_PRESENT = "0"; break;
    case "absent helper": rmSync(f.path(helperPath)); break;
    case "foreign helper": env.FOREIGN_OWNER = "./" + helperPath; break;
    case "linked helper": linkSync(f.path(helperPath), f.path("other-helper")); break;
    case "writable helper": chmodSync(f.path(helperPath), 0o664); break;
    case "writable helper parent": chmodSync(f.path("usr/local/lib/abot-sandbox"), 0o777); break;
  }
  const before = [f.state(markerPath), f.state(configPath)];
  for (const repair of [false, true]) {
    expect(f.run(repair, env).status).not.toBe(0);
    expect([f.state(markerPath), f.state(configPath)]).toEqual(before);
  }
});

linuxTest("a writable marker is limited to an incomplete import without an installed helper", () => {
  const f = fixture(0o666);
  const before = [f.state(markerPath), f.state(configPath)];
  for (const repair of [false, true]) {
    expect(f.run(repair, {}, false).status).not.toBe(0);
    expect(f.run(repair, { FOREIGN_OWNER: "./usr/local/lib" }).status).not.toBe(0);
  }
  expect(f.run(true, { QA_UID: "1000" }).status).not.toBe(0);
  const helper = f.path(helperPath);
  expect(existsSync(helper)).toBe(false);
  writeFileSync(helper, "installed");
  for (const repair of [false, true]) expect(f.run(repair).status).not.toBe(0);
  expect([f.state(markerPath), f.state(configPath)]).toEqual(before);
  expect(readFileSync(helper, "utf8")).toBe("installed");
});

linuxTest("an interrupted replacement resumes only the remaining batched marker change", () => {
  const f = fixture(0o666, 0o644);
  const before = f.state(configPath);
  expect(f.run(false).stdout).toBe("legacy\n");
  expect(f.run(true).status).toBe(0);
  expect(f.state(configPath)).toEqual(before);
  expect(f.state(markerPath)).toMatchObject({ mode: 0o644, bytes: identity + "\n" });
});

linuxTest.each([0o444, 0o644])("protected credentials retain permissions and both inodes", mode => {
  const f = fixture(mode, 0o644);
  const before = [f.state(markerPath), f.state(configPath)];
  expect(f.run(false).stdout).toBe("protected\n");
  expect(f.run(true).status).toBe(0);
  expect([f.state(markerPath), f.state(configPath)]).toEqual(before);
});
