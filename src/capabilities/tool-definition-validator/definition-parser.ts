import { parseRequiredToolPermissionMode } from "../tool-permission-mode.js";
import { isToolControlsRefinement } from "../controls-refinement.js";
import { parseRequestExecutionPolicies } from "../../shared/request-execution-policy.js";
import { parseRequestBindingRequirement } from "../tool-request-discovery.js";
import type { ToolDefinition } from "../tool-types.js";
import { parseToolCatalogGroups } from "../tool-catalog-groups.js";
import { isDevelopmentRole, isRoutingCapability } from "../tool-routing-compatibility.js";
import {
  isExecutionEffect,
  parseParamsByCommand,
  parseRuntimePathBindings,
  parseToolSearchKeywords,
} from "./definition-fields.js";
import { parseEventPresentation } from "./event-presentation.js";
import { parsePayloadChannelSpec } from "./payload-channel-spec.js";
import { isToolDefinitionRecordValue } from "./definition-shape.js";

export function parseToolDefinition(raw: unknown): ToolDefinition {
  if (!isToolDefinitionRecordValue(raw)) {
    throw new Error("Invalid tool definition entry (not an object)");
  }
  const name = raw.name;
  const pluginName = raw.pluginName;
  const pluginDescription = raw.pluginDescription;
  const description = raw.description;
  const routingCapability = raw.routingCapability;
  const controlsRefinement = raw.controlsRefinement;
  const catalogGroups = raw.catalogGroups;
  const executionEffect = raw.executionEffect;
  const developmentRoles = raw.developmentRoles;
  const eventPresentation = raw.eventPresentation;
  const params = raw.params;

  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("Invalid tool definition entry (name)");
  }
  const executionPolicies = parseRequestExecutionPolicies(raw.executionPolicies, `${name}.executionPolicies`);
  const requiresRequestBinding = parseRequestBindingRequirement(raw.requiresRequestBinding, `${name}.requiresRequestBinding`);
  const searchKeywords = parseToolSearchKeywords(raw.searchKeywords, name);

  if (description !== undefined && typeof description !== "string") {
    throw new Error(`Invalid tool definition for ${name} (description)`);
  }
  if (pluginName !== undefined &&
      (typeof pluginName !== "string" || pluginName.trim().length === 0)) {
    throw new Error(`Invalid tool definition for ${name} (pluginName)`);
  }
  if (!hasSupportedPluginDescription(pluginDescription)) {
    throw new Error(`Invalid tool definition for ${name} (pluginDescription)`);
  }
  if (routingCapability !== undefined && !isRoutingCapability(routingCapability)) {
    throw new Error(`Invalid tool definition for ${name} (routingCapability)`);
  }
  if (
    controlsRefinement !== undefined &&
    !isToolControlsRefinement(controlsRefinement)
  ) {
    throw new Error(`Invalid tool definition for ${name} (controlsRefinement)`);
  }
  if (executionEffect !== undefined && !isExecutionEffect(executionEffect)) {
    throw new Error(`Invalid tool definition for ${name} (executionEffect)`);
  }
  if (!isToolDefinitionRecordValue(params)) {
    throw new Error(`Invalid tool definition for ${name} (params)`);
  }
  if (!hasSupportedDevelopmentRoles(developmentRoles)) {
    throw new Error(`Invalid tool definition for ${name} (developmentRoles)`);
  }
  for (const [paramName, paramType] of Object.entries(params)) {
    if (typeof paramType !== "string") {
      throw new Error(
        `Invalid tool definition for ${name} (param type for ${paramName})`,
      );
    }
  }

  const paramsByCommand = parseParamsByCommand(name, raw.paramsByCommand);
  const runtimePathBindings = parseRuntimePathBindings(
    name,
    raw.runtimePathBindings,
  );
  const payloadChannelSpec = parsePayloadChannelSpec(
    name,
    params as Record<string, string>,
    raw.payloadChannelSpec,
  );
  const parsedEventPresentation = parseEventPresentation(
    name,
    eventPresentation,
  );

  return {
    name,
    ...(executionPolicies ? { executionPolicies } : {}),
    ...(requiresRequestBinding ? { requiresRequestBinding } : {}),
    ...(typeof pluginName === "string" ? { pluginName } : {}),
    ...(typeof pluginDescription === "string" ? { pluginDescription } : {}),
    ...(searchKeywords ? { searchKeywords } : {}),
    requiredPermissionMode: parseRequiredToolPermissionMode(
      raw.requiredPermissionMode,
      `${name}.requiredPermissionMode`,
    ),
    ...(typeof description === "string" ? { description } : {}),
    ...(pluginName === undefined && controlsRefinement === "mechanical_when_complete"
      ? { controlsRefinement }
      : {}),
    catalogGroups: parseToolCatalogGroups(catalogGroups, `Invalid tool definition for ${name} (catalogGroups)`) ?? ["other"],
    ...(executionEffect ? { executionEffect } : {}),
    ...(parsedEventPresentation
      ? { eventPresentation: parsedEventPresentation }
      : {}),
    params: params as Record<string, string>,
    ...(paramsByCommand ? { paramsByCommand } : {}),
    ...(payloadChannelSpec ? { payloadChannelSpec } : {}),
    ...(runtimePathBindings ? { runtimePathBindings } : {}),
  };
}

function hasSupportedDevelopmentRoles(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(isDevelopmentRole);
}

function hasSupportedPluginDescription(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}
