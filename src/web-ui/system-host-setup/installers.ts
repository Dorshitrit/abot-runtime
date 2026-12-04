import JSZip from "jszip";
import {
  validateCompanionInstaller,
  type CompanionInstallerInput,
  type InstallerDownload,
} from "./installer-contract.js";
import { renderMacCompanionScript } from "./companion-macos.js";
import { renderLinuxCompanionScript } from "./companion-linux.js";

export { InstallerInputError } from "./installer-contract.js";

export async function renderCompanionInstaller(
  raw: CompanionInstallerInput,
): Promise<InstallerDownload> {
  const input = validateCompanionInstaller(raw);
  if (input.platform === "linux")
    return {
      filename: "ABot-Connect-Computer-Linux.sh",
      mimeType: "application/x-sh",
      contentBase64: Buffer.from(
        renderLinuxCompanionScript(input),
        "utf8",
      ).toString("base64"),
    };
  const zip = new JSZip();
  zip.file("ABot-Connect-Computer.command", renderMacCompanionScript(input), {
    unixPermissions: 0o100755,
  });
  return {
    filename: "ABot-Connect-Computer-macOS.zip",
    mimeType: "application/zip",
    contentBase64: await zip.generateAsync({
      type: "base64",
      platform: "UNIX",
      compression: "DEFLATE",
    }),
  };
}
