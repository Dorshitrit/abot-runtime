import {
  enforcePluginResultByteBudget,
  type ToolImplementationOutput,
} from "../plugin-sdk/index.js";
import { isHostRecord, type HostIdentity, type HostOperation } from "./companion/protocol.js";
import { projectSystemApplicationResultForBudget } from "./application-result-budget.js";

/** Preserve execution provenance without publishing private connection identity. */
export function attachHostEvidence(
  result: ToolImplementationOutput,
  _hostId: string,
  identity: HostIdentity,
  operation?: HostOperation,
): ToolImplementationOutput {
  const data = modelSafeHostResultData(result.data ?? {});
  const content = describeCompanionProcessNamespace(
    result.content,
    data.spawnedProcess,
  );
  const receipt: ToolImplementationOutput = {
    ...result,
    content: [
      `Execution transport: host_companion; OS target: ${identity.os}.`,
      "This is settled evidence from the selected host, not the runtime/container. A connection or dispatched process does not prove an application window or requested system effect.",
      content,
    ].join("\n"),
    data: {
      ...data,
      ...(typeof data.transport === "string"
        ? { nativeTransport: data.transport }
        : {}),
      transport: "host_companion",
      ...(isHostRecord(data.spawnedProcess)
        ? {
            spawnedProcess: {
              ...data.spawnedProcess,
              pidNamespace: "companion_os",
            },
          }
        : {}),
    },
  };
  return enforcePluginResultByteBudget(operation === "system_applications"
    ? projectSystemApplicationResultForBudget(receipt)
    : receipt);
}

function modelSafeHostResultData(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const privateFields = new Set([
    "hostId",
    "host_id",
    "connectionId",
    "hostIdentity",
    "companion",
    "targetSelection",
  ]);
  return Object.fromEntries(
    Object.entries(data).filter(([key]) => !privateFields.has(key)),
  );
}

function describeCompanionProcessNamespace(
  content: string,
  spawnedProcess: unknown,
): string {
  if (!isHostRecord(spawnedProcess)) return content;
  const excerptBoundary = content.indexOf("\nSTDOUT excerpt:");
  if (excerptBoundary < 0) return content;
  const header = content.slice(0, excerptBoundary);
  const streams = content.slice(excerptBoundary);
  return (
    header.replace(" in runtime OS namespace.", " in companion OS namespace.") +
    streams
  );
}
