import { hasExactRuntimeFields, isRuntimeIdentifier, readRuntimeEnrollmentIntent, validateRuntimeKeyUrl,
  type RuntimeEnrollmentIntent } from "../../bridge/runtime-transport-identity.js";

export type RuntimeEnrollmentBundle = Readonly<{ type: "abot-runtime-enrollment"; version: 1;
  runtimeId: string; agentBridgeUrl: string }> & RuntimeEnrollmentIntent;

export function isRuntimeEnrollmentBundle(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && Object.hasOwn(value, "type"));
}
export function readRuntimeEnrollmentBundle(value: unknown): RuntimeEnrollmentBundle {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const row = value as Record<string, unknown>;
    if (!hasExactRuntimeFields(row, ["type", "version", "runtimeId", "agentBridgeUrl", "invitationId", "invitationCode", "expiresAt"])) throw new Error();
    if (row.type !== "abot-runtime-enrollment" || row.version !== 1 || !isRuntimeIdentifier(row.runtimeId)) throw new Error();
    const intent = readRuntimeEnrollmentIntent({ invitationId: row.invitationId, invitationCode: row.invitationCode, expiresAt: row.expiresAt });
    return { type: "abot-runtime-enrollment", version: 1, runtimeId: row.runtimeId,
      agentBridgeUrl: validateRuntimeKeyUrl(row.agentBridgeUrl), ...intent };
  } catch { throw new Error("socket_connection_bundle_invalid"); }
}
