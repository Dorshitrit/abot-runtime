import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createWebPlugin } from "../../../plugins/web/source/plugin.js";
import { validateToolNormalInvocationInput } from "../../capabilities/normal-invocation/validator.js";
import type { ToolExecutionResult } from "../../capabilities/tool-types.js";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { RequestToolState } from "../capabilities/request-tool-state.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { validateManifestEntrypoint } from "../plugins/entrypoint-validation.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import {
  fixtureContext,
  fixtureHttp,
  fixtureResponse,
} from "./web-light-search/search-fixture.js";

const article = "https://journal.example/report";
const blocked = "https://publisher.example/blocked";
const outside = "https://outside.example/other";
const match = "Final measurement was 721 degrees.";
const before = "Opening measurement was provisional.";
const lines = [
  before,
  ...Array.from({ length: 250 }, (_, i) => `Record ${i}: ${"x".repeat(240)}`),
  match,
];
const states = new Set<RequestToolState>();

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  resetDebugLoggerConfig();
  await Promise.all(Array.from(states, (state) => state.dispose()));
  states.clear();
});

// Use the real manifest and source handlers with deterministic HTTP.
function harness() {
  const pluginRoot = join(process.cwd(), "plugins", "web");
  const manifestPath = join(pluginRoot, "plugin.json");
  const manifest = parseAgentPluginManifest(
    JSON.parse(readFileSync(manifestPath, "utf8")),
    "web",
  );
  const extension = manifest.extensions[ABOT_RUNTIME_EXTENSION];
  const ids = Object.keys(extension.capabilities);
  const { capabilities } = projectManifestRuntimeContract(
    { pluginRoot, manifestPath, manifest },
    ids,
  );
  const http = fixtureHttp(({ url }) => {
    if (new URL(url).hostname === "api.search.brave.com") {
      const results = [
        {
          url: article,
          title: "Report",
          description: "Discovery excerpt.",
          page_age: "2026-04-01T08:15:00Z",
        },
        {
          url: outside,
          title: "Another report",
          description: "Other excerpt.",
          page_age: "2026-04-01T08:15:00Z",
        },
      ];
      return fixtureResponse(url, JSON.stringify({ web: { results } }), {
        contentType: "application/json",
      });
    }
    if (url === blocked)
      return fixtureResponse(url, "Denied.", { status: 403 });
    if (url === article)
      return fixtureResponse(url, lines.join("\n"), {
        contentType: "text/plain",
      });
    if (url === outside)
      return fixtureResponse(
        url,
        '<main><p>A different document.</p><a href="/intro">Intro</a><a href="/data">Data</a></main>',
      );
    throw new Error("Unexpected fixture transport target.");
  });
  const context = {
    ...fixtureContext(undefined),
    secrets: { get: () => "fixture-key" },
  };
  const plugin = validateManifestEntrypoint({
    pluginId: "web",
    expectedCapabilityIds: ids,
    requiresRequestBinding: extension.requiresRequestBinding,
    raw: createWebPlugin(context, http),
  });
  const registry = createConfiguredToolRegistry(
    undefined,
    capabilities.map((capability) => ({
      ...capability,
      implementation: plugin.handlers[capability.definition.name]!,
      adapter: plugin.adapters?.[capability.definition.name],
      prepareRequest: plugin.prepareRequest,
    })),
  );

  async function prepare(requestId: string, saved?: unknown) {
    const state = new RequestToolState();
    states.add(state);
    if (saved !== undefined) state.restore(saved);
    const prepared = await registry.prepareRequest!({
      requestId,
      requestState: state.port,
    });
    state.assertRestoredStateClaimed();

    function call(
      tool: string,
      params: Record<string, unknown>,
      abortSignal?: AbortSignal,
      available?: string[],
    ) {
      const contract = prepared.listNormalInvocations!().find(
        (entry) => entry.toolName === tool,
      )?.contract;
      const declared = contract?.operations.some(
        (op) => validateToolNormalInvocationInput(op, params).ok,
      );
      expect(
        declared,
        `No prepared operation accepts this call to ${tool}`,
      ).toBe(true);
      return prepared.execute(
        { tool, params },
        {
          requestState: state.port,
          abortSignal,
          ...(available
            ? {
                sharedState: {
                  availableTools: available.map((toolName) => ({
                    toolName,
                    pluginName: "web",
                    operationId: "test",
                    summary: "test",
                    catalogGroups: [],
                  })),
                },
              }
            : {}),
        },
      );
    }

    async function checkpoint() {
      const saved = JSON.parse(JSON.stringify(state.snapshot())) as unknown;
      await state.dispose();
      states.delete(state);
      return saved;
    }
    async function binding(params: Record<string, unknown>) {
      const resolve = prepared.getAdapter!("web_open")?.executionBinding;
      if (!resolve) throw new Error("Missing target binding");
      return resolve(
        { tool: "web_open", params },
        { toolPermissionMode: "full_access" },
      );
    }
    return { call, checkpoint, binding };
  }
  return { prepare, requests: http.requests };
}

