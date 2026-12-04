import { join } from "node:path";
import type { ReportPreparation } from "./preparation-progress.js";
import { bootstrapGuest } from "./bootstrap.js";
import { assertLimaSetupStorage, prepareLimaConfig, rememberLimaFirstDisk, verifiedLimaConfig } from "./lima-installation.js";
import { limaTool } from "./lima-release.js";
import { assertHostDirectory, exists } from "./ownership.js";
import { hostEnvironment, hostHome, limaHome, limaName, runHost, type HostInvocation } from "./process.js";

// Immutable Ubuntu cloud images from Lima's official _images/ubuntu-26.04 catalog.
const images = {
  x64: ["amd64", "x86_64", "5645d0318ad21f643ebb1ac4567514620e9893380b07b0201fda163baa5b7eb5"],
  arm64: ["arm64", "aarch64", "8eb876c2ccc4b6ff89e4a65d511815923b285e04503ba465809bf587f763da24"],
};

export function limaTemplate(identity: string, entry: Buffer, arch = process.arch, nonce = identity): string {
  if (arch !== "x64" && arch !== "arm64") throw new Error("unsupported_architecture");
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(nonce)) throw new Error("lima_config_changed");
  const [imageArch, machine, digest] = images[arch];
  return JSON.stringify({ minimumLimaVersion: "2.0.0", vmType: "vz", arch: machine, cpus: 2, memory: "2GiB", disk: "12GiB",
    images: [{ location: "https://cloud-images.ubuntu.com/releases/resolute/release-20261016/ubuntu-26.04-server-cloudimg-" + imageArch + ".img",
      arch: machine, digest: "sha256:" + digest }],
    plain: true, mounts: [], copyToHost: [], propagateProxyEnv: false,
    portForwards: [{ guestIP: "0.0.0.0", guestIPMustBeZero: false, proto: "any", ignore: true }],
    ssh: { forwardAgent: false, forwardX11: false, loadDotSSHPubKeys: false },
    user: { name: "abot", uid: 1700, home: "/home/abot", shell: "/bin/sh", passwordlessSudo: false },
    // Lima preserves the provision script when it writes lima.yaml. The claim
    // identifies an interrupted create without introducing an unused Lima parameter.
    provision: [{ mode: "system", script: "#!/bin/sh\n# ABot installation " + nonce + "\n" + bootstrapGuest(identity, entry, "lima") }],
  });
}

const stampPath = () => join(hostHome(), "lima-config.json");
const configPath = () => join(limaHome(), limaName, "lima.yaml");
export async function rejectOverrides() {
  for (const name of ["default.yaml", "override.yaml"]) {
    if (await exists(join(limaHome(), "_config", name))) throw new Error("lima_config_changed");
  }
}
export async function inspectLima(file: string, signal?: AbortSignal) {
  const fields = (await runHost({ file, env: hostEnvironment(), args: [
    "list", "--format", "{{.Name}}\n{{.Status}}\n{{.VMType}}\n{{.Dir}}", limaName,
  ] }, { signal, stage: "lima_inspect" })).trim().split("\n");
  if (fields.length !== 4 || fields[0] !== limaName || fields[2] !== "vz" || fields[3] !== join(limaHome(), limaName))
    throw new Error("lima_config_changed");
  return fields[1];
}

export async function limaShell(identity: string, signal?: AbortSignal): Promise<HostInvocation> {
  await assertHostDirectory(limaHome());
  await rejectOverrides();
  await verifiedLimaConfig(stampPath(), configPath(), identity);
  const file = await limaTool();
  if (await inspectLima(file, signal) !== "Running") throw new Error("lima_not_running");
  return { file, env: hostEnvironment(), args: ["--tty=false", "shell", "--start=false", "--workdir=/", limaName] };
}

export async function prepareLima(identity: string, entry: Buffer, report?: ReportPreparation): Promise<void> {
  report?.("lima_tools");
  await assertHostDirectory(limaHome(), true);
  await rejectOverrides();
  const instance = join(limaHome(), limaName);
  await assertLimaSetupStorage(hostHome(), instance, identity);
  const env = hostEnvironment();
  const file = await limaTool(identity, report);
  report?.("lima_configure");
  await prepareLimaConfig(hostHome(), instance, identity, {
    template: nonce => limaTemplate(identity, entry, process.arch, nonce),
    state: () => inspectLima(file),
    stopUnverified: async () => {
      await runHost({file, env, args:["--tty=false", "stop", limaName]}, {timeout:120_000, stage:"lima_stop"});
    },
    create: async template => {
      await assertLimaSetupStorage(hostHome(), instance, identity);
      report?.("lima_create");
      await runHost({ file, env, args: ["--tty=false", "create", "--name=" + limaName, "-"] },
        { input: Buffer.from(template), timeout: 15 * 60_000, stage: "lima_create" });
    },
  });
  report?.("lima_start");
  await assertLimaSetupStorage(hostHome(), instance, identity);
  try { await runHost({ file, env, args: ["--tty=false", "start", limaName] }, { timeout: 20 * 60_000, stage: "lima_start" }); }
  finally { await rememberLimaFirstDisk(hostHome(), instance, identity); }
}
