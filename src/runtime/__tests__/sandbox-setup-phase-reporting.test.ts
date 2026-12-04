import { beforeEach, expect, test, vi } from "vitest";
import { prepareLima } from "../command-sandbox/host/lima.js";
import { prepareWsl } from "../command-sandbox/host/wsl.js";

const fixture = vi.hoisted(() => ({installed: false, version: "", events: [] as string[],
  guid: "{12345678-1234-1234-1234-123456789abc}", distribution: "C:\\fixture\\distribution"}));

vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(), writeFile: vi.fn(), rename: vi.fn(), realpath: (path: string) => path,
  lstat: () => ({isFile: () => true, mode: 0o700, uid: process.getuid?.()}),
}));
vi.mock("../command-sandbox/host/download.js", () => ({
  downloadPinnedImage: async () => { fixture.events.push("fetch"); },
}));
vi.mock("../command-sandbox/host/setup-stage.js", () => ({
  recoverSetupStage: vi.fn(), withSetupStage: (_home: string, _kind: string, _identity: string,
    action: (stage: string) => Promise<void>) => action("/fixture/stage"),
}));
vi.mock("../command-sandbox/host/ownership.js", () => ({
  assertHostDirectory: vi.fn(), exists: (path: string) => fixture.installed && path.endsWith("limactl"),
}));
vi.mock("../command-sandbox/host/lima-installation.js", () => ({
  assertLimaSetupStorage: vi.fn(), rememberLimaFirstDisk: vi.fn(),
  prepareLimaConfig: async (_directory: string, _instance: string, _identity: string, ops: {create(template: string): Promise<void>}) => {
    if (!fixture.installed) await ops.create("fixture");
  },
}));
vi.mock("../command-sandbox/host/wsl-installation.js", () => ({
  ensureImportedWsl: async (_home: string, _identity: string, _digest: string, ops: {import(path: string): Promise<void>}) => {
    if (!fixture.installed) await ops.import(fixture.distribution);
  },
  installedWsl: () => ({id: fixture.guid, path: fixture.distribution}),
}));
vi.mock("../command-sandbox/host/wsl-storage.js", () => ({prepareWslImportStorage: vi.fn()}));
vi.mock("../command-sandbox/host/bootstrap.js", () => ({bootstrapGuest: () => "fixture", wslConfiguration: "fixture"}));
vi.mock("../command-sandbox/host/process.js", () => ({
  hostHome: () => "/fixture", limaHome: () => "/fixture/lima", limaName: "fixture", wslName: "fixture",
  hostEnvironment: () => ({SystemRoot: "C:\\Windows"}), systemTool: (file: string) => file,
  runHost: async (_invocation: unknown, options: {stage: string}) => {
    fixture.events.push("run " + options.stage);
    if (options.stage === "wsl_version") return fixture.version;
    return options.stage === "wsl_registration" ? [fixture.guid, "2", fixture.distribution].join("\n") : "";
  },
}));
const report = (stage: string) => { fixture.events.push(stage); };
beforeEach(() => {
  fixture.installed = false;
  fixture.version = "WSL version: 2.9.3\r\nKernel version: 6.6.87-test";
  fixture.events.length = 0;
});

test("Lima progress follows real setup operations, omitting download and creation for an existing VM", async () => {
  await prepareLima("identity", Buffer.alloc(0), report);
  expect(fixture.events).toEqual(["lima_tools", "lima_download", "fetch", "lima_extract", "run lima_extract",
    "lima_configure", "lima_create", "run lima_create", "lima_start", "run lima_start"]);
  fixture.installed = true;
  fixture.events.length = 0;
  await prepareLima("identity", Buffer.alloc(0), report);
  expect(fixture.events).toEqual(["lima_tools", "lima_configure", "lima_start", "run lima_start"]);
});

test("WSL reports download, image preparation and import only while those steps are performed", async () => {
  await prepareWsl("identity", Buffer.alloc(0), report);
  const checks = ["wsl_check", "run wsl_version"];
  const install = ["wsl_start", "run wsl_version", "run wsl_registration", "run wsl_account_prelogin", "wsl_install", "run guest_bootstrap"];
  expect(fixture.events).toEqual([...checks, "wsl_download", "fetch", "wsl_image", "run wsl_image_repack", "run wsl_image_configuration",
    "wsl_import", "run wsl_import", ...install]);
  fixture.installed = true;
  fixture.events.length = 0;
  await prepareWsl("identity", Buffer.alloc(0), report);
  expect(fixture.events).toEqual([...checks, ...install]);
});

test.each([
  "WSL version: 2.6.3\r\nKernel version: 6.6.87-test",
  "Kernel version: 6.6.87-test\r\nWSLg version: 3.1.0",
  "WSL version: unknown\r\nWindows version: 10.0.26220.9739",
])("an old or unverifiable WSL stops Prepare before downloading or opening the guest", async version => {
  fixture.version = version;
  await expect(prepareWsl("identity", Buffer.alloc(0), report)).rejects.toThrow("wsl_update_required");
  expect(fixture.events).toEqual(["wsl_check", "run wsl_version"]);
});

test.each([
  "Version de WSL : 2.9.3.1024\r\nVersion du noyau : 6.6.87-test",
  Buffer.from("WSL-Version: 2.10.0.1024\r\nKernelversion: 6.6.87-test", "utf16le").toString("utf8"),
])("Prepare accepts a supported localized WSL product version", async version => {
  fixture.version = version;
  fixture.installed = true;
  await prepareWsl("identity", Buffer.alloc(0), report);
  expect(fixture.events).toContain("run guest_bootstrap");
});
