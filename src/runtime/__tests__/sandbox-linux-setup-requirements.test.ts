import { constants } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const host = vi.hoisted(() => ({
  access: vi.fn(), readFile: vi.fn(), facts: vi.fn(), uid: vi.fn(),
  bootstrap: vi.fn(), run: vi.fn(), windowsSetup: vi.fn(),
}));
const identity = "a".repeat(64);
const entry = Buffer.from("fixture helper");

vi.mock("../command-sandbox/host/wsl-runtime-provider.js", () => ({usesManagedWindowsSandbox: () => false}));
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(), access: host.access, readFile: host.readFile,
}));
vi.mock("../../computer-access/host-observation.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../computer-access/host-observation.js")>(), readSystemHostFacts: host.facts,
}));
vi.mock("../command-sandbox/host/process.js", () => ({hostHome: () => "/fixture", hostEnvironment: () => ({}), runHost: host.run}));
vi.mock("../command-sandbox/host/wsl.js", () => ({prepareWsl: host.windowsSetup}));
vi.mock("../command-sandbox/host/bootstrap.js", () => ({bootstrapGuest: host.bootstrap, packageGuest: async () => entry}));
vi.mock("../command-sandbox/host/ownership.js", () => ({
  readIdentity: async (create?: boolean) => {
    if (create) return identity;
    throw Object.assign(new Error("No existing fixture installation"), {code: "ENOENT"});
  },
}));
vi.mock("../command-sandbox/host/helper-update.js", () => ({
  readSandboxIdentityHint: async () => undefined, readPendingHelperUpdate: async () => undefined,
}));
vi.mock("../command-sandbox/host/command-activity.js", () => ({assertSandboxCommandsIdle: async () => {}}));
vi.mock("../command-sandbox/host/setup-lock.js", () => ({
  withSandboxSetupLock: async (_directory: string, prepare: () => Promise<unknown>) => prepare(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("process", {...process, platform: "linux", arch: "x64", getuid: host.uid});
  host.uid.mockReturnValue(1000);
  host.facts.mockReturnValue({platform: "linux", kernelRelease: "6.6.0-microsoft-standard-WSL2"});
  host.readFile.mockResolvedValue('PRETTY_NAME="Ubuntu 24.04"\nID=ubuntu\n');
  host.access.mockResolvedValue(undefined);
  host.bootstrap.mockReturnValue("fixture bootstrap script");
  host.run.mockResolvedValue("");
});
afterEach(() => vi.unstubAllGlobals());

function missing(path: string) {
  host.access.mockImplementation(async (actual: string) => {
    if (actual === path) throw Object.assign(new Error("private fixture detail"), {code: "ENOENT"});
  });
}

test("a WSL setup missing pkexec records that prerequisite in the historical result without dispatching", async () => {
  missing("/usr/bin/pkexec");
  const {setupSandboxHost, readPassiveSandboxPreparation} = await import("../command-sandbox/host/readiness.js");
  const status = await setupSandboxHost();
  expect(status).toMatchObject({state: "setup_required", platform: "linux"});
  expect(status.message).toContain("WSL");
  expect(status.message).toContain("PolicyKit");
  expect(status.message).toContain("/usr/bin/pkexec");
  expect(status.message).not.toContain("private fixture detail");
  await expect(readPassiveSandboxPreparation()).resolves.toMatchObject({state: "finished", status});
  expect(host.bootstrap).not.toHaveBeenCalled();
  expect(host.run).not.toHaveBeenCalled();
  expect(host.windowsSetup).not.toHaveBeenCalled();
});

test.each([
  ["/usr/bin/pkexec", "pkexec"],
  ["/usr/bin/apt-get", "apt-get"],
  ["/run/systemd/system", "systemd"],
])("native Linux identifies the unavailable %s prerequisite", async (path, reason) => {
  host.facts.mockReturnValue({platform: "linux", kernelRelease: "6.8.0-generic"});
  missing(path);
  const {prepareNativeLinuxSandbox} = await import("../command-sandbox/host/linux-setup.js");
  const result = prepareNativeLinuxSandbox(identity, entry, vi.fn());
  await expect(result).rejects.toThrow(reason);
  await expect(result).rejects.toThrow(/Linux/u);
  await expect(result).rejects.not.toThrow(/WSL/u);
  expect(host.run).not.toHaveBeenCalled();
});

test.each([
  {uid: 0, release: "ID=ubuntu\n", expected: /root|privileged|regular user/iu},
  {uid: 1000, release: "ID=fedora\n", expected: /Debian|Ubuntu/u},
])("rejects unsupported native installation contexts before bootstrap ($uid, $release)", async ({uid, release, expected}) => {
  host.uid.mockReturnValue(uid);
  host.readFile.mockResolvedValue(release);
  const {prepareNativeLinuxSandbox} = await import("../command-sandbox/host/linux-setup.js");
  await expect(prepareNativeLinuxSandbox(identity, entry, vi.fn())).rejects.toThrow(expected);
  expect(host.bootstrap).not.toHaveBeenCalled();
  expect(host.run).not.toHaveBeenCalled();
});

test("a provisionable Linux runtime invokes the existing PolicyKit bootstrap exactly once", async () => {
  const {prepareNativeLinuxSandbox} = await import("../command-sandbox/host/linux-setup.js");
  await prepareNativeLinuxSandbox(identity, entry, vi.fn());
  for (const path of ["/usr/bin/apt-get", "/usr/bin/pkexec", "/run/systemd/system"]) {
    expect(host.access).toHaveBeenCalledWith(path, constants.X_OK);
  }
  expect(host.bootstrap).toHaveBeenCalledExactlyOnceWith(identity, entry, 1000);
  expect(host.run).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({file: "/usr/bin/pkexec", args: ["--disable-internal-agent", "/bin/sh", "-s"]}),
    expect.objectContaining({stage: "guest_bootstrap", input: Buffer.from("fixture bootstrap script")}),
  );
  expect(host.windowsSetup).not.toHaveBeenCalled();
});
