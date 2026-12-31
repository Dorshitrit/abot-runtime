import { localNameSearchResult, localNameSearchTerms } from "../../../capabilities/local-name-search.js";
import { createHash } from "node:crypto";
import { TableError, type AgentTableAccess } from "../../../agent-database/index.js";
import { fields, label, nameKey } from "../../../agent-database/validation.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import type { ExecutionResultBudget } from "../../steps/execution-agent/capability-result-budget.js";
import { runTableChange } from "./changes.js";
import { readPage, searchCatalog, trashPage } from "./read.js";
import { tableReferences } from "./references.js";
import { TABLE_OPERATIONS, TABLE_SCHEMA_PAGE_CHARS } from "./documentation.js";
import { readNoteDetails } from "./note-details.js";

async function catalog(database: AgentTableAccess, search?: unknown) {
  const result = await database.query({ kind: "catalog", search });
  if (!("tables" in result)) throw new TableError("catalog_unavailable", "Cannot read the table catalog.");
  return result;
}

export function createTableOperations(database: AgentTableAccess, budget: ExecutionResultBudget, restored?: unknown) {
  const refs = tableReferences(restored);
  // The EA measures the content field itself, before wrapping it in a tool message.
  function fits(page: unknown) {
    const output = JSON.stringify(page);
    return output.length <= 8_000 && estimateTextTokens(output, budget.tokenEstimation) <= budget.tokens;
  }
  async function byName(rawName: unknown) {
    const key = nameKey(label(rawName));
    const table = (await catalog(database)).tables.find(item => nameKey(item.name) === key);
    if (!table) throw new TableError("table_not_found", "Table not found. Check the catalog.", 404);
    return table;
  }

  async function execute(operation: string, args: unknown, invocationId: string): Promise<unknown> {
    const input = structuredClone(args);
    if (operation === "catalog") {
      const { search, offset } = fields(input, ["search", "offset"]);
      return searchCatalog(await catalog(database, search), offset, fits);
    }
    if (operation === "trash") return trashPage(database, refs, fields(input, ["offset"]).offset, fits);
    if (operation === "read") return readPage(database, refs, byName, input, fits);
    if (operation === "note_details") return readNoteDetails(database, refs, input, fits, invocationId);
    if (operation !== "append" && !TABLE_OPERATIONS.includes(operation as typeof TABLE_OPERATIONS[number])) {
      throw new TableError("unknown_table_operation", "Choose an available table operation.");
    }
    // Bind a retry to the original model request even when the change renamed or removed the target.
    const canonical = JSON.stringify([operation, input], (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
    const digest = createHash("sha256").update(canonical).digest("hex");
    return runTableChange(database, refs, byName, operation, input, invocationId, digest);
  }

  async function insertStructure(target: string) {
    const table = (await catalog(database)).tables.find(item => item.name === target);
    if (!table) return;
    const columns = table.columns.map(({ name, type, options }) => ({ name, type, ...(options ? { options } : {}) }));
    const schema = { table: table.name, columns };
    // Same bound as one read-page schema. A partial set of column names or choices cannot authorize an insert.
    if (JSON.stringify(columns).length > TABLE_SCHEMA_PAGE_CHARS || !fits(schema)) return;
    return {
      schema,
      onDelivery: (included: boolean) => refs.observeInsertTarget(included ? table : undefined),
    };
  }

  return {
    insertStructure,
    // Discovery must not consume the next-decision insert schema or Notes references.
    async searchNames(query: string) {
      const terms = localNameSearchTerms(query).map(nameKey);
      const { tables } = await catalog(database);
      const names = tables.map(table => table.name).filter(name => {
        const key = nameKey(name);
        return terms.some(term => key.includes(term));
      });
      return localNameSearchResult(names, false);
    },
    async context(insertInto?: string) {
      refs.observeNotes(undefined);
      refs.observeInsertTarget(undefined);
      const { names, agentNotes } = await database.context(50);
      const target = insertInto && names.includes(insertInto) ? await insertStructure(insertInto) : undefined;
      return {
        insertSchema: target?.schema,
        names, notes: agentNotes.notes, preferences: agentNotes.preferences,
        revision: agentNotes.revision, hasDetails: agentNotes.hasDetails,
        onDelivery: (included: boolean) => refs.observeNotes(included ? agentNotes : undefined),
        onCatalogDelivery: (included: boolean) => target ? target.onDelivery(included) : refs.observeInsertTarget(undefined),
        onResultsDelivered: refs.confirmDetailPages,
      };
    },
    execute,
    snapshot: refs.snapshot,
  };
}
