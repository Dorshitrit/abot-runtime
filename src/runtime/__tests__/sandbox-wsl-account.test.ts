import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { bootstrapGuest } from "../command-sandbox/host/bootstrap.js";
import {
  wslAccountCreation,
  wslAccountPreflight,
  wslAccountReadOnlyCheck,
} from "../command-sandbox/host/wsl-account.js";

const execute = promisify(execFile);
const posixTest = test.skipIf(process.platform !== "darwin" && process.platform !== "linux");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const identity = "0".repeat(64);
const conflict = "ABOT_WSL_ACCOUNT_CONFLICT\n";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "abot-wsl-account-"));
  roots.push(root);
  const passwd = join(root, "passwd"),
    group = join(root, "group"),
    cgroup = join(root, "cgroup"),
    bin = join(root, "bin");
  await Promise.all([mkdir(cgroup), mkdir(bin)]);
  await writeFile(join(cgroup, "cgroup.controllers"), "cpu memory pids\n");
  await writeFile(passwd, "root:x:0:0:root:/root:/bin/sh\n");
  await writeFile(group, "root:x:0:\n");
  await symlink(process.execPath, join(bin, "node"));
  const stub = `#!/usr/bin/env node
const fs=require("node:fs"),path=require("node:path"),name=path.basename(process.argv[1]),a=process.argv.slice(2);
const passwd=process.env.ABOT_TEST_PASSWD,group=process.env.ABOT_TEST_GROUP,log=process.env.ABOT_TEST_MUTATIONS;
if(name==="id"){
 const user=fs.readFileSync(passwd,"utf8").trim().split("\\n").map(s=>s.split(":")).find(p=>p[0]==="abot");
 if(!user || a[1]!=="abot" || !["-u","-g"].includes(a[0]))process.exit(2);
 console.log(user[a[0]==="-u"?2:3]);process.exit(0);
}
if(name==="stat"){
 if(a[0]!=="-c"||a[1]!=="%u")process.exit(2);
 const owner=path.join(a[2],".fixture-owner");
 console.log(fs.existsSync(owner)?fs.readFileSync(owner,"utf8").trim():"0");process.exit(0);
}
if(name==="useradd"){
 const uid=a[a.indexOf("--uid")+1];
 if(!a.includes("--user-group")||!a.includes("--create-home")||a.at(-1)!=="abot"||!/^[0-9]+$/.test(uid))process.exit(2);
 fs.appendFileSync(log,"useradd:"+uid+"\\n");
 fs.appendFileSync(group,"abot:x:"+uid+":\\n");
 fs.appendFileSync(passwd,"abot:x:"+uid+":"+uid+":fixture:/fixture/abot:/bin/bash\\n");process.exit(0);
}
process.exit(99);
`;
  for (const name of ["id", "stat", "useradd"]) {
    const file = join(bin, name);
    await writeFile(file, stub);
    await chmod(file, 0o700);
  }
  async function account(uid = 1000, gid = uid) {
    await writeFile(
      passwd,
      "root:x:0:0:root:/root:/bin/sh\nabot:x:" +
        uid +
        ":" +
        gid +
        ":fixture:/fixture/abot:/bin/bash\n",
    );
    await writeFile(group, "root:x:0:\nabot:x:" + gid + ":\n");
  }
  async function slice(
    uid: number,
    members = "",
    child?: string,
    owner?: number,
  ) {
    const base = join(cgroup, "user.slice", "user-" + uid + ".slice");
    await mkdir(base, { recursive: true });
    await writeFile(join(base, "cgroup.procs"), "");
    const directory = child ? join(base, child) : base;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "cgroup.procs"), members);
    if (owner !== undefined)
      await writeFile(join(directory, ".fixture-owner"), String(owner));
    return directory;
  }
  async function run(script: string) {
    const rewritten = script
      .replaceAll("/etc/passwd", passwd)
      .replaceAll("/etc/group", group)
      .replaceAll("/sys/fs/cgroup", cgroup);
    try {
      const result = await execute("/bin/sh", ["-c", "set -eu\n" + rewritten], {
        env: {
          PATH: bin + ":/usr/bin:/bin",
          ABOT_TEST_PASSWD: passwd,
          ABOT_TEST_GROUP: group,
          ABOT_TEST_MUTATIONS: join(root, "mutations"),
        },
        timeout: 10000,
        maxBuffer: 65536,
      });
      return { code: 0, ...result };
    } catch (error) {
      const e = error as Error & {
        code: number;
        stdout: string;
        stderr: string;
      };
      return { code: e.code, stdout: e.stdout, stderr: e.stderr };
    }
  }
  async function mutations() {
    try {
      return await readFile(join(root, "mutations"), "utf8");
    } catch {
      return "";
    }
  }
  return { root, passwd, group, cgroup, account, slice, run, mutations };
}

