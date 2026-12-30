import type {
  SandboxCommandFailure,
  SandboxExclusion,
  SandboxWorkspaceReceipt,
} from "../../../src/plugin-sdk/index.js";
import { isWorkFolderFailure, workFolderFailureMessage } from "../../../src/plugin-sdk/work-folder-writeback.js";
import type { ExecProcessSnapshot } from "./types.js";

const reasons: Record<SandboxExclusion["reason"], [string, string]> = {
  oversized: ["file", "files"],
  unsupportedName: ["entry with an unsupported name", "entries with unsupported names"],
  binary: ["binary file", "binary files"],
  protected: ["protected entry", "protected entries"],
  ignored: ["ignored entry", "ignored entries"],
  linked: ["linked entry", "linked entries"],
  special: ["special entry", "special entries"],
  dependencyTree: ["dependency folder", "dependency folders"],
};

export function isSandboxEntryCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 24_000;
}

// The host screens sensitive names. An error or restored snapshot may only supply printable relative examples.
function isRelativeExample(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 160) return false;
  if (/^[a-z]:|[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/iu.test(path)) return false;
  return path.split("/").every(part => part.length > 0 && !part.startsWith("."));
}

function isFileSizeLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isSandboxExclusion(value: unknown): value is SandboxExclusion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some(key => !["stage", "reason", "count", "paths", "maxBytes"].includes(key))) return false;
  const {stage, reason, count, paths, maxBytes} = value as Record<string, unknown>;
  if (stage !== "input" && stage !== "export") return false;
  if (typeof reason !== "string" || !Object.hasOwn(reasons, reason)) return false;
  if (!isSandboxEntryCount(count) || !count) return false;
  if (maxBytes !== undefined && (reason !== "oversized" || !isFileSizeLimit(maxBytes))) return false;
  if (paths === undefined) return true;
  const examplesAllowed = reason === "oversized" || (stage === "export" && (reason === "unsupportedName" || reason === "binary"));
  if (!examplesAllowed || !Array.isArray(paths) || paths.length > Math.min(count, 4)) return false;
  return [...paths].every(isRelativeExample);
}

export function isSandboxExclusionList(
  value: unknown, inputs: number, outputs: number,
): value is readonly SandboxExclusion[] {
  if (!Array.isArray(value) || value.length > 2 * Object.keys(reasons).length) return false;
  const remaining = {input: inputs, export: outputs};
  const seen = new Set<string>();
  for (const item of value) {
    if (!isSandboxExclusion(item)) return false;
    const group = item.stage + "/" + item.reason;
    if (seen.has(group) || item.count > remaining[item.stage]) return false;
    seen.add(group);
    remaining[item.stage] -= item.count;
  }
  return true;
}

export function sandboxFailureDiagnostics(error: unknown): Pick<ExecProcessSnapshot, "workspace" | "sandboxWritebackWithheld"> {
  if (!(error instanceof Error)) return {};
  if (error.message === "sandbox_sync_destination_omitted")
    return {sandboxWritebackWithheld: true, workspace: withheldWorkspaceReceipt(error)};
  return isWorkFolderFailure(error.message) ? {sandboxWritebackWithheld: error.message} : {};
}

export function completedWorkspaceReceipt(
  {directoriesChanged, exclusions, ...receipt}: SandboxWorkspaceReceipt, sandboxed: boolean,
): SandboxWorkspaceReceipt {
  const hostChangedDirectories = sandboxed && directoriesChanged === true && !receipt.temporary;
  return {
    ...receipt,
    ...(hostChangedDirectories ? {directoriesChanged} : {}),
    ...(isSandboxExclusionList(exclusions, receipt.excludedInputs, receipt.excludedOutputs) ? {exclusions} : {}),
  };
}

/** A failed export carries observations only, never a confirmed write or a download. */
function withheldWorkspaceReceipt(error: SandboxCommandFailure): SandboxWorkspaceReceipt | undefined {
  if (!error.workspace) return;
  const {includedFiles, excludedInputs, excludedOutputs, exclusions} = error.workspace;
  if (![includedFiles, excludedInputs, excludedOutputs].every(isSandboxEntryCount) || !excludedOutputs) return;
  const counts = {includedFiles, excludedInputs, excludedOutputs};
  if (!isSandboxExclusionList(exclusions, excludedInputs, excludedOutputs)) return counts;
  return {...counts, exclusions};
}

function sizeLimit({reason, maxBytes}: SandboxExclusion): string {
  if (reason !== "oversized") return "";
  if (!maxBytes) return " over the size limit";
  const size = maxBytes % 1_048_576 === 0 ? `${maxBytes / 1_048_576} MiB` : `${maxBytes} bytes`;
  return ` over the ${size} limit`;
}

function excludedEntries(item: SandboxExclusion, compact = false): string {
  const {reason, count, paths} = item;
  const label = reasons[reason][count === 1 ? 0 : 1];
  const description = `${count} ${label}${sizeLimit(item)}`;
  if (!paths?.length) return description;
  const names = compact ? paths.slice(0, 1) : paths;
  const examples = names.map(name => JSON.stringify(name)).join(", ");
  return `${description} (${names.length < count ? "including " : ""}${examples})`;
}

function describeExclusion(item: SandboxExclusion, compact = false): string {
  const source = item.stage === "input" ? "The sandbox copy excluded" : "The sandbox could not export";
  return `${source} ${excludedEntries(item, compact)}.`;
}

export function sandboxFileLimitMessage({exclusion}: SandboxCommandFailure): string {
  if (!isSandboxExclusion(exclusion) || exclusion.stage !== "input" || exclusion.reason !== "oversized")
    return "The command did not start. The workspace exceeds the sandbox file count or size limit.";
  return `The command did not start. The sandbox could not copy ${excludedEntries(exclusion)}.`;
}

export function sandboxResultDiagnostics(snapshot: ExecProcessSnapshot) {
  const reason = snapshot.terminationReason === "sandbox_failed" && snapshot.sandboxWritebackWithheld;
  const withheld = reason === true;
  const message = withheld
    ? "The sandbox withheld automatic writeback to prevent data loss. A file was removed in the sandbox and some output could not be exported. No changes were applied."
    : workFolderFailureMessage(reason);
  const groups = snapshot.workspace?.exclusions ?? [];
  const stage = withheld ? "export" : "input";
  const relevant = groups.filter(item => item.stage === stage);
  const primary = relevant.find(item => item.paths?.length) ?? relevant.find(item => item.reason !== "dependencyTree")
    ?? relevant[0] ?? (withheld ? undefined : groups[0]);
  return {
    message,
    lines: [...(message ? [message] : []), ...groups.map(item => describeExclusion(item))],
    failureDetail: primary ? describeExclusion(primary, true) : undefined,
  };
}
