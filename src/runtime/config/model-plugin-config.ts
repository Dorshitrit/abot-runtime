import { readNestedConfigStringArray, readOptionalBoolean } from "./utils.js";
import {
  validateOptionalBoolean,
  validateOptionalObject,
  validateOptionalStringArray,
} from "./validation/runtime-config-field-validation.js";

/** Runtime-only tool settings for the canonical request model profile. */
export type RuntimeModelPluginConfig = Readonly<{
  deny?: readonly string[];
  /** @deprecated Preserved for existing profiles only. Grants no execution access. */
  codeMode?: boolean;
}>;

export function captureModelPluginConfig(
  config: RuntimeModelPluginConfig | undefined,
): RuntimeModelPluginConfig | undefined {
  return buildModelPluginConfig(config);
}

export function buildModelPluginConfig(
  value: unknown,
): RuntimeModelPluginConfig | undefined {
  const deny = readNestedConfigStringArray(value, "deny");
  const codeMode = readOptionalBoolean(value, "codeMode") === true;
  if (!deny && !codeMode) return undefined;
  return Object.freeze({
    ...(deny ? { deny: Object.freeze(deny.sort()) } : {}),
    ...(codeMode ? { codeMode: true } : {}),
  });
}

function isSupportedModelPluginField(key: string): boolean {
  return key === "deny" || key === "codeMode";
}

export function validateModelPluginConfig(
  issues: string[],
  profile: Record<string, unknown>,
  displayKey: string,
): void {
  const plugins = validateOptionalObject(
    issues,
    profile,
    "plugins",
    `${displayKey}.plugins`,
  );
  if (!plugins) return;
  for (const key of Object.keys(plugins)) {
    if (isSupportedModelPluginField(key)) continue;
    issues.push(
      `${displayKey}.plugins.${key} is not a supported configuration field`,
    );
  }
  validateOptionalStringArray(
    issues,
    plugins,
    "deny",
    `${displayKey}.plugins.deny`,
  );
  validateOptionalBoolean(issues, plugins, "codeMode", `${displayKey}.plugins.codeMode`);
}

export function modelPluginConfigSchema(): Record<string, unknown> {
  return {
    type: "object",
    description:
      "Runtime-only tool settings for requests selected by this model profile. Global plugin restrictions still apply.",
    properties: {
      codeMode: {
        type: "boolean",
        default: false,
        deprecated: true,
        description: "Deprecated. Existing profiles can retain this setting. It no longer enables Code Mode.",
      },
      deny: {
        type: "array",
        items: { type: "string" },
        description:
          "Denied plugin IDs, capability names, plugin.capability selectors, or *. These restrictions do not depend on per-step model overrides.",
      },
    },
    additionalProperties: false,
  };
}
