import { PayloadEvidenceRequiredError } from "../../capabilities/payload-evidence-required.js";
import { randomBytes } from "node:crypto";
import { hasDuplicateJsonObjectMembers } from "../../model/json-object-members.js";
import type { ExecutionAgentDecisionValidationIssue } from "../../steps/execution-agent/contracts.js";
import {
  parseResultLookupDecision, READ_RESULT_LINES_ACTION, SEARCH_RESULT_TEXT_ACTION,
} from "../../steps/execution-agent/result-range-contract.js";

/** Invocation-local control signals; ordinary file content remains exact RAW text. */
export function createFilePayloadOutputProtocol(allowLookup = false) {
  const boundary = randomBytes(8).toString("hex");
  return Object.freeze({
    abortPrefix: `<<<ABORT ${boundary}>>>\n`,
    evidencePrefix: `<<<NEED_EVIDENCE ${boundary}>>>\n`,
    ...(allowLookup ? { lookupPrefix: `<<<LOOKUP ${boundary}>>>\n` } : {}),
    suffix: `\n<<<END ${boundary}>>>`,
  });
}

type FilePayloadOutputProtocol = ReturnType<typeof createFilePayloadOutputProtocol>;

export const FILE_PAYLOAD_OUTPUT_INSTRUCTIONS = [
  "To write, return only the exact RAW file body, including its final newline. Never add WRITE/END markers, Markdown fences or a JSON envelope.",
  "For a missing required fact, return outputProtocol.evidencePrefix + the specific missing fact + outputProtocol.suffix. This stops the write. The Execution Agent decides how to get evidence.",
  "Use abortPrefix for refusal, conflicting instructions, missing permission or unsafe changes. Keep refusals and questions out of the body.",
  "To decline, return outputProtocol.abortPrefix + a short reason + outputProtocol.suffix. Return control frames alone with at most one final newline after the suffix.",
  "Empty RAW means an intentional empty file or range deletion when the assignment permits it. A declared responseFormat applies only to file content.",
].join("\n");

/** The existing EA preparation catch turns this into a rejection before binding. */
export class FilePayloadAuthorDeclinedError extends Error {
  readonly code = "payload_author_declined";

  constructor(reason: string) {
    super(`File author declined: ${reason}`);
    this.name = "FilePayloadAuthorDeclinedError";
  }
}

function parseLookup(body: string) {
  if (body.length > 16_384) throw new Error("payload_model_output_invalid");
  let record: Record<string, unknown>;
  try { record = JSON.parse(body); }
  catch { throw new Error("payload_model_output_invalid"); }
  if (hasDuplicateJsonObjectMembers(body)) throw new Error("payload_model_output_invalid");
  const action = record?.action;
  if (action !== SEARCH_RESULT_TEXT_ACTION && action !== READ_RESULT_LINES_ACTION) throw new Error("payload_model_output_invalid");
  const issues: ExecutionAgentDecisionValidationIssue[] = [];
  const selection = parseResultLookupDecision(action, record, true, [], issues);
  if (!selection || issues.length) throw new Error("payload_model_output_invalid");
  return selection;
}

export function parseFilePayloadOutput(text: string, protocol: FilePayloadOutputProtocol) {
  if (!beginsFilePayloadControl(text)) {
    if (containsFrameBoundary(text, protocol)) throw new Error("payload_model_output_invalid");
    return text;
  }
  const framed = removeOptionalFinalNewline(text);
  const isAbort = framed.startsWith(protocol.abortPrefix);
  const needsEvidence = framed.startsWith(protocol.evidencePrefix);
  const lookup = protocol.lookupPrefix && framed.startsWith(protocol.lookupPrefix);
  if (!isAbort && !needsEvidence && !lookup) throw new Error("payload_model_output_invalid");
  if (!framed.endsWith(protocol.suffix)) throw new Error("payload_model_output_invalid");
  const prefixLength = framed.indexOf("\n") + 1;
  if (framed.length < prefixLength + protocol.suffix.length) throw new Error("payload_model_output_invalid");
  const body = framed.slice(prefixLength, -protocol.suffix.length);
  if (containsFrameBoundary(body, protocol)) throw new Error("payload_model_output_invalid");
  if (lookup) return parseLookup(body);
  const reason = body.trim();
  if (!reason || reason.length > 1024) throw new Error("payload_model_output_invalid");
  if (needsEvidence) throw new PayloadEvidenceRequiredError(reason);
  throw new FilePayloadAuthorDeclinedError(reason);
}

function beginsFilePayloadControl(text: string): boolean {
  return /^<<<(?:ABORT|TOOL|LOOKUP|NEED_EVIDENCE)(?:\s|$)/.test(text);
}

function containsFrameBoundary(body: string, protocol: FilePayloadOutputProtocol): boolean {
  // A stale or embedded lookup or retired TOOL request must never become file bytes.
  return /<<<(?:TOOL|LOOKUP) [\da-f]{16}>>>/.test(body) || Object.values(protocol).some((marker) => body.includes(marker.trim()));
}

function removeOptionalFinalNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}
