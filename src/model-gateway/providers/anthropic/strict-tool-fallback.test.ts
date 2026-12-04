import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { estimateProviderEnvelopeInputTokens } from "../envelope-budget.js";
import {
  ANTHROPIC_TEST_KEY_ENV, anthropicParams, anthropicRequest, messageDelta, messageStart, messageStop, sse, toolUseBlock,
} from "./__tests__/anthropic-fixture.js";
import { createAnthropicProviderAdapter } from "./adapter.js";

const schema = { type: "object", additionalProperties: false, required: ["items"],
  properties: { items: { type: "array", maxItems: 3, items: { type: "string" } } } };
const enforcedFormat = { type: "json_schema" as const, name: "decision", strict: true, schema };
const unenforcedFormat = { type: "json_schema" as const, name: "decision", schema };
// Many bounded lists make the unenforced envelope clearly larger than the enforced one.
const boundedLists = Object.fromEntries(Array.from({ length: 100 }, (_, index) =>
  [`list${index}`, { type: "array", maxItems: 24, items: { type: "string" } }]));
const boundedListFormat = { type: "json_schema" as const, name: "decision", strict: true,
  schema: { type: "object", additionalProperties: false, required: Object.keys(boundedLists), properties: boundedLists } };
const estimatedInputTokens = (body: unknown) => estimateProviderEnvelopeInputTokens(body as Record<string, unknown>);

function accepted(): Response {
  return new Response(sse([messageStart, ...toolUseBlock(0, "decision", "{\"items\":[]}"), messageDelta("tool_use"), messageStop]), { status: 200 });
}

function refused(status = 400): Response {
  const error = { type: "invalid_request_error", message: "The compiled grammar is too large." };
  return new Response(JSON.stringify({ type: "error", error }), { status });
}

type SentTool = { name: string; strict?: boolean; input_schema: typeof schema };

function sentBodies(fetchImpl: ReturnType<typeof vi.fn>): { tools: SentTool[]; max_tokens: number }[] {
  return fetchImpl.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as { tools: SentTool[]; max_tokens: number });
}

async function invoke(adapter: ReturnType<typeof createAnthropicProviderAdapter>, fetchImpl: ReturnType<typeof vi.fn>, format: unknown = enforcedFormat) {
  return adapter.invoke(anthropicParams(anthropicRequest({ format } as Parameters<typeof anthropicRequest>[0]), fetchImpl as unknown as typeof fetch));
}

