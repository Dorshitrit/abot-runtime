import { isDeepStrictEqual } from "node:util";
import {
  ABOT_RUNTIME_EXTENSION,
  type AgentPluginCapabilityManifest,
  type AgentPluginManifest,
  type AgentPluginOperationManifest,
  type AgentPluginSecretManifest,
} from "../../../plugin-contract/manifest.js";
import { hasCoreToolContractCollision } from "../../capabilities/core-tool-contracts.js";
import { configuredPluginSecret } from "../configuration-context.js";
import type { PluginLocalConfiguration } from "../configuration-store.js";
import { pluginSettingMatchesDefault } from "../configuration-settings.js";
import { resolvePluginPlatformCompatibility } from "../platform-compatibility.js";

type Fields<T> = Readonly<Record<string, T>>;

function compareFields<T>(
  before: Fields<T>,
  after: Fields<T>,
  describe: (
    name: string,
    previous: T | undefined,
    next: T | undefined,
  ) => void,
): void {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const name of names) {
    const previous = Object.hasOwn(before, name) ? before[name] : undefined;
    const next = Object.hasOwn(after, name) ? after[name] : undefined;
    if (!isDeepStrictEqual(previous, next)) describe(name, previous, next);
  }
}

function operationAccess(operation?: AgentPluginOperationManifest): string {
  if (!operation) return "absent";
  return `${operation.effect}, approval ${operation.approval}`;
}

function capabilityChange(
  changes: string[],
  id: string,
  previous?: AgentPluginCapabilityManifest,
  next?: AgentPluginCapabilityManifest,
): void {
  if (!previous) changes.push(`Added tool: ${id}`);
  if (!next) changes.push(`Removed tool: ${id}`);
  if (previous && next) changes.push(`Changed tool: ${id}`);
  if (previous?.requiredPermissionMode !== next?.requiredPermissionMode)
    changes.push(
      `${id} permission: ${previous?.requiredPermissionMode ?? "default"} → ${next?.requiredPermissionMode ?? "default"}`,
    );
  if (
    !isDeepStrictEqual(previous?.runtimePathBindings, next?.runtimePathBindings)
  )
    changes.push(`${id}: file access bindings changed`);
  compareFields(
    previous?.operations ?? {},
    next?.operations ?? {},
    (name, old, current) => {
      const before = operationAccess(old);
      const after = operationAccess(current);
      if (before === after) {
        changes.push(`${id}.${name}: operation contract changed (${after})`);
        return;
      }
      changes.push(`${id}.${name}: ${before} → ${after}`);
    },
  );
}

function secretRequirement(secret?: AgentPluginSecretManifest): string {
  if (!secret) return "absent";
  return `${secret.env} (${secret.required ? "required" : "optional"})`;
}

/** Compare declarations only. Never project saved values or secrets into a review. */
export function describePluginUpdate(
  installed: AgentPluginManifest,
  proposed: AgentPluginManifest,
  local?: PluginLocalConfiguration,
) {
  const before = installed.extensions[ABOT_RUNTIME_EXTENSION];
  const after = proposed.extensions[ABOT_RUNTIME_EXTENSION];
  const changes: string[] = [];
  const blockers: string[] = [];
  if (hasCoreToolContractCollision(after.capabilities))
    blockers.push(
      "A proposed tool or operation conflicts with a built-in Runtime tool.",
    );
  const compatibility = resolvePluginPlatformCompatibility(proposed);
  if (!compatibility.supported)
    blockers.push(
      compatibility.reason ?? "This release is unavailable on this platform.",
    );
  if (!isDeepStrictEqual(before.executionPolicies, after.executionPolicies))
    changes.push(
      `Agent routes: ${before.executionPolicies?.join(", ") ?? "all"} → ${after.executionPolicies?.join(", ") ?? "all"}`,
    );
  if (!isDeepStrictEqual(before.catalogGroups, after.catalogGroups))
    changes.push("Tool catalog groups changed");
  compareFields(before.capabilities, after.capabilities, (id, old, current) =>
    capabilityChange(changes, id, old, current),
  );
  const defaults = after.settings?.defaults ?? {};
  compareFields(
    before.settings?.defaults ?? {},
    defaults,
    (key, old, current) => {
      if (old === undefined) return void changes.push(`Added setting: ${key}`);
      if (current === undefined)
        return void changes.push(`Removed setting: ${key}`);
      changes.push(`Changed default for setting: ${key}`);
    },
  );
  compareFields(
    before.secrets ?? {},
    after.secrets ?? {},
    (key, old, current) =>
      changes.push(
        `Credential ${key}: ${secretRequirement(old)} → ${secretRequirement(current)}`,
      ),
  );
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!local || !Object.hasOwn(local.settings, key)) continue;
    if (!pluginSettingMatchesDefault(local.settings[key], fallback))
      blockers.push(
        `Reset or correct the incompatible setting "${key}" in Plugins before updating.`,
      );
  }
  for (const [key, declaration] of Object.entries(after.secrets ?? {})) {
    if (!declaration.required) continue;
    if (!configuredPluginSecret(key, declaration, local))
      blockers.push(
        `Configure the required credential "${key}" (${declaration.env}) before updating.`,
      );
  }
  return { changes, blockers };
}
