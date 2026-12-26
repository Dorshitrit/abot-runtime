import type { SandboxExclusion } from "../../../plugin-contract/command-sandbox.js";
import { isSandboxReceiptPath } from "../../../plugin-contract/sandbox-writeback.js";
import { workspaceLimits, type WorkspaceOmissions } from "./contracts.js";
import { omissionForName, protectedWorkspaceText } from "./policy.js";

type Reason = SandboxExclusion["reason"];
const sampleLimit = 4;

function canSample(stage: SandboxExclusion["stage"], reason: Reason | keyof WorkspaceOmissions):
  reason is "oversized" | "unsupportedName" | "binary" {
  return reason === "oversized" || (stage === "export" && (reason === "unsupportedName" || reason === "binary"));
}

// An input can fail the name check before host protection and ignore rules run.
// Only oversized inputs have already passed those checks. Never sample protected entries.
function reportablePath(path: unknown, reason: Reason): path is string {
  if (!isSandboxReceiptPath(path) || /[\p{Cc}\p{Cf}]/u.test(path) || protectedWorkspaceText(path)) return false;
  const parts = path.split("/");
  if (parts.length > workspaceLimits.depth || parts.some(part => part.startsWith("."))) return false;
  const expected = reason === "unsupportedName" ? "unsupportedName" : undefined;
  return parts.every((part, index) => omissionForName(part) === (index === parts.length - 1 ? expected : undefined));
}

function group(stage: SandboxExclusion["stage"], reason: Reason, count: number, paths: string[]): SandboxExclusion {
  return {stage, reason, count, ...(paths.length ? {paths} : {}),
    ...(reason === "oversized" ? {maxBytes: workspaceLimits.fileBytes} : {})};
}

/** Retain counts for every reason, and only a few safe examples for actionable failures. */
export function collectExclusions(stage: SandboxExclusion["stage"]) {
  const omitted: WorkspaceOmissions = {protectedPath: 0, ignored: 0, special: 0, linked: 0,
    binary: 0, secretContent: 0, unsupportedName: 0, dependencyTree: 0, oversized: 0};
  const samples = {oversized: [] as string[], unsupportedName: [] as string[], binary: [] as string[]};
  function add(reason: keyof WorkspaceOmissions, path: string) {
    ++omitted[reason];
    if (!canSample(stage, reason)) return;
    const names = samples[reason];
    if (names.length < sampleLimit && reportablePath(path, reason)) names.push(path);
  }
  function details(): SandboxExclusion[] {
    const {protectedPath, secretContent, ...rest} = omitted;
    const counts = {...rest, protected: protectedPath + secretContent};
    const entries: SandboxExclusion[] = [];
    for (const reason of Object.keys(counts) as Reason[]) {
      const paths = canSample(stage, reason) ? samples[reason] : [];
      if (counts[reason]) entries.push(group(stage, reason, counts[reason], paths));
    }
    return entries;
  }
  return {add, omitted, details};
}

const exportReasons = new Set<Reason>(["oversized", "unsupportedName", "binary", "protected", "special", "linked", "dependencyTree"]);

/** A guest can omit this field. Never let malformed diagnostics affect file delivery or forward unknown fields. */
export function readExportExclusions(value: unknown, omitted: number): SandboxExclusion[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > exportReasons.size) return;
  const entries: SandboxExclusion[] = [];
  let total = 0;
  for (const item of value) {
    const {stage, reason, count, paths} = item ?? {};
    if (stage !== "export" || !exportReasons.has(reason) || entries.some(entry => entry.reason === reason) ||
        !Number.isSafeInteger(count) || count <= 0 || count > omitted) return;
    const examples = Array.isArray(paths) && canSample("export", reason)
      ? paths.slice(0, Math.min(count, sampleLimit)).filter(path => reportablePath(path, reason)) : [];
    entries.push(group("export", reason, count, examples));
    total += count;
  }
  return total === omitted ? entries : undefined;
}
