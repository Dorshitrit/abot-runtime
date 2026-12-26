import {
  buildModelPluginConfig,
  type RuntimeModelPluginConfig,
} from "./model-plugin-config.js";
import { isRecord } from "./utils.js";
import {
  DEFAULT_REQUEST_EXECUTION_POLICY_ID,
  isRequestExecutionPolicyId,
  type RequestExecutionPolicyId,
} from "../../shared/request-execution-policy.js";
export { REQUEST_EXECUTION_POLICY_IDS, DEFAULT_REQUEST_EXECUTION_POLICY_ID,
  isRequestExecutionPolicyId, type RequestExecutionPolicyId } from "../../shared/request-execution-policy.js";

export const MODEL_TABLE_ACCESS_SETTINGS = Object.freeze(["enabled", "disabled"] as const);
export const MODEL_TABLE_ACCESS_DESCRIPTION =
  "Tables access defaults to off for Supervisor-Worker profiles. To read and manage personal tables and their trash, " +
  "enable access in the environment and set this profile to enabled. " +
  "For its first decision, the Supervisor may see whether active tables exist and whether Agent Notes contain text. " +
  "Neither the Supervisor nor its Workers can read or edit Agent Notes. " +
  "The Execution Agent follows the environment setting. Set disabled to block Tables and Agent Notes for this profile.";

type ModelTableAccess = (typeof MODEL_TABLE_ACCESS_SETTINGS)[number];

export function isModelTableAccess(value: unknown): value is ModelTableAccess {
  return MODEL_TABLE_ACCESS_SETTINGS.some(setting => setting === value);
}

export type RuntimeModelExecutionPolicy = Readonly<{
  policy?: RequestExecutionPolicyId;
  tables?: ModelTableAccess;
  plugins?: RuntimeModelPluginConfig;
}>;

export type RuntimeModelExecutionPolicies = Readonly<
  Record<string, RuntimeModelExecutionPolicy>
>;

export type RequestExecutionPolicySelection = RuntimeModelExecutionPolicy & Readonly<{
  policy: RequestExecutionPolicyId;
  primaryProfileId?: string;
  source: "model_profile" | "default";
}>;

function resolveProfileTableAccess(
  setting: unknown,
  policy: unknown = DEFAULT_REQUEST_EXECUTION_POLICY_ID,
): RuntimeModelExecutionPolicy["tables"] {
  if (!isModelTableAccess(setting)) return undefined;
  if (setting === "enabled" && policy !== "supervisor-worker-v1") return undefined;
  return setting;
}

export function buildRuntimeModelExecutionPolicy(
  source: Record<string, unknown>,
): RuntimeModelExecutionPolicy | undefined {
  const execution = isRecord(source.execution) ? source.execution : undefined;
  const configuredPolicy = execution?.policy;
  const policy = isRequestExecutionPolicyId(configuredPolicy)
    ? configuredPolicy
    : undefined;
  const plugins = buildModelPluginConfig(source.plugins);
  const tables = resolveProfileTableAccess(execution?.tables, configuredPolicy);
  if (!policy && !plugins && !tables) return undefined;
  return {
    ...(policy ? { policy } : {}),
    ...(tables ? { tables } : {}),
    ...(plugins ? { plugins } : {}),
  };
}
