import {
  MAX_SESSION_REFERENCES, sessionReferenceFields, type SessionReference, type SessionReferenceTarget,
} from "../../../shared/session-references.js";

type Resolve = (reference: string, signal?: AbortSignal) => Promise<SessionReferenceTarget | undefined>;

const guidance =
  "When a past chat supports your answer, you may cite it naturally inline as [short label](chat:REFERENCE). " +
  "Copy the exact reference from the relevant match or message in this request. The link displays the chat title. " +
  "Use a fallback label in the user's language. Never cite page cursors.";

// Consume code examples before matching inline links. Images and escaped brackets are literal.
const inline = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|``[^`\n]*``|`[^`\n]*`|(?<![!\\])\[([^\[\]\r\n]{1,160})\]\(chat:([\w-]{1,64})\)/gu;

/** Replace model-selected references with readable text and separate, verified navigation metadata. */
export function createSessionReplyReferences(resolve: Resolve, available: () => boolean) {
  return {
    guidance: () => available() ? guidance : undefined,
    async project(text: string, signal: AbortSignal) {
      if (!available() || !text.includes("](chat:")) return { output: text };
      const sources = new Map<string, SessionReferenceTarget | undefined>();
      const spans: SessionReference[] = [];
      let output = "";
      let offset = 0;
      for (const match of text.matchAll(inline)) {
        const [, label, reference] = match;
        if (!reference || !label.trim()) continue;
        signal.throwIfAborted();
        output += text.slice(offset, match.index);
        offset = match.index + match[0].length;
        if (sources.size < MAX_SESSION_REFERENCES && !sources.has(reference)) {
          sources.set(reference, await resolve(reference, signal));
        }
        const target = sources.get(reference);
        if (!target || spans.length >= MAX_SESSION_REFERENCES) {
          output += label;
          continue;
        }
        const { title, ...source } = target;
        const start = output.length;
        output += title;
        spans.push({ start, end: output.length, ...source });
      }
      output += text.slice(offset);
      return { output, ...sessionReferenceFields(output, spans) };
    },
  };
}