posixTest("uses the fixture's Node, account tools and simulated group owners", async () => {
  const f = await fixture();
  for (const command of ["node", "id", "stat", "useradd"]) {
    expect(await f.run("command -v " + command), "shell lookup for " + command)
      .toEqual({ code: 0, stdout: join(f.root, "bin", command) + "\n", stderr: "" });
  }
  for (const command of ["id -u abot", "stat --invalid", "useradd --uid invalid abot"]) {
    expect(await f.run(command), "fixture should reject: " + command)
      .toEqual({ code: 2, stdout: "", stderr: "" });
  }
  expect(await f.mutations()).toBe("");

  const create = "useradd --create-home --shell /bin/bash --user-group --uid 23001 abot";
  expect(await f.run(create), "fixture useradd startup and writes")
    .toEqual({ code: 0, stdout: "", stderr: "" });
  expect(await f.mutations()).toBe("useradd:23001\n");
  await f.slice(23001, "", undefined, 23002);
  for (const [command, output] of [
    ["id -u abot", "23001"], ["id -g abot", "23001"],
    ["stat -c %u /sys/fs/cgroup/user.slice/user-23001.slice", "23002"],
  ]) {
    expect(await f.run(command), "fixture response for " + command)
      .toEqual({ code: 0, stdout: output + "\n", stderr: "" });
  }
});

posixTest(
  "fresh WSL account skips occupied local IDs, groups and shared slices, then retains its chosen UID",
  async () => {
    const f = await fixture();
    await writeFile(
      f.passwd,
      "root:x:0:0:root:/root:/bin/sh\nother:x:20000:30000:fixture:/fixture/other:/bin/sh\n",
    );
    await writeFile(f.group, "root:x:0:\nother:x:20001:\n");
    await f.slice(20002);
    const selected = await f.run(
      wslAccountPreflight(identity) +
        wslAccountCreation +
        '\nprintf \'%s:%s\\n\' "$abot_account_uid" "$abot_account_gid"\n',
    );
    expect(selected).toEqual({ code: 0, stdout: "20003:20003\n", stderr: "" });
    expect(await f.mutations()).toBe("useradd:20003\n");
    const repeated = await f.run(
      wslAccountPreflight("f".repeat(64)) +
        wslAccountCreation +
        "\nprintf '%s\\n' \"$abot_create_account\"\n",
    );
    expect(repeated).toEqual({ code: 0, stdout: "0\n", stderr: "" });
    expect(await f.mutations()).toBe("useradd:20003\n");
  },
);

posixTest(
  "existing root-owned and user-owned groups with visible local PIDs preserve the account",
  async () => {
    const f = await fixture();
    await f.account(1000, 1001);
    await f.slice(1000, "", undefined, 0);
    await f.slice(1000, "41\n42\n", "user@1000.service", 1000);
    const result = await f.run(
      wslAccountPreflight(identity) +
        wslAccountCreation +
        '\nprintf \'%s:%s\\n\' "$abot_account_uid" "$abot_account_gid"\n',
    );
    expect(result).toEqual({ code: 0, stdout: "1000:1001\n", stderr: "" });
    expect(await f.mutations()).toBe("");
  },
);

