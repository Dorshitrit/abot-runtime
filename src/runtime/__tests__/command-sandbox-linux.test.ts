import { expect, test, vi } from "vitest";
import { cgroupValueBounded, sharedCgroupAncestors, unifiedMembership } from "../command-sandbox/linux/cgroup.js";
import { namespaceInit } from "../command-sandbox/linux/namespace.js";
import { guestWorkingDirectory, linuxSandboxArgs, linuxSystemRoots } from "../command-sandbox/linux/plan.js";
import { boundedScratch } from "../command-sandbox/linux/preflight.js";
import { linuxSeccomp, seccompVerdict, type LinuxSandboxArch } from "../command-sandbox/linux/seccomp.js";
import { bubblewrapSupportsPolicy } from "../command-sandbox/linux/tools.js";
import { confirmedExit } from "../command-sandbox/linux/supervise.js";

// Interpret the emitted classic BPF record as fixture data; no filter or syscall is installed.
function evaluate(filter: Buffer, fields: Record<number, number>): number {
  let accumulator = 0, index = 0;
  while (index * 8 < filter.length) {
    const offset = index++ * 8;
    const opcode = filter.readUInt16LE(offset), value = filter.readUInt32LE(offset + 4);
    if (opcode === 0x06) return value;
    if (opcode === 0x20) { accumulator = fields[value] ?? 0; continue; }
    if (opcode !== 0x15 && opcode !== 0x45) throw new Error("unknown fixture opcode");
    const yes = opcode === 0x15 ? accumulator === value : (accumulator & value) !== 0;
    index += filter[offset + (yes ? 2 : 3)];
  }
  throw new Error("incomplete filter");
}

test.each([
  ["x64", 0xc000003e, 1, 41, 53, 56, 157],
  ["arm64", 0xc00000b7, 64, 198, 199, 220, 167],
] as const)("restricts native ABI, socket families, asynchronous I/O and namespace creation on %s",
  (arch: LinuxSandboxArch, abi, write, socket, socketpair, clone, prctl) => {
    const program = linuxSeccomp(arch);
    const syscall = (number: number, arg = 0) => evaluate(program, { 0: number, 4: abi, 16: arg });
    expect(syscall(write)).toBe(seccompVerdict.allow);
    for (const family of [1, 2, 10, 40]) expect(syscall(socket, family)).toBe(seccompVerdict.unavailable);
    const pair = (family: number, type: number, protocol = 0) =>
      evaluate(program, { 0: socketpair, 4: abi, 16: family, 24: type, 32: protocol });
    for (const type of [1, 0x801, 0x80001, 0x80801]) expect(pair(1, type)).toBe(seccompVerdict.allow);
    for (const family of [0, 2, 10, 16, 40]) expect(pair(family, 1)).toBe(seccompVerdict.unavailable);
    for (const type of [0, 2, 3, 5, 0x401]) expect(pair(1, type)).toBe(seccompVerdict.unavailable);
    expect(pair(1, 1, 1)).toBe(seccompVerdict.unavailable);
    const localEndpoints = arch === "x64" ? [42, 46, 47, 49, 50] : [200, 201, 203, 211, 212];
    for (const number of [...localEndpoints, 425, 426, 427, 435]) expect(syscall(number)).toBe(seccompVerdict.unavailable);
    expect(syscall(clone, 17)).toBe(seccompVerdict.allow);
    expect(syscall(clone, 0x10000000)).toBe(seccompVerdict.unavailable);
    expect(syscall(prctl, 1)).toBe(seccompVerdict.unavailable);
    expect(syscall(prctl, 15)).toBe(seccompVerdict.allow);
    const ioctl = (request: number) => evaluate(program, { 0: arch === "x64" ? 16 : 29, 4: abi, 24: request });
    // Close-on-exec flag requests are allowed. Injecting terminal input (TIOCSTI) is not.
    for (const request of [0x5450, 0x5451]) expect(ioctl(request)).toBe(seccompVerdict.allow);
    expect(ioctl(0x5412)).toBe(seccompVerdict.unavailable);
    const getType = arch === "x64" ? 55 : 209;
    const metadata = (fd: number, option: number) => evaluate(program, { 0: getType, 4: abi, 16: fd, 24: 1, 32: option });
    const shutdown = (fd: number, how: number) => evaluate(program, { 0: arch === "x64" ? 48 : 210, 4: abi, 16: fd, 24: how });
    expect(shutdown(9, 1)).toBe(seccompVerdict.allow);
    for (const how of [0, 2, 3]) expect(shutdown(9, how)).toBe(seccompVerdict.unavailable);
    const name = arch === "x64" ? 51 : 204;
    expect(syscall(name, 0)).toBe(seccompVerdict.allow);
    expect(syscall(name, 3)).toBe(seccompVerdict.unavailable);
    expect(metadata(0, 3)).toBe(seccompVerdict.allow);
    expect(metadata(0, 17)).toBe(seccompVerdict.unavailable);
    expect(metadata(1, 3)).toBe(seccompVerdict.allow);
    expect(metadata(2, 3)).toBe(seccompVerdict.allow);
    expect(metadata(3, 3)).toBe(seccompVerdict.unavailable);
    expect(metadata(1, 17)).toBe(seccompVerdict.unavailable);
    expect(syscall(write + 0x40000000)).toBe(seccompVerdict.kill);
    expect(evaluate(program, { 0: write, 4: 0x40000003 })).toBe(seccompVerdict.kill);
  });

