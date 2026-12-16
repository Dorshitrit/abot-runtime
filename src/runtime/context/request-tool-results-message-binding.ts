import { projectVisibleExecutionEvidence } from "./execution-result-window.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResultsView } from "./request-tool-results.js";

const REQUEST_TOOL_RESULTS_MESSAGE_AUTHORITY = Symbol(
  "requestToolResultsMessageAuthority",
);

type RequestToolResultsMessageAuthority = Readonly<{
  message: object;
  view: RequestToolResultsView;
}>;

/** Mints one frozen message bound to its exact canonical result view. */
export function bindRequestToolResultsMessage(
  view: RequestToolResultsView,
  content: string,
): ChatMessage {
  const message = { role: "user" as const, content };
  const authority = Object.freeze({ message, view });
  Object.defineProperty(message, REQUEST_TOOL_RESULTS_MESSAGE_AUTHORITY, {
    value: authority,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(message);
}

/** Accepts only a message minted for this exact canonical result view. */
export function isRequestToolResultsMessageBoundToView(
  message: ChatMessage,
  view: RequestToolResultsView,
): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(
    message,
    REQUEST_TOOL_RESULTS_MESSAGE_AUTHORITY,
  );
  if (!descriptor) return false;
  const authority: unknown = descriptor.value;
  if (typeof authority !== "object" || authority === null) return false;
  if (!Object.isFrozen(authority)) return false;
  const candidate = authority as RequestToolResultsMessageAuthority;
  return (
    candidate.message === message &&
    candidate.view === view &&
    descriptor.enumerable === false &&
    descriptor.configurable === false &&
    descriptor.writable === false
  );
}

export function readBoundRequestToolResultsView(
  message: ChatMessage,
): RequestToolResultsView | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(
    message,
    REQUEST_TOOL_RESULTS_MESSAGE_AUTHORITY,
  );
  if (!descriptor) return undefined;
  const view = (descriptor.value as RequestToolResultsMessageAuthority)?.view;
  if (!view || !isRequestToolResultsMessageBoundToView(message, view)) {
    throw new Error("context_compaction_source_message_binding_invalid");
  }
  return view;
}

/** Remove only event previews already visible in this bound, possibly compacted packet. */
export function projectBoundExecutionPreviews(message: ChatMessage): ChatMessage {
  if (message.role !== "user") return message;
  const view = readBoundRequestToolResultsView(message);
  if (!view?.results.some(({ adapterResult }) =>
    adapterResult?.kind === "registered_tool_execution_result_v1" && adapterResult.result.data?.eventMeta)) return message;
  const packet: Pick<RequestToolResultsView, "results"> = JSON.parse(message.content);
  const results = packet.results.map(projectVisibleExecutionEvidence);
  if (results.every((row, index) => row === packet.results[index])) return message;
  return bindRequestToolResultsMessage(view, JSON.stringify({ ...packet, results }));
}
