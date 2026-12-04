import { SseDataDecoder } from "../../protocol/sse-data.js";
import { AnthropicMessagesStreamNormalizer, type AnthropicStreamOptions } from "./stream-normalizer.js";

function observeResponseFrame(
  frame: string,
  normalizer: AnthropicMessagesStreamNormalizer,
  evidence: AnthropicStreamOptions["disconnectionEvidence"],
): void {
  let event: unknown;
  try { event = JSON.parse(frame); } catch { evidence?.disqualify(); return; }
  evidence?.observeEvent(event);
  normalizer.consume(event);
  if (normalizer.hasTerminated) evidence?.disqualify();
}

// End the one upstream body before tracing tees it. All consumers therefore
// receive the terminal bytes and EOF, even if the provider keeps HTTP open.
export function bindAnthropicResponseLifetime(response: Response, options: AnthropicStreamOptions = {}): Response {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  const decoder = new SseDataDecoder();
  const normalizer = new AnthropicMessagesStreamNormalizer({ toolOutputName: options.toolOutputName });
  let stopped = false;
  const cancelUpstream = (reason?: unknown): void => {
    stopped = true;
    // Cleanup must not make protocol completion wait on transport teardown.
    void reader.cancel(reason).catch(() => {});
    reader.releaseLock();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await (options.disconnectionEvidence?.read(reader) ?? reader.read());
        if (stopped) return;
        if (done) {
          options.disconnectionEvidence?.recordUpstreamEof();
          stopped = true;
          controller.close();
          reader.releaseLock();
          return;
        }
        for (const frame of decoder.accept(value)) observeResponseFrame(frame, normalizer, options.disconnectionEvidence);
        controller.enqueue(value);
        if (!normalizer.hasTerminated) return;
        controller.close();
        cancelUpstream();
      } catch (error) {
        if (stopped) return;
        controller.error(error);
        cancelUpstream(error);
      }
    },
    cancel: cancelUpstream,
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
