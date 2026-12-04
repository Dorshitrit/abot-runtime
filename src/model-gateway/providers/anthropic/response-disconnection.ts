import {
  hasDisconnectedStreamReadCode,
  ProviderStreamDisconnectionError,
} from "../../protocol/provider-stream-disconnection.js";
import { isPlainObject } from "../../structured-output/format-contract.js";

const INCOMPLETE_RESPONSE_MESSAGE = "anthropic response not completed";

/**
 * Content-free proof that a started response lost its transport. One upstream
 * send owns this evidence, shared only with its trace and consumers.
 */
export class AnthropicResponseDisconnectionEvidence {
  private messageId?: string;
  private disqualified = false;
  private upstreamEof = false;

  constructor(private readonly signal?: AbortSignal) {}

  /** Only a well-formed `message_start` establishes that the provider began this response. */
  observeEvent(event: unknown): void {
    if (!isPlainObject(event) || typeof event.type !== "string") { this.disqualify(); return; }
    if (event.type !== "message_start") return;
    const id = isPlainObject(event.message) ? event.message.id : undefined;
    const startsOneResponse = typeof id === "string" && id.trim().length > 0 && this.messageId === undefined;
    if (!startsOneResponse) { this.disqualify(); return; }
    this.messageId = id as string;
  }

  /** A completed, failed or malformed stream is never a disconnection. */
  disqualify(): void { this.disqualified = true; }

  recordUpstreamEof(): void { this.upstreamEof = true; }

  private canClassifyDisconnection(): boolean {
    if (this.signal?.aborted) return false;
    return !this.disqualified;
  }

  /** Catch only the actual upstream reader; parser, sink and local faults stay untyped. */
  async read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>> {
    try {
      return await reader.read();
    } catch (error) {
      if (!this.canClassifyDisconnection()) throw error;
      if (!hasDisconnectedStreamReadCode(error)) throw error;
      const classified = new Error(error instanceof Error ? error.message : "provider stream disconnected", {
        cause: new ProviderStreamDisconnectionError(),
      });
      if (error instanceof Error) classified.name = error.name;
      throw classified;
    }
  }

  /** A clean EOF after `message_start` and before any terminal event is a lost transport. */
  assertNotDisconnected(): void {
    if (!this.canClassifyDisconnection()) return;
    if (!this.upstreamEof || !this.messageId) return;
    throw new Error(INCOMPLETE_RESPONSE_MESSAGE, { cause: new ProviderStreamDisconnectionError() });
  }
}
