import { beforeEach, expect, test, vi } from "vitest";
import { installedWsl } from "../command-sandbox/host/wsl-installation.js";
import { assertHostDirectory } from "../command-sandbox/host/ownership.js";
import { runHost } from "../command-sandbox/host/process.js";
import { wslShell } from "../command-sandbox/host/wsl.js";
import { wslAccountReadOnlyCheck } from "../command-sandbox/host/wsl-account.js";

vi.mock("../command-sandbox/host/wsl-installation.js", () => ({
  installedWsl: vi.fn(),
  ensureImportedWsl: vi.fn(),
}));
vi.mock("../command-sandbox/host/ownership.js", () => ({
  assertHostDirectory: vi.fn(),
}));
vi.mock("../command-sandbox/host/process.js", () => ({
  runHost: vi.fn(),
  hostHome: () => "/fixture",
  hostEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
  systemTool: (name: string) => "C:\\Windows\\System32\\" + name,
  wslName: "ABot-Sandbox",
  guestPath: "/usr/local/lib/abot-sandbox/guest.cjs",
}));
const guid = "{12345678-1234-1234-1234-123456789abc}";
const installationPath = "C:\\fixture\\wsl";
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(installedWsl).mockResolvedValue({
    path: installationPath,
    id: guid,
  });
  vi.mocked(assertHostDirectory).mockResolvedValue();
  vi.mocked(runHost).mockResolvedValueOnce("WSL version: 3.0.5\n")
    .mockResolvedValueOnce([guid, "2", installationPath, ""].join("\n"));
});
test("inspects the account as nobody after ownership validation and before returning an abot invocation", async () => {
  vi.mocked(runHost).mockResolvedValueOnce("");
  const signal = new AbortController().signal;
  const invocation = await wslShell("identity", signal);
  expect(assertHostDirectory).toHaveBeenCalledExactlyOnceWith(installationPath);
  expect(runHost).toHaveBeenCalledTimes(3);
  expect(vi.mocked(runHost).mock.calls[0]).toMatchObject([{args: ["--version"]}, {stage: "wsl_version", signal}]);
  const [probe, options] = vi.mocked(runHost).mock.calls[2]!;
  expect(probe.args).toEqual([
    "--distribution",
    "ABot-Sandbox",
    "--user",
    "root",
    "--cd",
    "/",
    "--exec",
    // WSL enters as root so a stopped guest does not wait for a user session; the check itself runs as nobody.
    "/usr/bin/setpriv",
    "--reuid=65534",
    "--regid=65534",
    "--clear-groups",
    "--no-new-privs",
    "/bin/sh",
    "-s",
  ]);
  expect(options).toMatchObject({ stage: "wsl_account_prelogin", signal });
  expect(options!.input!.toString()).toBe(
    "set -eu\nexport PATH=/usr/sbin:/usr/bin:/sbin:/bin\n" +
      wslAccountReadOnlyCheck,
  );
  expect(invocation.args).toEqual([
    "--distribution",
    "ABot-Sandbox",
    "--user",
    "abot",
    "--cd",
    "/",
    "--exec",
  ]);
  expect(
    vi
      .mocked(runHost)
      .mock.calls.some(([command]) => command.args.includes("abot")),
  ).toBe(false);
});
test("stopped readiness retains its failure and does not invoke the account probe", async () => {
  vi.mocked(runHost).mockResolvedValueOnce("");
  await expect(wslShell("identity", undefined, true)).rejects.toThrow(
    "wsl_guest_stopped",
  );
  expect(runHost).toHaveBeenCalledTimes(3);
  expect(vi.mocked(runHost).mock.calls[2]![1]).toMatchObject({
    stage: "wsl_running",
  });
});
test("running readiness preserves the exact account conflict error without invoking abot", async () => {
  const failure = new Error("ABOT_WSL_ACCOUNT_CONFLICT");
  vi.mocked(runHost)
    .mockResolvedValueOnce("ABot-Sandbox\n")
    .mockRejectedValueOnce(failure);
  await expect(wslShell("identity", undefined, true)).rejects.toBe(failure);
  expect(
    vi.mocked(runHost).mock.calls.map(([, options]) => options?.stage),
  ).toEqual(["wsl_version", "wsl_registration", "wsl_running", "wsl_account_prelogin"]);
  expect(vi.mocked(runHost).mock.calls.at(-1)![0].args).toEqual(expect.arrayContaining(["root", "--reuid=65534", "--regid=65534"]));
});

test.each([true, false])("an unsafe WSL cannot inspect or wake an existing guest (runningOnly=%s)", async runningOnly => {
  vi.mocked(runHost).mockReset().mockResolvedValueOnce("WSL version: 2.9.2.1024\nKernel version: 6.6.87-test");
  await expect(wslShell("identity", undefined, runningOnly)).rejects.toThrow("wsl_update_required");
  expect(runHost).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runHost).mock.calls[0]![0].args).toEqual(["--version"]);
  expect(installedWsl).not.toHaveBeenCalled();
  expect(assertHostDirectory).not.toHaveBeenCalled();
});