posixTest.each(["0\n", "42\n0\n", "not-a-pid\n"])(
  "existing shared process membership %j fails before downstream package/service work",
  async (members) => {
    const f = await fixture();
    await f.account();
    await f.slice(1000, members, "user@1000.service");
    const before = await readFile(f.passwd, "utf8");
    const result = await f.run(
      wslAccountPreflight(identity) +
        "\nprintf 'downstream-apt-systemctl-linger'\n",
    );
    expect(result).toEqual({ code: 1, stdout: "", stderr: conflict });
    expect(await readFile(f.passwd, "utf8")).toBe(before);
    expect(await f.mutations()).toBe("");
  },
);

posixTest(
  "existing missing membership files and unrelated cgroup ownership fail closed",
  async () => {
    const f = await fixture();
    await f.account();
    const directory = await f.slice(1000, "", undefined, 2001);
    expect(await f.run(wslAccountReadOnlyCheck)).toEqual({
      code: 1,
      stdout: "",
      stderr: conflict,
    });
    await writeFile(join(directory, ".fixture-owner"), "0");
    await rm(join(directory, "cgroup.procs"));
    expect(await f.run(wslAccountReadOnlyCheck)).toEqual({
      code: 1,
      stdout: "",
      stderr: conflict,
    });
    expect(await f.mutations()).toBe("");
  },
);

posixTest(
  "read-only pre-login allows missing accounts and visible local sessions but blocks foreign PID zero",
  async () => {
    const f = await fixture();
    expect(await f.run(wslAccountReadOnlyCheck)).toEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
    await f.account();
    await f.slice(1000, "17\n");
    expect(await f.run(wslAccountReadOnlyCheck)).toEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
    await f.slice(1000, "0\n");
    expect(await f.run(wslAccountReadOnlyCheck)).toEqual({
      code: 1,
      stdout: "",
      stderr: conflict,
    });
    expect(await f.mutations()).toBe("");
  },
);

posixTest(
  "fresh selection is bounded and never takes an occupied kernel slice",
  async () => {
    const f = await fixture();
    await Promise.all(
      Array.from({ length: 128 }, (_, i) => f.slice(20000 + i)),
    );
    expect(
      await f.run(wslAccountPreflight(identity) + wslAccountCreation),
    ).toEqual({ code: 1, stdout: "", stderr: conflict });
    expect(await f.mutations()).toBe("");
  },
);

posixTest(
  "an orphaned abot group or duplicate existing account UID requires an explicit repair",
  async () => {
    const f = await fixture();
    await writeFile(f.group, "root:x:0:\nabot:x:22000:\n");
    expect(await f.run(wslAccountPreflight(identity))).toEqual({
      code: 1,
      stdout: "",
      stderr: conflict,
    });
    await f.account();
    await writeFile(
      f.passwd,
      (await readFile(f.passwd, "utf8")) +
        "other:x:1000:1000:fixture:/fixture/other:/bin/sh\n",
    );
    expect(await f.run(wslAccountPreflight(identity))).toEqual({
      code: 1,
      stdout: "",
      stderr: conflict,
    });
    expect(await f.mutations()).toBe("");
  },
);

test("only WSL gets account collision guards, before package and service mutations", () => {
  const wsl = bootstrapGuest(identity, Buffer.from("fixture"), "wsl");
  expect(wsl.indexOf(wslAccountPreflight(identity))).toBeLessThan(
    wsl.indexOf("apt-get update"),
  );
  expect(wsl.indexOf(wslAccountCreation)).toBeLessThan(
    wsl.indexOf("\nsystemctl daemon-reload\n"),
  );
  for (const kind of ["lima", 1000] as const)
    expect(
      bootstrapGuest(identity, Buffer.from("fixture"), kind),
    ).not.toContain("abot_account_conflict");
  expect(() => wslAccountPreflight("bad; identity")).toThrow(
    "guest_identity_invalid",
  );
  expect(wslAccountPreflight(identity)).not.toContain(identity);
  expect(wslAccountReadOnlyCheck).not.toMatch(
    /systemctl|loginctl|usermod|useradd|groupadd|\/proc\//u,
  );
});
