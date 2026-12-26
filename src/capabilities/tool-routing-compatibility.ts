// Legacy manifest values are still validated for plugins targeting older runtimes.
const legacyRoutingCapabilities = [
  "filesystem_inspection",
  "filesystem_mutation",
  "semantic_lookup",
  "semantic_mutation",
  "web_lookup",
] as const;

/** @deprecated Use catalogGroups for discovery. */
export type ToolRoutingCapability = (typeof legacyRoutingCapabilities)[number];

export function isRoutingCapability(value: unknown): value is ToolRoutingCapability {
  return legacyRoutingCapabilities.some(candidate => candidate === value);
}

const legacyDevelopmentRoles = ["inspect", "establish", "mutate", "verify", "auxiliary"] as const;

/** @deprecated Role selection belongs to the model. */
export type ToolDevelopmentRole = (typeof legacyDevelopmentRoles)[number];

export function isDevelopmentRole(value: unknown): value is ToolDevelopmentRole {
  return legacyDevelopmentRoles.some(candidate => candidate === value);
}
