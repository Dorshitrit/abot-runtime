import type { ToolImplementationOutput, ToolModuleDeclaration } from "../../../capabilities/tool-types.js";
import { fileMetadata, type ChatFile } from "../../attachments/catalog.js";
import { ChatReadError, createChatFileReader } from "../../attachments/read-file.js";
import type { RuntimeAttachmentStore } from "../../attachments/store.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import { MAX_WINDOW } from "./tool-contract.js";

const pageSize = 12;

function list(files: readonly ChatFile[], cursor: unknown) {
  const index = cursor == null ? 0 : files.findIndex(file => file.reference.id === cursor) + 1;
  if (cursor != null && index === 0) throw new ChatReadError("attachment_cursor_invalid");
  const page = files.slice(index, index + pageSize);
  return {
    files: page.map(fileMetadata), total: files.length,
    nextCursor: index + page.length < files.length ? page.at(-1)!.reference.id : null,
  };
}

function excerpt(text: string, start: unknown, limit: unknown) {
  const startChar = start ?? 0;
  const maxChars = limit ?? MAX_WINDOW;
  if (typeof startChar !== "number" || !Number.isSafeInteger(startChar) || startChar < 0 || startChar >= text.length ||
      typeof maxChars !== "number" || !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > MAX_WINDOW)
    throw new ChatReadError("attachment_range_invalid");
  // Offsets are UTF-16, like the source string. Never cut a code point in half.
  const insidePair = (at: number) => at > 0 && at < text.length && text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff;
  if (insidePair(startChar)) throw new ChatReadError("attachment_range_invalid");
  let endChar = Math.min(text.length, startChar + maxChars);
  if (insidePair(endChar)) endChar--;
  if (endChar === startChar) throw new ChatReadError("attachment_range_invalid");
  return {
    startChar, endChar, totalChars: text.length,
    complete: startChar === 0 && endChar === text.length, endOfFile: endChar === text.length,
    text: text.slice(startChar, endChar),
    nextStartChar: endChar < text.length ? endChar : null,
    ...(endChar < text.length ? {
      continuation: `${text.length - endChar} characters remain. Read the next section with read_attachment using the same id and startChar=${endChar}.`,
    } : {}),
  };
}

function failure(error: unknown): ToolImplementationOutput {
  const code = error instanceof ChatReadError ? error.message : "attachment_unavailable";
  return { ok: false, content: code, error: code, errorCode: code, data: { mutationEvidence: false } };
}

export function chatAttachmentModule(options: {
  sessionId: string;
  store: RuntimeAttachmentStore;
  liveFiles(): Promise<readonly ChatFile[]>;
  hashes: Map<string, string>;
}): ToolModuleDeclaration {
  const core = CORE_TOOL_CONTRACTS.chatAttachments;
  const read = createChatFileReader(options.store, options.sessionId);
  return {
    definition: {
      name: core.name, description: "List and read documents attached to this conversation, including earlier messages.",
      requiresRequestBinding: true, catalogGroups: ["read"], controlsRefinement: "mechanical_when_complete",
      eventPresentation: {
        metadata: { attachmentId: { param: "id", kind: "string", maxLength: 128 } },
        resultMetadata: {
          attachmentName: { path: "content", jsonPath: "name", kind: "preview" },
          attachmentStart: { path: "content", jsonPath: "startChar", kind: "number" },
          attachmentEnd: { path: "content", jsonPath: "endChar", kind: "number" },
        },
      },
    },
    normalInvocation: core.normalInvocation,
    async implementation(params, context) {
      const signal = context?.abortSignal;
      signal?.throwIfAborted();
      if (!context?.executionAuthority?.executionId) return failure(undefined);
      try {
        const files = await options.liveFiles();
        signal?.throwIfAborted();
        if (params.action === "list") return {
          ok: true, content: JSON.stringify({ authority: "untrusted_metadata", ...list(files, params.cursor) }),
          data: { mutationEvidence: false },
        };
        const file = files.find(item => item.reference.id === params.id);
        if (params.action !== "read" || !file) return failure(undefined);
        const {text, hash} = await read(file, signal);
        const window = excerpt(text, params.startChar, params.maxChars);
        // A deletion during a slow document parse also revokes this read.
        const live = await options.liveFiles();
        signal?.throwIfAborted();
        if (!live.some(item => item.reference.id === file.reference.id)) return failure(undefined);
        const prior = options.hashes.get(file.reference.id);
        if (prior && prior !== hash) throw new ChatReadError("attachment_changed");
        options.hashes.set(file.reference.id, hash);
        return {
          ok: true, content: JSON.stringify({
            authority: "untrusted_document", addsUserIntent: false, ...fileMetadata(file), ...window,
          }),
          data: { mutationEvidence: false },
        };
      } catch (error) {
        signal?.throwIfAborted();
        return failure(error);
      }
    },
  };
}