describe("anthropic strict tool fallback", () => {
  beforeEach(() => { process.env[ANTHROPIC_TEST_KEY_ENV] = "fixture-key"; });
  afterEach(() => { delete process.env[ANTHROPIC_TEST_KEY_ENV]; });

  test("resends a refused enforced request once without enforcement, then withholds it for that tool", async () => {
    const adapter = createAnthropicProviderAdapter();
    const fetchImpl = vi.fn(async () => accepted()).mockResolvedValueOnce(refused());
    expect((await invoke(adapter, fetchImpl)).kind).toBe("chat");
    const [first, second] = sentBodies(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(first!.tools[0]).toMatchObject({ name: "decision", strict: true });
    expect(first!.tools[0]!.input_schema.properties.items).not.toHaveProperty("maxItems");
    // The resend carries the live contract unchanged and never a larger output allowance.
    expect(second!.tools).toEqual([{ name: "decision", input_schema: schema }]);
    expect(second!.max_tokens).toBeLessThanOrEqual(first!.max_tokens);

    await invoke(adapter, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sentBodies(fetchImpl)[2]!.tools[0]).not.toHaveProperty("strict");
  });

  test("resends a refused enforced response subset once as the unenforced tool, then passes that subset over", async () => {
    const smaller = { type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", items: { type: "string", enum: ["only"] } } } };
    const offering = { ...unenforcedFormat, enforceableSubsets: [schema, smaller] };
    const adapter = createAnthropicProviderAdapter();
    const fetchImpl = vi.fn(async () => accepted()).mockResolvedValueOnce(refused());
    expect((await invoke(adapter, fetchImpl, offering)).kind).toBe("chat");
    const bodies = () => (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as {
      tools?: SentTool[]; output_config?: { format?: { schema: typeof schema } };
    });
    const [first, second] = bodies();
    expect(first).not.toHaveProperty("tools");
    expect(first!.output_config!.format!.schema.properties.items).not.toHaveProperty("maxItems");
    // The resend carries the full contract on the tool, unenforced.
    expect(second!.tools).toEqual([{ name: "decision", input_schema: schema }]);
    expect(second!.output_config ?? {}).not.toHaveProperty("format");

    // The refused subset is not asked for again; the next one offered is enforced instead.
    await invoke(adapter, fetchImpl, offering);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(bodies()[2]).not.toHaveProperty("tools");
    expect(bodies()[2]!.output_config!.format!.schema).toEqual(smaller);

    // With every offered subset refused, the tool carries the full contract.
    fetchImpl.mockResolvedValueOnce(refused());
    await invoke(adapter, fetchImpl, offering);
    await invoke(adapter, fetchImpl, offering);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(bodies()[5]!.tools).toEqual([{ name: "decision", input_schema: schema }]);
    expect(bodies()[5]!.output_config ?? {}).not.toHaveProperty("format");
  });

  test("lowers the resend's output allowance by the constraints it restores, so a full window is not overdrawn", async () => {
    const contextWindowTokens = 10_000;
    const request = anthropicRequest({ format: boundedListFormat });
    request.modelPolicy!.profiles!.claude!.contextWindowTokens = contextWindowTokens;
    const fetchImpl = vi.fn(async () => accepted()).mockResolvedValueOnce(refused());
    await createAnthropicProviderAdapter().invoke(anthropicParams(request, fetchImpl as unknown as typeof fetch));
    const [enforced, unenforced] = sentBodies(fetchImpl);
    // The enforced request used the whole window; the larger resend must still fit it.
    expect(estimatedInputTokens(enforced) + enforced!.max_tokens).toBe(contextWindowTokens);
    expect(estimatedInputTokens(unenforced)).toBeGreaterThan(estimatedInputTokens(enforced));
    expect(estimatedInputTokens(unenforced) + unenforced!.max_tokens).toBe(contextWindowTokens);
  });

  test("fails locally instead of resending when the restored constraints leave no room for output", async () => {
    const request = anthropicRequest({ format: boundedListFormat });
    const measure = vi.fn(async () => accepted());
    await createAnthropicProviderAdapter().invoke(anthropicParams(request, measure as unknown as typeof fetch));
    // A window with room for the enforced envelope and a few output tokens, but not for the larger one.
    request.modelPolicy!.profiles!.claude!.contextWindowTokens = estimatedInputTokens(sentBodies(measure)[0]) + 10;
    const fetchImpl = vi.fn(async () => refused());
    await expect(createAnthropicProviderAdapter().invoke(anthropicParams(request, fetchImpl as unknown as typeof fetch)))
      .rejects.toThrow("model_context_window_exceeded");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("returns the second failure and keeps asking for enforcement when the request fails both ways", async () => {
    const adapter = createAnthropicProviderAdapter();
    const fetchImpl = vi.fn(async () => refused());
    expect(await invoke(adapter, fetchImpl)).toMatchObject({ kind: "error", statusCode: 400 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fetchImpl.mockImplementation(async () => accepted());
    await invoke(adapter, fetchImpl);
    expect(sentBodies(fetchImpl)[2]!.tools[0]).toMatchObject({ strict: true });
  });

  test.each([
    ["a refusal of a request that asked for no enforcement", unenforcedFormat, 400],
    ["a failure of an enforced request that is not a refusal", enforcedFormat, 529],
  ])("does not resend after %s", async (_case, format, status) => {
    const fetchImpl = vi.fn(async () => refused(status));
    expect(await invoke(createAnthropicProviderAdapter(), fetchImpl, format)).toMatchObject({ kind: "error", statusCode: status });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("keeps the refusal memory inside one adapter instance", async () => {
    const fetchImpl = vi.fn(async () => accepted()).mockResolvedValueOnce(refused());
    await invoke(createAnthropicProviderAdapter(), fetchImpl);
    await invoke(createAnthropicProviderAdapter(), fetchImpl);
    expect(sentBodies(fetchImpl)[2]!.tools[0]).toMatchObject({ strict: true });
  });
});
