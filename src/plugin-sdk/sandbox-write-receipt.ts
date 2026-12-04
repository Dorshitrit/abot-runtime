import type { SandboxCommandResult } from "../plugin-contract/command-sandbox.js";

export function isConfirmedSandboxWriteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type WriteReceipt = Pick<SandboxCommandResult, "workspace" | "appliedFiles" | "changeSetId">;

export function confirmedSandboxProjectWrites(receipt: WriteReceipt): number | undefined {
  if (receipt.workspace?.temporary) return undefined;
  return isConfirmedSandboxWriteCount(receipt.appliedFiles) ? receipt.appliedFiles : undefined;
}

/** Only host-confirmed project writes establish a project mutation. */
export function projectSandboxWriteReceipt(result: WriteReceipt) {
  const lines: string[] = [];
  const count = confirmedSandboxProjectWrites(result);
  if (count) {
    lines.push("ABot wrote " + count + (count === 1 ? " file" : " files") + " to the selected project.");
  }
  if (result.workspace?.temporary) {
    lines.push(result.changeSetId
      ? "Files were saved in the temporary workspace. Download them from this reply. Snapshot ID: " + result.changeSetId + "."
      : "The command ran in a temporary workspace.");
  } else if (result.changeSetId) {
    lines.push("Review the changed files in this reply. Change set: " + result.changeSetId + ".");
  }
  const summary = lines.join(" ");
  const fileReceiptId = result.workspace?.fileReceiptId;
  const changeSetId = result.changeSetId;
  const sandboxFiles = fileReceiptId || changeSetId ? {
    source: "local", temporary: result.workspace?.temporary === true,
    ...(fileReceiptId ? {fileReceiptId} : {}), ...(changeSetId ? {changeSetId} : {}),
  } : undefined;
  return {
    summary,
    data: {
      ...(sandboxFiles ? {eventMeta: {sandboxFiles}} : {}),
      ...(count ? { appliedFiles: count, mutationEvidence: true, mutationGrounding: summary } : {}),
      ...(result.changeSetId ? { changeSetId: result.changeSetId } : {}),
    },
  };
}
