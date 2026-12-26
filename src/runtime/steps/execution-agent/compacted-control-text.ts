import { createHash } from "node:crypto";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RequestToolResult, RequestToolResultsView } from "../../context/request-tool-results.js";
import { bindRequestToolResultsMessage, isRequestToolResultsMessageBoundToView } from "../../context/request-tool-results-message-binding.js";
import { EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH } from "./capability-invocation-contract.js";
import { countResultLines } from "./retained-result-lines.js";

export type SavedControlText = Readonly<{
  name: string; resultRef: string; field: "content"; lineCount: number; text: string;
}>;

/** Keep prior action text distinct from observed output, even if both contain the same literal. */
export function indexControlText(
  requestId: string, view: RequestToolResultsView,
  inlineLimit = EXECUTION_AGENT_OPERATION_OBJECTIVE_MAX_LENGTH,
) {
  const index = new Map<string, SavedControlText[]>();
  for (const row of view.results) {
    if (!row.adapterResult || !row.acceptedAction) continue;
    const fields: SavedControlText[] = [];
    for (const [name, text] of Object.entries(row.acceptedAction.controls)) {
      if (typeof text !== "string" || text.length <= inlineLimit) continue;
      const identity = JSON.stringify([requestId, row.callId, row.executionId, name]);
      const resultRef = "control-" + createHash("sha256").update(identity).digest("base64url").slice(0, 16);
      fields.push({ resultRef, field: "content", name, text, lineCount: countResultLines(text) });
    }
    if (fields.length) index.set(row.executionId, fields);
  }
  return index;
}

/** Compact only a provider copy of the bound receipt. Source checks still see the original bytes. */
export function projectControlText(
  messages: readonly ChatMessage[], view: RequestToolResultsView, covered: ReadonlySet<string>,
  index: ReadonlyMap<string, readonly SavedControlText[]>,
) {
  if (!index.size || !covered.size) return messages;
  function project(row: RequestToolResult) {
    const fields = covered.has(row.executionId) && index.get(row.executionId);
    if (!fields || !row.acceptedAction) return row;
    const controls = { ...row.acceptedAction.controls };
    if (!fields.every(({ name, text }) => controls[name] === text)) return row;
    const controlTextRefs = fields.map(({ text: _text, ...ref }) => {
      delete controls[ref.name];
      return ref;
    });
    return { ...row, acceptedAction: { ...row.acceptedAction, controls, controlTextRefs } };
  }
  return messages.map(message => {
    if (!isRequestToolResultsMessageBoundToView(message, view)) return message;
    const packet = JSON.parse(message.content);
    packet.results = packet.results.map(project);
    const local = packet.semanticCheckpoint;
    if (local) local.coveredResults = local.coveredResults.map(project);
    return bindRequestToolResultsMessage(view, JSON.stringify(packet));
  });
}
