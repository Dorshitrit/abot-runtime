import { isPlainObject } from "./contract-fields.js";
import {
  TOOL_NORMAL_INVOCATION_INPUT_MAX_PROPERTIES as MAX_PROPERTIES,
  type ToolNormalInvocationInput,
  type ToolNormalInvocationOperation,
} from "./contracts.js";
import { parseToolNormalInvocationInputSchema } from "./input-schema.js";

/** Normalize a supplied allowlist against the operation's declared or effective inputs. */
export function normalizeRepairControlIds(
  properties: Readonly<Record<string, unknown>>,
  selectionControlIds: readonly string[] | undefined,
  value: unknown,
): readonly string[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_PROPERTIES) return;
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") return;
    const id = item.trim();
    if (!id || ids.has(id) || !Object.hasOwn(properties, id)) return;
    if (selectionControlIds?.includes(id)) return;
    ids.add(id);
  }
  return Object.freeze([...ids]);
}

/** The manifest and native registration boundaries accept the same repair policy. */
export function parseOperationRepairControls(
  raw: Record<string, unknown>,
  path: string,
  selectionControlIds: readonly string[] | undefined,
  parsedInput?: ToolNormalInvocationInput,
): Pick<ToolNormalInvocationOperation, "repairControlIds"> {
  const value = raw.repairControlIds;
  if (value === undefined) return {};
  const field = `${path}.repairControlIds`;
  const input = parsedInput ?? parseToolNormalInvocationInputSchema(path, "input", raw.input);
  const repairControlIds = normalizeRepairControlIds(input.properties, selectionControlIds, value);
  if (!repairControlIds)
    throw new Error(`${field} requires a non-empty array of distinct input controls outside selection`);
  const fixed = isPlainObject(raw.fixedParams) ? Object.keys(raw.fixedParams).map(name => name.trim()) : [];
  const conflict = fixed.find(id => repairControlIds.includes(id));
  if (conflict) throw new Error(`${field} cannot include fixed parameter ${conflict}`);
  return { repairControlIds };
}
