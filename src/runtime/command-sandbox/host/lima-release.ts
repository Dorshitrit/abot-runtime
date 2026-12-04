import type { ReportPreparation } from "./preparation-progress.js";
import { recoverSetupStage, withSetupStage } from "./setup-stage.js";
import { downloadPinnedImage } from "./download.js";
import { lstat, mkdir, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { HostOperationError } from "./operation-diagnostics.js";
import { exists } from "./ownership.js";
import { hostEnvironment, hostHome, runHost } from "./process.js";

const version = "2.3.0";
const pins = {
  arm64: ["arm64", "b7af444bd8f91d3c307477e562f2cf3bd7595d62b9429185e4fa841563578cfc"],
  x64: ["x86_64", "d58bc7d6b8158d638720d8c8fdb17eb58527dfead6a29a5b60f48a35ee4a65a6"],
};
// Fixed archives and SHA-256 from https://github.com/lima-vm/lima/releases/tag/v2.3.0
async function acquire(path: string, arch: keyof typeof pins) {
  const [label, digest] = pins[arch];
  const url = "https://github.com/lima-vm/lima/releases/download/v" + version + "/lima-" + version + "-Darwin-" + label + ".tar.gz";
  try {
    await downloadPinnedImage(path, url, digest, 100 * 1024 * 1024,
      ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
  } catch (error) {
    if (error instanceof Error && error.message === "guest_image_invalid") throw error;
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new HostOperationError("lima_download", timedOut ? "host_operation_timed_out" : "host_operation_failed", null,
      (error as NodeJS.ErrnoException | null)?.code);
  }
}

export async function limaTool(installIdentity?: string, report?: ReportPreparation): Promise<string> {
  const architecture = process.arch;
  if (architecture !== "x64" && architecture !== "arm64") throw new Error("unsupported_architecture");
  const directory = join(hostHome(), "lima-" + version);
  const file = join(directory, "bin", "limactl");
  if (installIdentity) await recoverSetupStage(hostHome(), "lima-release", installIdentity);
  if (!await exists(file) && installIdentity) {
    await withSetupStage(hostHome(), "lima-release", installIdentity, async stage => {
      const archive = join(stage, "release.tar.gz"), extracted = join(stage, "files");
      await mkdir(extracted, { mode: 0o700 });
      report?.("lima_download");
      await acquire(archive, architecture);
      report?.("lima_extract");
      await runHost({ file: "/usr/bin/tar", env: hostEnvironment(), args: ["-xzf", archive, "--no-same-owner", "-C", extracted] },
        { timeout: 180_000, stage: "lima_extract" });
      await rename(extracted, directory);
    });
  }
  const stat = await lstat(file);
  if (await realpath(file) !== file || !stat.isFile() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0 || (stat.mode & 0o100) === 0) throw new Error("lima_tools_untrusted");
  return file;
}
