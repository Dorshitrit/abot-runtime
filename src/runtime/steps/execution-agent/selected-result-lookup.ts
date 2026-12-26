import type { ChatMessage } from "../../../model-gateway/types.js";
import type { StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import type { ExecutionAgentDecisionValidationIssue } from "./contracts.js";
import {
  MAX_SELECTED_RESULT_LOOKUPS, parseResultLookupDecision, READ_RESULT_LINES_ACTION,
  resultLineSelectionProperties, resultSelection, resultTextSearchProperties, SEARCH_RESULT_TEXT_ACTION,
} from "./result-range-contract.js";
import { type createSelectedResultLookup, resultRefFor } from "./result-range-source.js";

type Reader = NonNullable<ReturnType<typeof createSelectedResultLookup>>;
type LookupDecision = NonNullable<ReturnType<typeof parseResultLookupDecision>>;
export type BoundLookup<K extends string> = LookupDecision & Record<K, string>;

/** Normalize the displayed digest identity before duplicate detection and reading. */
export function resolveLookupReference<T extends LookupDecision>(
  choice: T, requestId: string, rows: readonly { executionId: string; callId: string }[],
  sourceRef: (executionId: string) => string | undefined,
): T {
  if (choice.action !== READ_RESULT_LINES_ACTION) return choice;
  const row = rows.find(row => sourceRef(row.executionId) === choice.resultRef);
  return row ? { ...choice, resultRef: resultRefFor(requestId, row) } : choice;
}

/** Each consumer owns its source selection. Both use the same read-only actions and limits. */
export function selectedLookupVariants(binding: Record<string, unknown>, scope?: string) {
  const variant = (action: string, fields: Record<string, unknown>) => {
    const properties = { action: { type: "string", const: action }, ...binding, ...fields };
    return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
  };
  return [
    variant(SEARCH_RESULT_TEXT_ACTION, resultTextSearchProperties(scope)),
    // The parser enforces nonnegative bounds without weakening strict tool grammars.
    variant(READ_RESULT_LINES_ACTION, resultLineSelectionProperties("parser")),
  ];
}

export function lookupMessage(receipt: object): ChatMessage {
  return { role: "user", content: JSON.stringify(receipt) };
}

export function createSelectedLookupSession<K extends "slot" | "auditId">(
  binding: K, kind: string, invalid: ExecutionAgentDecisionValidationIssue,
) {
  const selections: string[] = [];
  const remaining = () => MAX_SELECTED_RESULT_LOOKUPS - selections.length;
  const key = (choice: BoundLookup<K>) => JSON.stringify([choice[binding], resultSelection(choice)]);

  function parse(
    record: Record<string, unknown>, scope: Record<K, string> | undefined,
    resolve?: (choice: BoundLookup<K>) => BoundLookup<K>,
    retainedCount = selections.length,
  ): StructuredModelParseResult<BoundLookup<K>> {
    const issues: ExecutionAgentDecisionValidationIssue[] = [];
    const reject = () => ({
      ok: false as const, stage: "domain_parser", issues: issues.length ? issues : [invalid],
    });
    if (!scope || record[binding] !== scope[binding] || !remaining()) return reject();
    const { action } = record;
    if (action !== READ_RESULT_LINES_ACTION && action !== SEARCH_RESULT_TEXT_ACTION) return reject();
    const parsed = parseResultLookupDecision(action, record, true, [binding], issues);
    if (!parsed || issues.length) return reject();
    const choice = { ...parsed, ...scope };
    const decision = resolve ? resolve(choice) : choice;
    // FIFO eviction releases a selection for rereading, never its cost.
    if (selections.includes(key(decision), selections.length - retainedCount)) return reject();
    return { ok: true, decision };
  }

  function collect(choice: BoundLookup<K>, reader: Reader) {
    const result = choice.action === SEARCH_RESULT_TEXT_ACTION ? reader.search(choice) : reader.read(choice);
    selections.push(key(choice));
    return {
      kind, authority: "passive_reference_only", [binding]: choice[binding],
      selection: resultSelection(choice), result,
    };
  }
  return { parse, collect, remaining };
}
