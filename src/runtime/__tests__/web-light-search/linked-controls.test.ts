import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { parseSearchControls } from "../../../../plugins/web/source/parameters.js";
import { validateToolNormalInvocationInput } from "../../../capabilities/normal-invocation/validator.js";
import type { RegisteredToolNormalInvocation } from "../../../capabilities/tool-types.js";
import { projectAvailableTools } from "../../capabilities/tool-availability.js";
import { registryFixture } from "./registry-fixture.js";
import { article, fixtureResponse, fixtureSource } from "./search-fixture.js";

const start = "https://start.example/index";
const controls = { topic: "מחקר חלל", startUrls: [start] };
const unavailable = { ok: false, errorCode: "web_search_option_unsupported" };

function searchOperations(entries: readonly RegisteredToolNormalInvocation[]) {
  const search = entries.find(({ toolName }) => toolName === "web_search");
  if (!search) throw new Error("Expected web_search to remain available");
  return search.contract.operations;
}

function expectLinkedHidden(
  entries: readonly RegisteredToolNormalInvocation[],
) {
  const ids = searchOperations(entries).map((op) => op.operationId);
  expect(ids).toContain("search_one");
  expect(ids).not.toContain("search_linked");
}

describe("Light linked search controls", () => {
  test("finds a previously unknown site from an anchor and binds the exact web_open target", async () => {
    const destination = `https://${randomUUID()}.example/study`;
    const { prepare, get, context } = registryFixture();
    let includeLink = true;
    get.mockImplementation(async ({ url }) => {
      if (url === "https://start.example/robots.txt")
        return fixtureResponse(url, "User-agent: *\nAllow: /");
      if (url === destination)
        return fixtureResponse(
          url,
          article("מחקר חלל", "Verified telescope measurement 731."),
        );
      if (url !== start) throw new Error("Unexpected HTTP target");
      const anchor = includeLink
        ? `<a href="${destination}#summary">מחקר חלל</a>`
        : "";
      return fixtureResponse(
        url,
        '<meta name="robots" content="noindex,follow"><main>Directory' +
          anchor +
          "</main>",
      );
    });
    const tools = await prepare();
    const availableTools = projectAvailableTools(
      tools.listNormalInvocations!(),
    );
    const call = { tool: "web_search", params: controls };
    const result = await tools.execute(call, {
      ...context,
      sharedState: { availableTools },
    });
    expect(result).toMatchObject({
      ok: true,
      data: {
        hasData: true,
        itemCount: 1,
        eventMeta: {
          urls: [],
          lightSearch: {
            scope: "linked_pages",
            sources: [],
            unopenedLinks: [
              { url: destination, linkedFrom: start, title: controls.topic },
            ],
          },
          webSources: { sources: [] },
        },
      },
    });
    expect(result.content).toContain(destination);
    expect(result.content).not.toContain("731.");
    const target = result.content?.match(
      /open_target_json: "(w_[\w-]{10})"/u,
    )?.[1];
    expect(target).toBeTruthy();
    const open = { tool: "web_open", params: { target } };
    const binding = await tools.getAdapter!("web_open")!.executionBinding!(
      open,
      { toolPermissionMode: "ask" },
    );
    expect(binding.metadata?.displayTarget).toBe(destination);
    expect(get.mock.calls.map(([r]) => r.url)).toEqual([
      "https://start.example/robots.txt",
      start,
    ]);
    const opened = await tools.execute(open, context);
    expect(opened.content).toContain("Verified telescope measurement 731.");
    expect(get.mock.calls[2]![0].url).toBe(destination);
    includeLink = false;
    const repeated = await tools.execute(call, context);
    expect(repeated).toMatchObject({
      ok: true,
      data: { hasData: false, itemCount: 0 },
    });
    expect(repeated.content).not.toContain(destination);
    expect(get.mock.calls.slice(3).map(([r]) => r.url)).toEqual([
      "https://start.example/robots.txt",
      start,
    ]);
  });

  test("offers bounded linked search with reader access", async () => {
    const { prepare, get } = registryFixture();
    const active = await prepare();
    const operations = searchOperations(active.listNormalInvocations!());
    const linked = operations.find((op) => op.operationId === "search_linked");
    expect(linked?.approval).toBe("request_policy");
    expect(linked?.input).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        topic: { type: "string", minLength: 1, maxLength: 400 },
        startUrls: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: { type: "string", minLength: 1, maxLength: 500 },
        },
      },
      required: ["topic", "startUrls"],
    });
    const maximum = {
      topic: "x".repeat(400),
      startUrls: [
        start.padEnd(500, "x"),
        "https://two.example/",
        "https://three.example/",
      ],
    };
    const validate = active.getAdapter!("web_search")!.validateCall!;
    for (const params of [controls, maximum]) {
      const matching = operations.filter(
        (op) => validateToolNormalInvocationInput(op, params).ok,
      );
      expect(matching).toEqual([linked]);
      expect(validate({ tool: "web_search", params })).toBeNull();
    }
    expect(get).not.toHaveBeenCalled();
  });

  test("hides linked search and rejects unbound calls", async () => {
    const { registry, get, context } = registryFixture();
    expectLinkedHidden(await registry.discoverOperations!());
    const rawHandler = registry.getImplementations().web_search!;
    expect(await rawHandler(controls)).toMatchObject(unavailable);
    const unbound = [
      await registry.prepareRequest!(),
      await registry.prepareRequest!({ requestId: context.requestId }),
      await registry.prepareRequest!({ requestState: context.requestState }),
    ];
    for (const tools of unbound) {
      expectLinkedHidden(tools.listNormalInvocations!());
      const handler = tools.getImplementations().web_search!;
      expect(await handler(controls, context)).toMatchObject(unavailable);
    }
    expect(get).not.toHaveBeenCalled();
  });

  test.each([
    { apiKey: "fixture-brave-key" },
    { light: { sources: [fixtureSource("start", "orbit")] } },
    { light: { sources: [] } },
    { missing: "web_open" },
    { missing: "web_fetch" },
    { missing: "search_linked" },
  ])("hides and rejects linked search for %j", async (options) => {
    const { prepare, get, context } = registryFixture(options);
    const active = await prepare();
    expectLinkedHidden(active.listNormalInvocations!());
    const handler = active.getImplementations().web_search!;
    expect(await handler(controls, context)).toMatchObject(unavailable);
    expect(get).not.toHaveBeenCalled();
  });

  test.each(["web_fetch", "web_open"])(
    "checks again when the grant loses %s after request preparation",
    async (missing) => {
      const { prepare, get, context } = registryFixture();
      const active = await prepare();
      const offered = projectAvailableTools(active.listNormalInvocations!())!;
      const availableTools = offered.filter(
        (entry) => entry.toolName !== missing,
      );
      expect(availableTools.map((entry) => entry.operationId)).toContain(
        "search_linked",
      );
      const result = await active.getImplementations().web_search!(controls, {
        requestState: context.requestState,
        sharedState: { availableTools },
      });
      expect(result).toMatchObject(unavailable);
      expect(get).not.toHaveBeenCalled();
    },
  );

  test("retains the search tool without granting linked discovery", async () => {
    const { prepare, get, context } = registryFixture();
    const active = await prepare();
    const availableTools = projectAvailableTools(
      active.listNormalInvocations!(),
    )!.filter((entry) => entry.operationId !== "search_linked");
    expect(availableTools.map((item) => item.operationId)).toContain(
      "search_one",
    );
    const result = await active.getImplementations().web_search!(controls, {
      requestState: context.requestState,
      sharedState: { availableTools },
    });
    expect(result).toMatchObject(unavailable);
    expect(get).not.toHaveBeenCalled();
  });

  test("collapses equivalent start URLs and removes fragments", () => {
    const startUrls = [
      "https://START.example:443/index#top",
      start,
      start + "#another",
    ];
    const parsed = parseSearchControls({ ...controls, startUrls }, true);
    expect(parsed.queries).toEqual([controls.topic]);
    expect(parsed.options.startUrls).toEqual([start]);
  });

  test.each([
    { topic: controls.topic },
    { startUrls: [start] },
    { ...controls, topic: null },
    { ...controls, topic: "  " },
    { ...controls, topic: "x".repeat(401) },
    { ...controls, topic: Array(51).fill("word").join(" ") },
    { ...controls, query: "another topic" },
    { ...controls, terms: ["another topic"] },
    { ...controls, includeDomains: ["start.example"] },
    { ...controls, startUrls: null },
    { ...controls, startUrls: start },
    { ...controls, startUrls: [] },
    { ...controls, startUrls: [start, start, start, start] },
    { ...controls, startUrls: [start.padEnd(501, "x")] },
    { ...controls, startUrls: [start + "א".repeat(180)] },
    { ...controls, startUrls: [start, " "] },
    { ...controls, startUrls: [start, "/relative"] },
    { ...controls, startUrls: ["http://start.example/"] },
    { ...controls, startUrls: ["https:start.example/"] },
    { ...controls, startUrls: ["https://sta\nrt.example/"] },
    { ...controls, startUrls: ["https://%73tart.example/"] },
    { ...controls, startUrls: ["https://start.example:/"] },
    { ...controls, startUrls: ["https://start.example:8443/"] },
    { ...controls, startUrls: ["https://user@start.example/"] },
    { ...controls, startUrls: ["https://localhost/"] },
    { ...controls, startUrls: [start, "https://127.0.0.1/"] },
    { ...controls, startUrls: ["https://[::1]/"] },
  ])("rejects invalid controls before HTTP %#", async (params) => {
    const { prepare, get, context } = registryFixture();
    const active = await prepare();
    const validate = active.getAdapter!("web_search")!.validateCall!;
    expect(validate({ tool: "web_search", params })).toMatchObject({
      error: expect.stringMatching(/\S/),
    });
    const handler = active.getImplementations().web_search!;
    expect(await handler(params, context)).toMatchObject({ ok: false });
    expect(get).not.toHaveBeenCalled();
  });
});
