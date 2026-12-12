import { hasDuplicateJsonObjectMembers } from "../../model/json-object-members.js";
import {
  validateJsonSchemaValue,
  type JsonSchemaValueValidationIssue,
} from "../../model/json-schema-value.js";
import type { WorkerCapabilityPayloadResponseFormat } from "./payload-contracts.js";

type PayloadBodyNormalization =
  | Readonly<{ ok: true; body: string }>
  | Readonly<{ ok: false; issue: JsonSchemaValueValidationIssue }>;

/** Normalizes declared JSON payloads without discarding repeated members. */
export function normalizePayloadBody(
  body: string,
  responseFormat: WorkerCapabilityPayloadResponseFormat | undefined,
): PayloadBodyNormalization {
  if (!responseFormat) return Object.freeze({ ok: true, body });
  try {
    if (hasDuplicateJsonObjectMembers(body)) {
      return invalidPayloadJson(
        "JSON object member names must be unique within each object.",
      );
    }
    const parsed: unknown = JSON.parse(body);
    const issue = responseFormat === "json"
      ? undefined
      : validateJsonSchemaValue(responseFormat, parsed);
    if (issue) return Object.freeze({ ok: false, issue });
    return Object.freeze({ ok: true, body: JSON.stringify(parsed) });
  } catch {
    return invalidPayloadJson(
      "Return one valid JSON value matching the frozen response format.",
    );
  }
}

function invalidPayloadJson(message: string): PayloadBodyNormalization {
  return Object.freeze({
    ok: false,
    issue: Object.freeze({ path: "output", message }),
  });
}
