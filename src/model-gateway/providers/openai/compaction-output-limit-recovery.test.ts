import { afterEach, expect, test, vi } from "vitest";
import {
  compactContinuation, readCompactionEnvelope, semanticContractFixture,
} from "../../../runtime/__tests__/support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "../../../runtime/__tests__/support/semantic-compaction-replacement-fixture.js";
import {
  createSemanticCompactionSha256Fingerprint as hash, generateSemanticCompactionCandidateBatched,
} from "../../../runtime/context/semantic-compaction/index.js";
import { createModelGatewayClient } from "../../client.js";
import { createChatHandler, type GatewayResponse } from "../../server.js";
import type { ChatMessage, ModelGatewayRequest } from "../../types.js";
import { nativeRequest, sse } from "./__tests__/native-function-fixture.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const discardedDigest = "Unconfirmed batch output.";
const usage = { input_tokens: 42, output_tokens: 10, total_tokens: 52 };

function providerResponse(messages: ChatMessage[], batches: string[][]): Response {
  const envelope = readCompactionEnvelope(messages);
  const refs = envelope.newSources!.map((source) => source.sourceRef);
  batches.push(refs);
  expect(JSON.stringify(envelope)).not.toContain(discardedDigest);
  const cut = refs.length > 1;
  const functionCall = {
    type: "function_call", id: "fc_compaction", call_id: "fixture-call",
    name: "context_compaction", status: "completed",
    arguments: JSON.stringify({
      continuation: compactContinuation({ evidenceRefs: refs }),
      sourceDigests: semanticCompactionReplacementSlots(envelope, (ref) =>
        cut ? discardedDigest : `Verified ${ref}`),
    }),
  };
  const terminal = cut
    ? { type: "response.incomplete", response: {
        status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [functionCall], usage,
      } }
    : { type: "response.completed", response: { status: "completed", output: [functionCall], usage } };
  return new Response(sse([
    { type: "response.function_call_arguments.done", item_id: functionCall.id,
      output_index: 0, arguments: functionCall.arguments },
    { type: "response.output_item.done", output_index: 0, item: functionCall },
    terminal,
  ]), { headers: { "Content-Type": "text/event-stream" } });
}

test("OpenAI output truncation discards provisional arguments and commits both sources after repartitioning", async () => {
  vi.stubEnv("NATIVE_TEST_KEY", "fixture-only");
  const fixture = semanticContractFixture({ policy: "execution-agent-v1" });
  const batches: string[][] = [];
  const handler = createChatHandler({
    modelPolicy: nativeRequest.modelPolicy,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      expect(payload.tool_choice).toEqual({ type: "function", name: "context_compaction" });
      return providerResponse(payload.input, batches);
    },
  });
  const gatewayFetch: typeof fetch = async (_url, init) => {
    const chunks: string[] = [];
    const headers = new Headers();
    const response: GatewayResponse = {
      setHeader: (name, value) => headers.set(name, value),
      write: (chunk) => { chunks.push(chunk); },
      end: (chunk) => { if (chunk) chunks.push(chunk); },
    };
    await handler(JSON.parse(String(init?.body)) as ModelGatewayRequest, response);
    return new Response(chunks.join(""), { status: response.statusCode ?? 200, headers });
  };
  vi.stubGlobal("fetch", gatewayFetch);
  const client = createModelGatewayClient({ baseUrl: "http://gateway-fixture.test" });
  const results: Awaited<ReturnType<typeof client.invoke>>[] = [];
  fixture.invoke.mockImplementation(async (input) => {
    const result = await client.invoke(input);
    results.push(result);
    return result;
  });
  const sources = [fixture.source, {
    sourceRef: "additional-source", content: "Additional fact.", sourceFingerprint: hash("Additional fact."),
  }];

  const candidate = await generateSemanticCompactionCandidateBatched({ ...fixture.params, sources });
  const refs = sources.map((source) => source.sourceRef);
  expect(batches).toEqual([refs, [refs[0]], [refs[1]]]);
  expect(results[0]).toMatchObject({
    text: "", meta: { terminalEventCount: 1, providerCompletionReason: "max_output_tokens",
      usage: { inputTokens: 42, outputTokens: 10, totalTokens: 52 } },
  });
  expect(fixture.store.get(fixture.params.scopeId)).toBeUndefined();
  fixture.store.commit(candidate);
  const expectedDigests = sources.map(({ sourceRef, sourceFingerprint }) => ({
    sourceRef, sourceFingerprint, digest: `Verified ${sourceRef}`,
  }));
  expect(fixture.store.get(fixture.params.scopeId)?.sourceDigests).toEqual(expectedDigests);
});
