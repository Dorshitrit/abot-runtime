import { isSandboxReceiptPath, sandboxPathsPerOutcome, sandboxWriteOutcomes, type SandboxRemainingChanges, type SandboxWriteOutcome } from "../plugin-contract/sandbox-writeback.js";
import type { SandboxCommandResult } from "../plugin-contract/command-sandbox.js";

export function isConfirmedSandboxWriteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isFileCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isSandboxRemainingChanges(value: unknown, appliedFiles?: unknown): value is SandboxRemainingChanges {
  if (!value || typeof value !== "object" || !("patchOnly" in value) || !("other" in value)) return false;
  if (!isFileCount(value.patchOnly) || !isFileCount(value.other)) return false;
  if (!isConfirmedSandboxWriteCount(value.patchOnly + value.other)) return false;
  if (!("unconfirmed" in value)) return !("paths" in value);
  if (!isFileCount(value.unconfirmed) || value.unconfirmed > value.other) return false;
  if (!("paths" in value)) return true;
  if (!value.paths || typeof value.paths !== "object" || Array.isArray(value.paths)) return false;
  const limits = {applied: isConfirmedSandboxWriteCount(appliedFiles) ? appliedFiles : 0, "patch-only": value.patchOnly,
    pending: value.other - value.unconfirmed, unconfirmed: value.unconfirmed};
  const seen = new Set<string>();
  for (const [key, names] of Object.entries(value.paths)) {
    const state = sandboxWriteOutcomes.find(outcome => outcome === key);
    if (!state || !Array.isArray(names) || names.length > Math.min(limits[state], sandboxPathsPerOutcome)) return false;
    for (const name of names) {
      if (!isSandboxReceiptPath(name) || seen.has(name)) return false;
      seen.add(name);
    }
  }
  return true;
}

type WriteReceipt = Pick<SandboxCommandResult, "workspace" | "appliedFiles" | "changeSetId">;

export function confirmedSandboxProjectWrites(receipt: WriteReceipt): number | undefined {
  if (receipt.workspace?.temporary) return undefined;
  return isConfirmedSandboxWriteCount(receipt.appliedFiles) ? receipt.appliedFiles : undefined;
}

function namedFiles(changes: SandboxRemainingChanges | undefined, state: SandboxWriteOutcome, count: number): string {
  const names = changes?.paths?.[state];
  if (!names?.length) return "";
  const listed = names.map(name => JSON.stringify(name)).join(", ");
  return " (" + listed + (names.length < count ? ", others in the file panel" : "") + ")";
}

function outstandingSummary(changes: SandboxRemainingChanges | undefined, id: string): string {
  const lines: string[] = [];
  if (!changes) {
    lines.push("The host has not confirmed the remaining project writes. Review the changed files in this reply.");
  } else {
    const {patchOnly, other, unconfirmed} = changes;
    if (patchOnly) {
      const subject = patchOnly === 1 ? "1 file change was" : patchOnly + " file changes were";
      lines.push(subject + " not applied to the project and " + (patchOnly === 1 ? "is" : "are") +
        " available only as a downloadable patch" + namedFiles(changes, "patch-only", patchOnly) + ".");
    }
    if (unconfirmed === undefined && other) lines.push("Check this reply for the status of " + other + (other === 1 ? " other change." : " other changes."));
    const pending = unconfirmed === undefined ? 0 : other - unconfirmed;
    if (pending) lines.push(pending + (pending === 1 ? " file change is" : " file changes are") +
      " awaiting review and " + (pending === 1 ? "has" : "have") + " not been applied to the project" + namedFiles(changes, "pending", pending) + ".");
    if (unconfirmed) lines.push("The host could not confirm the write outcome for " + unconfirmed +
      (unconfirmed === 1 ? " file change" : " file changes") + namedFiles(changes, "unconfirmed", unconfirmed) +
      ". Check the original before repeating the command.");
  }
  return lines.join(" ") + " Change set: " + id + ".";
}

/** Only host-confirmed project writes establish a project mutation. */
export function projectSandboxWriteReceipt(result: WriteReceipt) {
  const lines: string[] = [];
  const count = confirmedSandboxProjectWrites(result);
  const remaining = result.changeSetId && !result.workspace?.temporary &&
    isSandboxRemainingChanges(result.workspace?.remainingChanges, count) ? result.workspace.remainingChanges : undefined;
  if (count) {
    lines.push("ABot wrote " + count + (count === 1 ? " file" : " files") + " to the selected project" + namedFiles(remaining, "applied", count) + ".");
  }
  if (result.workspace?.temporary) {
    lines.push(result.changeSetId
      ? "Files were saved in the temporary workspace. Download them from this reply. Snapshot ID: " + result.changeSetId + "."
      : "The command ran in a temporary workspace.");
  } else if (result.changeSetId) {
    lines.push(outstandingSummary(remaining, result.changeSetId));
  }
  const summary = lines.join(" ");
  const fileReceiptId = result.workspace?.fileReceiptId;
  const changeSetId = result.changeSetId;
  const sandboxFiles = fileReceiptId || changeSetId ? {
    source: "local", temporary: result.workspace?.temporary === true,
    ...(fileReceiptId ? {fileReceiptId} : {}), ...(changeSetId ? {changeSetId} : {}),
  } : undefined;
  return {
    ...(summary ? { change: { content: summary } } : {}),
    data: {
      ...(sandboxFiles ? {eventMeta: {sandboxFiles}} : {}),
      ...(count ? { appliedFiles: count, mutationEvidence: true } : {}),
      ...(result.changeSetId ? { changeSetId: result.changeSetId } : {}),
    },
  };
}