function candidate(result: ToolExecutionResult) {
  expect(result.ok).toBe(true);
  const field = result.content.match(/^\s*source_id_json:\s*("[^"]+")/mu);
  expect(field).toBeTruthy();
  return JSON.parse(field![1]!) as string;
}

function documentId(result: ToolExecutionResult, expectedUrl: string) {
  expect(result.ok).toBe(true);
  const docs = result.data?.eventMeta?.documents;
  expect(docs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: expect.any(String), url: expectedUrl }),
    ]),
  );
  return (docs as { source: string; url: string }[]).find(
    (doc) => doc.url === expectedUrl,
  )!.source;
}

describe("request-owned web research", () => {
  test("resumes discovery and document snapshots, then finds and reads beyond 60k without network", async () => {
    const { prepare, requests } = harness();
    const first = await prepare("owner");
    const search = await first.call("web_search", { query: "report" });
    const target = candidate(search);
    expect(search.content).toContain("Discovery excerpt.");
    expect(search.content).not.toContain(before);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).hostname).toBe("api.search.brave.com");

    const unread = await first.call("web_read", { source: target });
    expect(unread).toMatchObject({
      ok: false,
      errorCode: "web_reference_invalid",
    });
    expect(requests).toHaveLength(1);
    const binding = await first.binding({ target });
    expect(binding.metadata?.displayTarget).toBe(article);
    const second = await prepare("owner", await first.checkpoint());
    expect((await second.binding({ target })).identity).toBe(binding.identity);
    const opened = await second.call("web_open", { target });
    const source = documentId(opened, article);
    expect(opened.content).toContain(before);
    expect(opened.content).not.toContain(match);
    expect(requests.map((request) => request.url).slice(1)).toEqual([article]);

    const third = await prepare("owner", await second.checkpoint());
    const found = await third.call("web_find", {
      sources: [source],
      text: "Final measurement",
    });
    expect(found.ok).toBe(true);
    expect(found.content).toContain('view="matching excerpts"');
    expect(found.data?.eventMeta?.documents).toMatchObject([
      { partialView: true, partialContent: false },
    ]);
    expect(found.content).toContain(match);
    expect(found.content).toContain(
      `L${lines.length} ${JSON.stringify(match)}`,
    );
    const read = await third.call("web_read", {
      source,
      start: lines.length,
      end: lines.length,
    });
    expect(read.ok).toBe(true);
    expect(read.content).toContain(match);
    expect(read.content).not.toContain(before);
    expect(
      documentId(await third.call("web_open", { target: article }), article),
    ).toBe(source);
    expect(requests).toHaveLength(2);
  });

  test("does not resolve a different request's IDs or adopt its saved state", async () => {
    const { prepare, requests } = harness();
    const original = await prepare("original");
    const target = candidate(
      await original.call("web_search", { queries: ["report", "data"] }),
    );
    expect(requests).toHaveLength(2);
    const source = documentId(
      await original.call("web_open", { target }),
      article,
    );
    const other = await prepare("other");
    expect(await other.call("web_open", { target })).toMatchObject({
      ok: false,
    });
    expect(await other.call("web_read", { source })).toMatchObject({
      ok: false,
    });
    expect(
      await other.call("web_find", { sources: [source], text: "record" }),
    ).toMatchObject({ ok: false });
    await expect(
      prepare("other", await original.checkpoint()),
    ).rejects.toMatchObject({ code: "web_reference_invalid" });
    expect(requests).toHaveLength(3);
  });

  test("rejects a restored page when its recorded request URL no longer matches the reference", async () => {
    const { prepare, requests } = harness();
    const original = await prepare("owner");
    documentId(await original.call("web_open", { target: article }), article);
    const saved = JSON.stringify(await original.checkpoint());
    const changed = JSON.parse(saved, (key, value) =>
      key === "requestedUrl" && value === article ? outside : value,
    );
    expect(JSON.stringify(changed)).not.toBe(saved);
    await expect(prepare("owner", changed)).rejects.toMatchObject({
      code: "web_reference_invalid",
    });
    expect(requests).toHaveLength(1);
  });

  test("applies filtered discovery to returned results without downloading the pages", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("filtered");
    const search = await request.call("web_search", {
      terms: ["measurements"],
      includeDomains: ["journal.example"],
      from: "2026-01-01",
      to: "2026-12-01",
      language: "en",
      country: "US",
      page: 2,
    });
    expect(search.ok).toBe(true);
    expect(search.content).toContain(article);
    expect(search.content).not.toContain(outside);
    expect(requests).toHaveLength(1);
    const params = new URL(requests[0]!.url).searchParams;
    expect(params.get("freshness")).toBe("2026-01-01to2026-12-01");
    expect(params.get("search_lang")).toBe("en");
    expect(params.get("country")).toBe("US");
    expect(params.get("offset")).toBe("2");
  });

  test("reports the effective Brave scope while preserving Hebrew and the requested day", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("locale");
    const search = await request.call("web_search", {
      terms: ["כתבות אקטואליות מהיום", "חדשות"],
      country: "il",
      language: "HE",
      from: "2026-04-01",
      to: "2026-04-01",
      includeDomains: ["journal.example"],
      page: 1,
    });
    expect(search.ok).toBe(true);
    expect(requests).toHaveLength(2);
    for (const { url } of requests) {
      const sent = new URL(url).searchParams;
      expect(sent.get("country")).toBe("ALL");
      expect(sent.get("search_lang")).toBe("he");
      expect(sent.get("freshness")).toBe("2026-04-01to2026-04-01");
      expect(sent.get("offset")).toBe("1");
      expect(sent.get("q")).toContain("site:journal.example");
    }
    expect(search.content).toContain(article);
    expect(search.content).not.toContain(outside);
    expect(search.content.match(/country IL.*ALL/g)).toHaveLength(1);
    expect(search.data?.eventMeta?.filterNotices).toEqual([
      expect.stringMatching(/country IL.*ALL/),
    ]);
  });

  test("binds a search ID and its exact URL to a single download in one batch", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("alias");
    const target = candidate(
      await request.call("web_search", { query: "report" }),
    );
    const params = { targets: [target, article] };
    const explicit = await request.binding({ target: article });
    expect((await request.binding(params)).identity).toBe(explicit.identity);
    const opened = await request.call("web_open", params);
    documentId(opened, article);
    expect(opened.data?.eventMeta?.documents).toHaveLength(1);
    expect(requests.map((request) => request.url).slice(1)).toEqual([article]);
  });

  test("cancelling one concurrent open leaves the other caller's document available", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("concurrent");
    const cancel = new AbortController();
    const keep = new AbortController();
    const params = { target: article };
    const cancelled = request.call("web_open", params, cancel.signal);
    const ongoing = request.call("web_open", params, keep.signal);
    cancel.abort();
    expect(await cancelled).toMatchObject({
      ok: false,
      interruption: "aborted",
    });
    const source = documentId(await ongoing, article);
    expect((await request.call("web_read", { source })).content).toContain(
      before,
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]?.abortSignal).toBe(cancel.signal);
    expect(requests[1]?.abortSignal).toBe(keep.signal);
  });

  test("keeps openable evidence when one of several requested pages fails", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("open-many");
    const result = await request.call("web_open", {
      targets: [blocked, article],
    });
    const source = documentId(result, article);
    expect(result.content).toContain(before);
    expect(result.content).toContain("403");
    const read = await request.call("web_read", { source, start: 1, end: 1 });
    expect(read.content).toContain(before);
    expect(requests).toHaveLength(2);
  });

  test("reads explicit link windows and searches multiple open documents without following links", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("links");
    const opened = await request.call("web_open", {
      targets: [article, outside],
    });
    const first = documentId(opened, article);
    const second = documentId(opened, outside);
    const links = await request.call("web_read", {
      source: second,
      linkStart: 2,
    });
    expect(links.ok).toBe(true);
    expect(links.content).toContain("https://outside.example/data");
    expect(links.content).not.toContain("https://outside.example/intro");
    const found = await request.call("web_find", {
      sources: [second, first],
      text: "FINAL measurement",
    });
    expect(found.ok).toBe(true);
    expect(found.content).toContain(match);
    expect(requests.map((request) => request.url)).toEqual([article, outside]);
  });

  test("keeps standalone content when the final agent grant narrows a prepared catalog", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("studio");
    const search = await request.call(
      "web_search",
      { query: "report" },
      undefined,
      ["web_search"],
    );
    expect(search.ok).toBe(true);
    expect(search.content).toContain(before);
    expect(search.content).not.toContain("source_id_json");
    const count = requests.length;
    const opened = await request.call(
      "web_open",
      { target: outside },
      undefined,
      ["web_search", "web_open"],
    );
    expect(opened.ok).toBe(false);
    expect(requests).toHaveLength(count);
  });

  test("opens exact URLs from the original agent operation for follow-up without repeating HTTP", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("continued");
    const result = await request.call("web_fetch", { url: article });
    const source = documentId(result, article);
    const found = await request.call("web_find", {
      sources: [source],
      text: "Final measurement",
    });
    expect(found.content).toContain(match);
    expect(requests).toHaveLength(1);
  });

  test("returns one legacy receipt per target across success and HTTP failure", async () => {
    const { prepare, requests } = harness();
    const request = await prepare("old-client");
    const result = await request.call("web_fetch", {
      urls: [blocked, article],
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain(before);
    expect(result.data?.eventMeta).toMatchObject({
      sourceFetchErrors: [{ url: blocked, errorCode: "web_fetch_http_error" }],
      webSources: {
        sources: [
          { url: blocked, retrieval: "failed" },
          { url: article, retrieval: "retrieved", presentation: "content" },
        ],
      },
    });
    expect(requests).toHaveLength(2);
  });
});
