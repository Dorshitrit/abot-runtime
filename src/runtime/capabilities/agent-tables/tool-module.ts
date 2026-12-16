import { createHash } from "node:crypto";
import type { ToolModuleDeclaration } from "../../../capabilities/tool-types.js";
import { TableError } from "../../../agent-database/index.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import { tableArgumentLimit } from "./tool-contract.js";
import type { createTableOperations } from "./operations.js";

function parseArguments(operation: string, raw: unknown) {
  if (typeof raw === "string") {
    if (raw.length > tableArgumentLimit(operation)) {
      throw new TableError("invalid_table_arguments", "The encoded arguments are too large for this operation.");
    }
    try { return JSON.parse(raw) as unknown; }
    catch { /* Return a repairable message without echoing the input. */ }
  }
  throw new TableError("invalid_table_arguments", "Supply argumentsJson as a JSON object encoded in a string.");
}

// Only facts that cannot be projected from the receipt. Never copy row values or search text.
function activityMetadata(operation: string, input: unknown, result: unknown) {
  if (!input || typeof input !== "object") return;
  if (operation === "rows") {
    const edits = ["insert", "update", "delete"].filter(key => Object.hasOwn(input, key));
    return edits.length === 1 ? { tableRowAction: edits[0] } : undefined;
  }
  if (operation !== "read" && operation !== "catalog") return;
  return {
    ...("search" in input && typeof input.search === "string" && input.search.trim()
      ? { tableSearched: true } : {}),
    ...(result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)
      ? { tableRowsReturned: result.rows.length } : {}),
  };
}

export function tableModule(
  operations: ReturnType<typeof createTableOperations>, owner: string,
): ToolModuleDeclaration {
  const contract = CORE_TOOL_CONTRACTS.agentTables;
  return {
    definition: {
      name: contract.name,
      description: "Read and manage your persistent personal tables, notes and lists across conversations.",
      executionPolicies: ["execution-agent-v1"], requiresRequestBinding: true,
      routingCapability: "semantic_lookup", catalogGroups: ["knowledge"],
      controlsRefinement: "mechanical_when_complete",
      eventPresentation: {
        metadata: { operation: { param: "operation", kind: "string" } },
        resultMetadata: {
          tableName: { path: "content", jsonPath: "table", kind: "preview" },
          tableChanges: { path: "content", jsonPath: "changed", kind: "number" },
        },
      },
    },
    normalInvocation: contract.normalInvocation,
    async implementation(params, context) {
      context?.abortSignal?.throwIfAborted();
      try {
        const id = context?.executionAuthority?.executionId;
        const operation = params.operation;
        const declared = contract.normalInvocation.operations.find(entry => entry.fixedParams?.mode === params.mode);
        const allowed = declared?.input.properties.operation;
        if (!id || !declared || !allowed || !("enum" in allowed) ||
            typeof operation !== "string" || !allowed.enum.includes(operation)) {
          throw new TableError("table_operation_unavailable", "Choose an available operation for the selected tool.");
        }
        // Reads bind to the exact result in this request. Write receipts also bind to the owner.
        const write = declared.effect === "mixed";
        const invocationId = write ? createHash("sha256").update(JSON.stringify([owner, id])).digest("hex") : id;
        const input = parseArguments(operation, params.argumentsJson);
        const result = await operations.execute(operation, input, invocationId);
        const eventMeta = activityMetadata(operation, input, result);
        const output = JSON.stringify(result);
        const unchanged = write && !!result && typeof result === "object" && "changed" in result && result.changed === 0;
        return {
          ok: true, content: output, producedNewInformation: true,
          data: {
            mutationEvidence: write && !unchanged,
            ...(unchanged ? { stateAlreadySatisfied: true } : {}),
            ...(eventMeta ? { eventMeta } : {}),
          },
        };
      } catch (error) {
        context?.abortSignal?.throwIfAborted();
        const failure = error instanceof TableError ? error
          : new TableError("tables_unavailable", "Cannot confirm the table operation. Check the current table before retrying.");
        return { ok: false, content: failure.message, error: failure.message, errorCode: failure.code,
          producedNewInformation: false };
      }
    },
  };
}
