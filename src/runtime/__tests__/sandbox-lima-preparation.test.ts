import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { sha256 } from "../command-sandbox/host/bootstrap.js";
import { downloadPinnedImage } from "../command-sandbox/host/download.js";
import { limaShell, limaTemplate, prepareLima } from "../command-sandbox/host/lima.js";
import { hostHome, limaHome, limaName, runHost } from "../command-sandbox/host/process.js";

vi.mock("../command-sandbox/host/lima-release.js", () => ({ limaTool: async () => "fixture-limactl" }));
vi.mock("../command-sandbox/host/download.js", () => ({ downloadPinnedImage: vi.fn() }));
vi.mock("../command-sandbox/host/process.js", async importOriginal => ({
  ...await importOriginal<typeof import("../command-sandbox/host/process.js")>(),
  hostHome: vi.fn(), limaHome: vi.fn(), hostEnvironment: () => ({}), runHost: vi.fn(),
}));
const identity = "1".repeat(64), nonce = "2".repeat(32), entry = Buffer.from("guest fixture");
let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  vi.resetAllMocks();
});

test.each(["arm64", "x64"] as const)("the %s guest uses the Lima mode required to disable passwordless sudo", arch => {
  const config = JSON.parse(limaTemplate(identity, entry, arch, nonce));
  expect(config).toMatchObject({ plain: true, user: { passwordlessSudo: false } });
});

test("Lima templates carry their recovery claim in the provision script on both supported architectures", () => {
  for (const arch of ["arm64", "x64"] as const) {
    const config = JSON.parse(limaTemplate(identity, entry, arch, nonce));
    expect(config).not.toHaveProperty("param.ABotInstallId");
    expect(config.provision[0].script).toContain("# ABot installation " + nonce + "\n");
    expect(config).toMatchObject({ vmType: "vz", mounts: [], copyToHost: [], user: { passwordlessSudo: false } });
  }
  expect(() => limaTemplate(identity, entry, "arm64", "invalid claim")).toThrow("lima_config_changed");
});

test("Prepare retries a prior create intent with no instance and verifies the saved config before opening the guest", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "abot-lima-retry-")));
  const home = join(root, "lima"), instance = join(home, limaName), config = join(instance, "lima.yaml");
  vi.mocked(hostHome).mockReturnValue(root);
  vi.mocked(limaHome).mockReturnValue(home);
  const intent = join(root, "lima-create.json");
  await writeFile(intent, JSON.stringify({ identity, nonce }), { mode: 0o600 });
  let state = "Stopped";
  vi.mocked(runHost).mockImplementation(async (invocation, options) => {
    if (invocation.file !== "fixture-limactl") throw new Error("unexpected fixture program");
    if (invocation.args.includes("create")) {
      expect(options?.stage).toBe("lima_create");
      // VM type and mounts come from the template. CLI overrides would send the embedded script through Lima's line editor.
      expect(invocation.args).toEqual(["--tty=false", "create", "--name=" + limaName, "-"]);
      const template = options!.input!.toString("utf8");
      expect(JSON.parse(template).provision[0].script).toContain("# ABot installation " + nonce + "\n");
      await mkdir(instance, { mode: 0o700 });
      await writeFile(config, template, { mode: 0o600 });
    } else if (invocation.args.includes("list")) {
      expect(options?.stage).toBe("lima_inspect");
      return [limaName, state, "vz", instance].join("\n");
    } else if (invocation.args.includes("start")) {
      expect(options?.stage).toBe("lima_start");
      state = "Running";
    } else throw new Error("unexpected fixture command");
    return "";
  });
  await prepareLima(identity, entry);
  expect(JSON.parse(await readFile(intent, "utf8"))).toMatchObject({identity, nonce});
  await expect(limaShell(identity)).resolves.toMatchObject({ file: "fixture-limactl" });
  await writeFile(config, "changed");
  await expect(limaShell(identity)).rejects.toThrow("lima_config_changed");
});

// Opt in with the path to a local limactl. Only the create command runs, in temporary storage.
const testLimactl = process.env.ABOT_TEST_LIMACTL;
test.skipIf(process.platform !== "darwin" || !testLimactl)("Lima creates a stopped instance from a template over 64 KiB", async () => {
  root = await mkdtemp("/private/tmp/abot-lc-");
  const home = join(root, "lima"), imagePath = join(root, "blank.raw");
  const image = Buffer.alloc(1024 * 1024);
  await writeFile(imagePath, image);
  vi.mocked(hostHome).mockReturnValue(root);
  vi.mocked(limaHome).mockReturnValue(home);
  const env = { HOME: root, LIMA_HOME: home, TMPDIR: root, XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C", SSH: "/usr/bin/ssh" };
  const profile = `(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (subpath "${root}") (literal "/dev/null"))`;
  function invoke(args: string[], input?: string) {
    const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, testLimactl!, ...args],
      { env, cwd: env.HOME, input, encoding: "utf8", timeout: 15_000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.slice(-1200));
    return result.stdout;
  }
  vi.mocked(runHost).mockImplementation(async ({ args }, options) => {
    if (args[0] === "list") return invoke(args);
    if (args[0] === "--tty=false" && args[1] === "start") return ""; // Never boot a guest.
    expect(args.slice(0, 2)).toEqual(["--tty=false", "create"]);
    const config = JSON.parse(options!.input!.toString("utf8"));
    config.images = [{ ...config.images[0], location: imagePath, digest: "sha256:" + sha256(image) }];
    config.disk = "16MiB";
    const template = JSON.stringify(config);
    expect(Buffer.byteLength(template)).toBeGreaterThan(64 * 1024);
    invoke(args, template);
    const saved = parse(await readFile(join(home, limaName, "lima.yaml"), "utf8"));
    expect(saved).toMatchObject({ vmType: "vz", plain: true, mounts: [], user: { passwordlessSudo: false } });
    expect(sha256(saved.provision[0].script)).toBe(sha256(config.provision[0].script));
    return "";
  });
  await prepareLima(identity, Buffer.alloc(64 * 1024, 65));
  expect(invoke(["list", "--format", "{{.Status}}", limaName]).trim()).toBe("Stopped");
});

test("release download and extraction errors identify the operation without running a host program", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "abot-lima-release-")));
  vi.mocked(hostHome).mockReturnValue(root);
  const { limaTool } = await vi.importActual<typeof import("../command-sandbox/host/lima-release.js")>("../command-sandbox/host/lima-release.js");
  vi.mocked(downloadPinnedImage).mockRejectedValueOnce(new TypeError("unavailable private URL"));
  await expect(limaTool(identity)).rejects.toMatchObject({ stage: "lima_download", message: "host_operation_failed" });
  expect(runHost).not.toHaveBeenCalled();
  vi.mocked(downloadPinnedImage).mockResolvedValueOnce(undefined);
  vi.mocked(runHost).mockRejectedValueOnce(new Error("fixture extraction failed"));
  await expect(limaTool(identity)).rejects.toThrow("fixture extraction failed");
  expect(runHost).toHaveBeenCalledWith(expect.objectContaining({ file: "/usr/bin/tar" }), expect.objectContaining({ stage: "lima_extract" }));
});