test("constructs positive tool mounts, isolated namespaces and an exact command argument", () => {
  const request = { command: "printf sample", relativeCwd: "nested", timeoutMs: 2000, directory: "/private/stage" };
  const roots = linuxSystemRoots("x64").required;
  const args = linuxSandboxArgs(request, "x64", "/private/temp", roots);
  for (const flag of ["--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-net", "--unshare-ipc",
    "--as-pid-1", "--die-with-parent", "--new-session", "--clearenv", "--seccomp"]) expect(args).toContain(flag);
  expect(args.slice(args.indexOf("--chdir"), args.indexOf("--chdir") + 2)).toEqual(["--chdir", "/work/nested"]);
  expect(args.slice(args.indexOf("NPM_CONFIG_IGNORE_SCRIPTS"), args.indexOf("NPM_CONFIG_IGNORE_SCRIPTS") + 2))
    .toEqual(["NPM_CONFIG_IGNORE_SCRIPTS", "true"]);
  expect(args.slice(args.indexOf("NPM_CONFIG_OFFLINE"), args.indexOf("NPM_CONFIG_OFFLINE") + 2)).toEqual(["NPM_CONFIG_OFFLINE", "true"]);
  expect(args.filter(value => value === request.command)).toHaveLength(1);
  expect(args.filter((_, i) => args[i - 1] === "--bind")).toEqual(["/private/stage", "/private/temp"]);
  expect(args.filter((_, i) => args[i - 1] === "--ro-bind")).toEqual(roots);
  for (const path of ["/usr/local", "/host", "/home", "/mnt", "/proc", "/sys", "/run", "/init"]) expect(args).not.toContain(path);
  for (const path of ["/", "../elsewhere", "a/../b", "a//b"]) expect(() => guestWorkingDirectory(path)).toThrow();
});

test("requires byte and inode limits on the same tmpfs", () => {
  const fs = { type: 0x01021994n, bsize: 4096n, files: 32768n, blocks: 131072n };
  expect(boundedScratch(fs)).toBe(true);
  for (const change of [{ type: 0xef53n }, { files: 0n }, { files: 32769n }, { blocks: 131073n }]) {
    expect(boundedScratch({ ...fs, ...change })).toBe(false);
  }
});

test("requires effective CPU, PID, memory and swap ceilings on a shared ancestor", () => {
  const scope = "/user.slice/abot.slice/abot-sandbox.slice/run-abc.scope";
  expect(sharedCgroupAncestors(scope)).toEqual(["/user.slice", "/user.slice/abot.slice", "/user.slice/abot.slice/abot-sandbox.slice"]);
  expect(unifiedMembership("0::" + scope + "\n")).toBe(scope);
  expect(() => sharedCgroupAncestors("/user.slice/run-abc.scope")).toThrow();
  expect(cgroupValueBounded("memory.max", "1073741824")).toBe(true);
  expect(cgroupValueBounded("memory.max", "1073741825")).toBe(false);
  expect(cgroupValueBounded("memory.swap.max", "0")).toBe(true);
  expect(cgroupValueBounded("pids.max", "max")).toBe(false);
  expect(cgroupValueBounded("cpu.max", "100000 100000")).toBe(true);
  expect(cgroupValueBounded("cpu.max", "100001 100000")).toBe(false);
});

