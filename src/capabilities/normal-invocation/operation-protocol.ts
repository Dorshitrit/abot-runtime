import type { ToolRuntimePathBinding } from "../tool-types.js";
import { hasExactKeys, isPlainObject } from "./contract-fields.js";
import {
  LOCAL_NAME_SEARCH_PROTOCOL,
  LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH,
  type ToolNormalInvocationInput,
  type ToolNormalInvocationOperation,
} from "./contracts.js";
import { parseToolNormalInvocationInputSchema } from "./input-schema.js";

/** Catalog membership alone never opts an operation into shared invocation. */
export function parseOperationProtocol(
  raw: Record<string, unknown>,
  path: string,
  parsedInput?: ToolNormalInvocationInput,
): Pick<ToolNormalInvocationOperation, "protocol"> {
  if (raw.protocol === undefined) return {};
  if (raw.protocol !== LOCAL_NAME_SEARCH_PROTOCOL)
    throw new Error(`${path}.protocol must be ${LOCAL_NAME_SEARCH_PROTOCOL}`);

  const input = parsedInput ?? parseToolNormalInvocationInputSchema(path, "input", raw.input);
  const { query, path: directory } = input.properties;
  if (
    !hasExactKeys(input.properties, ["query"], ["path"]) || input.anyOf ||
    input.required.length !== 1 || input.required[0] !== "query" ||
    query?.type !== "string" || !("maxLength" in query) || query.pattern ||
    query.minLength !== 1 || query.maxLength !== LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH ||
    (directory && (directory.type !== "string" || !("maxLength" in directory) ||
      directory.pattern || directory.minLength > 1 || directory.maxLength > 4_096))
  ) {
    throw new Error(`${path}.protocol requires query (1-${LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH} characters) and allows an optional bounded path`);
  }
  if (
    (raw.effect !== undefined && raw.effect !== "read_only") ||
    raw.payload !== undefined || raw.attachmentInput !== undefined ||
    (isPlainObject(raw.fixedParams) &&
      Object.keys(raw.fixedParams).some(key => ["query", "path"].includes(key.trim()))) ||
    (raw.selectionControlIds !== undefined && (!Array.isArray(raw.selectionControlIds) ||
      raw.selectionControlIds.length !== 1 || raw.selectionControlIds[0] !== "query"))
  ) {
    throw new Error(`${path}.protocol requires a direct name lookup with no additional inputs or writes`);
  }
  return { protocol: raw.protocol };
}

export function validateLookupCount(operations: readonly Pick<ToolNormalInvocationOperation, "protocol">[]): void {
  if (operations.filter(operation => operation.protocol === LOCAL_NAME_SEARCH_PROTOCOL).length > 1)
    throw new Error("A tool may declare only one local name search operation");
}

export function validateOperationProtocolBindings(
  operationId: string,
  operation: Pick<ToolNormalInvocationOperation, "protocol" | "input">,
  bindings: readonly ToolRuntimePathBinding[] | undefined,
): void {
  if (!operation.protocol) return;
  const paths = bindings?.filter(binding => binding.operationId === operationId) ?? [];
  if (operation.input.properties.path
    ? paths.length !== 1 || paths[0]?.param !== "path" ||
      paths[0].base !== "worker_working_directory" || paths[0].default !== "."
    : paths.length !== 0)
    throw new Error(`${operationId}.protocol permits only an optional working-directory path binding defaulting to "."`);
}
