import type { ChatMessage } from "../../../model-gateway/types.js";
import { CORE_SKILL_READ_MESSAGE_KIND, coreSkillReadSourceRef } from "../../context/core-skill-read-context.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../../context/semantic-compaction/contracts.js";
import { createInheritedReportSource, dependencyResultSourceRef } from "../../context/semantic-compaction/super-dependency-result-source.js";
import type { RoleCallResult } from "../../orchestration/role-calls/contracts.js";
import { isRecord } from "../../validation/strict-record.js";

type SourceIdentity = Readonly<{ sourceRef: string; sourceFingerprint: string }>;
type Coverage = Readonly<{ kind: "guidance" } | { kind: "dependency"; resultRef: string }>;

// Budget probes revisit the same immutable messages and ledger rows.
const guidanceIdentities = new WeakMap<ChatMessage, SourceIdentity>();
const reportFingerprints = new WeakMap<RoleCallResult, string>();

function skillGuidanceIdentity(message: ChatMessage): SourceIdentity | undefined {
  if (message.role !== "user" || Object.keys(message).length !== 2) return;
  const cached = guidanceIdentities.get(message);
  if (cached) return cached;
  let row: unknown;
  try { row = JSON.parse(message.content); } catch { return; }
  if (!isRecord(row) || row.kind !== CORE_SKILL_READ_MESSAGE_KIND || row.purpose !== "skill_guidance" ||
      !isRecord(row.read) || typeof row.read.readId !== "string" ||
      !isRecord(row.document) || typeof row.document.skillId !== "string") return;
  const identity = { sourceRef: coreSkillReadSourceRef(row.read.readId, row.document.skillId),
    sourceFingerprint: hash(JSON.stringify(message)) };
  if (Object.isFrozen(message)) guidanceIdentities.set(message, identity);
  return identity;
}

function visibleReportFingerprint(result: RoleCallResult): string {
  const cached = reportFingerprints.get(result);
  if (cached) return cached;
  const fingerprint = createInheritedReportSource(result).sourceFingerprint;
  if (Object.isFrozen(result)) reportFingerprints.set(result, fingerprint);
  return fingerprint;
}

/** These are the guidance messages and report views admitted to this Reviewer input. */
export function createReviewerCheckpointSourceLookup(params: Readonly<{
  skillGuidanceMessages?: readonly ChatMessage[];
  admittedResults: readonly RoleCallResult[];
}>): (row: SourceIdentity) => Coverage | undefined {
  const guidance = new Map<string, string>();
  for (const message of params.skillGuidanceMessages ?? []) {
    const identity = skillGuidanceIdentity(message);
    if (identity) guidance.set(identity.sourceRef, identity.sourceFingerprint);
  }
  const reports = new Map<string, RoleCallResult>();
  for (const result of params.admittedResults) {
    reports.set(dependencyResultSourceRef(result.resultRef, true), result);
    // Direct checkpoint sources can include metadata absent from the Reviewer's report view.
    if (!result.receipt && result.steeringVersion === undefined)
      reports.set(dependencyResultSourceRef(result.resultRef), result);
  }

  return ({ sourceRef, sourceFingerprint }) => {
    const guidanceFingerprint = guidance.get(sourceRef);
    if (guidanceFingerprint && guidanceFingerprint === sourceFingerprint) return { kind: "guidance" };
    const result = reports.get(sourceRef);
    if (result && visibleReportFingerprint(result) === sourceFingerprint)
      return { kind: "dependency", resultRef: result.resultRef };
  };
}