test("requires the expected parent, PID namespace init and authenticated exit", () => {
  expect(namespaceInit("PPid:\t20\nNSpid:\t21\t1\n", 21, 20)).toBe(true);
  expect(namespaceInit("PPid:\t22\nNSpid:\t21\t1\n", 21, 20)).toBe(false);
  expect(namespaceInit("PPid:\t20\nNSpid:\t21\t2\n", 21, 20)).toBe(false);
  const status = '{"child-pid":21}\n{"exit-code":3}\n';
  expect(confirmedExit(status, 3)).toBe(true);
  for (const incomplete of ['{"exit-code":3}', "", '{"child-pid":21}', status + '{"exit-code":3}']) {
    expect(confirmedExit(incomplete, 3)).toBe(false);
  }
  expect(confirmedExit(status, 0)).toBe(false);
});


test("requires every enforcing bubblewrap feature during readiness", () => {
  const help = "--unshare-user --disable-userns --unshare-pid --unshare-net --unshare-ipc --unshare-uts " +
    "--as-pid-1 --die-with-parent --new-session --clearenv --cap-drop ALL --dev-bind --ro-bind --bind --remount-ro --json-status-fd FD --seccomp FD";
  expect(bubblewrapSupportsPolicy(help)).toBe(true);
  expect(bubblewrapSupportsPolicy(help.replace("--disable-userns ", ""))).toBe(false);
  expect(bubblewrapSupportsPolicy(help.replace("--seccomp FD", "--seccomp-filter FD"))).toBe(false);
});


test.each(["x64", "arm64"] as const)("translates Ubuntu coreutils only inside the readonly view on %s", arch => {
  const vendor = "/usr/lib/cargo/bin/coreutils";
  const roots = linuxSystemRoots(arch);
  expect(roots.optional).not.toContain(vendor);
  const request = { command: "env", relativeCwd: ".", timeoutMs: 1000, directory: "/private/stage" };
  const classic = linuxSandboxArgs(request, arch, "/private/temp", roots.required);
  expect(classic).not.toContain(vendor);
  const args = linuxSandboxArgs(request, arch, "/private/temp", roots.required, ["env", "cat", "ls", "["]);
  expect(args.filter((_, i) => args[i - 1] === "--ro-bind")).toEqual(roots.required);
  for (const name of ["env", "cat", "ls", "["]) {
    const target = vendor + "/" + name;
    const at = args.indexOf(target);
    expect(args.slice(at - 2, at + 1)).toEqual(["--symlink", "/usr/bin/gnu" + name, target]);
    expect(at).toBeLessThan(args.indexOf("--remount-ro"));
  }
  expect(args.slice(args.indexOf("--remount-ro"), args.indexOf("--remount-ro") + 2)).toEqual(["--remount-ro", "/"]);
  for (const aliases of [["../escape"], ["/tmp/env"], ["env", "env"], Array(257).fill("env")]) {
    expect(() => linuxSandboxArgs(request, arch, "/private/temp", roots.required, aliases))
      .toThrow("sandbox_linux_coreutils_layout_unsupported");
  }
});

test("sets only the mounted distro module fallback after clearing inherited environment", () => {
  const request = { command: "npm --version", relativeCwd: ".", timeoutMs: 1000, directory: "/private/stage" };
  const roots = linuxSystemRoots("x64").required;
  vi.stubEnv("NODE_PATH", "/host/private-modules:/work/node_modules");
  try {
    const args = linuxSandboxArgs(request, "x64", "/private/temp", [...roots, "/usr/share/nodejs"]);
    const at = args.indexOf("NODE_PATH");
    expect(args.slice(at - 1, at + 2)).toEqual(["--setenv", "NODE_PATH", "/usr/share/nodejs"]);
    expect(args.indexOf("--clearenv")).toBeLessThan(at);
    expect(args.filter((_, i) => args[i - 1] === "--ro-bind")).toEqual([...roots, "/usr/share/nodejs"]);
    expect(args).not.toContain(process.env.NODE_PATH);
    expect(args).not.toContain("/work/node_modules");
    for (const omitted of [roots, [...roots, "/usr/share/nodejs-other"], [...roots, "/usr/lib/node_modules"]]) {
      expect(linuxSandboxArgs(request, "x64", "/private/temp", omitted)).not.toContain("NODE_PATH");
    }
  } finally { vi.unstubAllEnvs(); }
});
