import { createHash } from "node:crypto";
import type { ToolModuleDeclaration, ToolNormalInvocationContract } from "../../../capabilities/tool-types.js";
import { TableError } from "../../../agent-database/index.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import { isInsertOnly } from "./changes.js";
import { delegatedTablesContract, tableArgumentLimit } from "./tool-contract.js";
import type { createTableOperations } from "./operations.js";

function parseArguments(operation: string, raw: unknown, append: boolean) {
  if (typeof raw === "string") {
    if (raw.length > tableArgumentLimit(operation)) {
      throw new TableError("invalid_table_arguments", "The encoded arguments are too large for this operation.");
    }
    // Decode an append only after the table and its current column types have been verified.
    if (append) return raw;
    try { return JSON.parse(raw) as unknown; }
    catch { /* Return a repairable message without echoing the input. */ }
  }
  if (append) throw new TableError("invalid_table_arguments", "Supply rowsJson as a JSON array encoded in a string.");
  throw new TableError("invalid_table_arguments", "Supply argumentsJson as a JSON object encoded in a string.");
}

function tableFailureMessage(operation: unknown, failure: TableError): string {
  if (operation !== "rows" && operation !== "read") return failure.message;
  if (failure.code !== "table_reference_stale" && failure.code !== "revision_conflict") return failure.message;
  const reason = failure.code === "table_reference_stale" ? "Missing or stale table or row reference." : failure.message;
  const refresh = reason + " Use read_tables (operation read) by table name with search or filters as needed. Omit row and start.";
  if (operation === "read") return refresh;
  return refresh + " Retry only after confirming the same target still needs the change. " +
    "Use fresh row refs for updates or deletes. Ask the user if ambiguous.";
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

const views = {
  "execution-agent-v1": {
    description: "Read and manage your persistent personal tables, notes and lists across conversations.",
    catalogGroups: ["knowledge"],
    normalInvocation: CORE_TOOL_CONTRACTS.agentTables.normalInvocation,
  },
  "supervisor-worker-v1": {
    description: "Find, create and update saved lists, tables and records in ABot.",
    catalogGroups: ["tables"],
    normalInvocation: delegatedTablesContract,
  },
} as const;

export function tableModule(
  operations: ReturnType<typeof createTableOperations>, owner: string, policy: keyof typeof views,
): ToolModuleDeclaration {
  const view = views[policy];
  const normalInvocation: ToolNormalInvocationContract = view.normalInvocation;
  return {
    definition: {
      name: CORE_TOOL_CONTRACTS.agentTables.name,
      description: view.description,
      executionPolicies: [policy], requiresRequestBinding: true,
      catalogGroups: [...view.catalogGroups],
      controlsRefinement: "mechanical_when_complete",
      eventPresentation: {
        metadata: { operation: { param: "operation", kind: "string" } },
        resultMetadata: {
          tableName: { path: "content", jsonPath: "table", kind: "preview" },
          tableChanges: { path: "content", jsonPath: "changed", kind: "number" },
        },
      },
    },
    normalInvocation,
    async implementation(params, context) {
      context?.abortSignal?.throwIfAborted();
      try {
        const id = context?.executionAuthority?.executionId;
        if (id && policy === "execution-agent-v1" && params.mode === "lookup" &&
            typeof params.query === "string" && params.query.trim()) {
          return await operations.searchNames(params.query);
        }
        const operation = params.operation;
        const declared = normalInvocation.operations.find(entry => entry.fixedParams?.mode === params.mode);
        const allowed = declared?.input.properties.operation;
        const append = declared?.fixedParams?.mode === "append" && declared.fixedParams.operation === operation;
        const selectable = allowed && "enum" in allowed && typeof operation === "string" && allowed.enum.includes(operation);
        if (!id || !declared || typeof operation !== "string" || (!append && !selectable)) {
          throw new TableError("table_operation_unavailable", "Choose an available operation for the selected tool.");
        }
        // Reads bind to the exact result in this request. Write receipts also bind to the owner.
        const write = declared.effect === "mixed";
        const invocationId = write ? createHash("sha256").update(JSON.stringify([owner, id])).digest("hex") : id;
        const args = parseArguments(operation, append ? params.rowsJson : params.argumentsJson, append);
        const input = append ? { table: params.table, insert: args } : args;
        if (policy === "supervisor-worker-v1" && !append && isInsertOnly(operation, input)) {
          throw new TableError("table_operation_unavailable", "Use append_table_rows to add new rows.");
        }
        const result = await operations.execute(append ? "append" : operation, input, invocationId);
        const eventMeta = activityMetadata(operation, input, result);
        const output = JSON.stringify(result);
        const unchanged = write && !!result && typeof result === "object" && "changed" in result && result.changed === 0;
        return {
          ok: true, content: output,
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
        const message = tableFailureMessage(params.operation, failure);
        return { ok: false, content: message, error: message, errorCode: failure.code };
      }
    },
  };
}
