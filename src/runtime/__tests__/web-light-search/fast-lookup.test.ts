import { describe, expect, test } from "vitest";

import type { ToolPermissionMode } from "../../../capabilities/tool-permission-mode.js";
import { projectAvailableTools } from "../../capabilities/tool-availability.js";
import { registryFixture } from "./registry-fixture.js";
import { article, fixtureResponse, fixtureSource } from "./search-fixture.js";

const home = "https://hub.example/";
const guide = home + "guide";
const robots = home + "robots.txt";
const local = home + "study";
const external = "https://journal.example/study";
const topic = "מחקר חלל";
const siteQuery = { query: "site:hub.example " + topic };
const guideQuery = { query: guide + " " + topic };
const filtered = { terms: [topic], includeDomains: ["hub.example"] };

function directory(url: string, directives: string) {
  const links =
    url === home
      ? `<a href="${external}">${topic}</a><a href="/study#section">${topic}</a>`
      : `<a href="${external}#section">${topic}</a>`;
  return `<meta name="robots" content="${directives}"><main>
    <a hidden href="/hidden">${topic}</a>
    <a href="/photos">Gallery</a>
    <a href="https://unrelated.example/photos">Gallery</a>
    ${links}</main>`;
}

type Setup = {
  executionPolicy?: string | null;
  mode?: ToolPermissionMode | null;
  revoke?: string;
  missing?: string;
  light?: unknown;
  apiKey?: string;
};

const deniedLookup = [
  { mode: "ask" },
  { mode: null },
  { revoke: "catalog" },
  { revoke: "search_linked" },
  { revoke: "web_open" },
  { revoke: "web_fetch" },
  { missing: "search_linked" },
  { light: { sources: [fixtureSource("restricted", "space")] } },
  { light: { sources: [] } },
  { apiKey: "fixture-brave-key" },
] satisfies Setup[];

async function prepare(options: Setup = {}, directives = "noindex,follow") {
  const {
    executionPolicy = "supervisor-worker-v1",
    mode = "full_plus",
    revoke,
  } = options;
  const { registry, context, get } = registryFixture(options);
  const tools = await registry.prepareRequest!({
    ...context,
    ...(executionPolicy ? { executionPolicy } : {}),
  });
  const offered = projectAvailableTools(tools.listNormalInvocations!())!;
  const availableTools = offered.filter(
    (entry) => entry.operationId !== revoke && entry.toolName !== revoke,
  );
  const callContext = {
    ...context,
    ...(mode ? { executionAuthority: { toolPermissionMode: mode } } : {}),
    ...(revoke === "catalog" ? {} : { sharedState: { availableTools } }),
  };
  get.mockImplementation(async ({ url }) => {
    if (new URL(url).pathname === "/robots.txt")
      return fixtureResponse(url, "User-agent: *\nAllow: /");
    if (url === home || url === guide)
      return fixtureResponse(url, directory(url, directives));
    if (url === external)
      return fixtureResponse(url, article(topic, "Measured value 5871."));
    if (options.apiKey)
      return fixtureResponse(url, JSON.stringify({ web: { results: [] } }), {
        contentType: "application/json",
      });
    return fixtureResponse(url, article("Catalog"));
  });
  return {
    operations: tools.listNormalInvocations!().find(
      (item) => item.toolName === "web_search",
    )!.contract.operations,
    fixtureUrls: () =>
      get.mock.calls
        .map(([request]) => request.url)
        .filter((url) => new URL(url).hostname.endsWith(".example")),
    search: (params: Record<string, unknown>) =>
      tools.execute({ tool: "web_search", params }, callContext),
    open: (target: string) =>
      tools.execute({ tool: "web_open", params: { target } }, callContext),
  };
}

describe("SUPER Light fast lookup", () => {
  test("only offers the supported optional country to SUPER Light and keeps provider checks", async () => {
    const current = await prepare();
    const filteredInput = (scenario: typeof current) =>
      scenario.operations.find((op) => op.operationId === "search_filtered")!
        .input;
    const input = filteredInput(current);
    expect(input.properties.country).toEqual({ type: "string", enum: ["ALL"] });
    expect(input.required).not.toContain("country");
    for (const other of [
      { executionPolicy: "execution-agent-v1" },
      { apiKey: "fixture-brave-key" },
      { light: { sources: [] } },
    ]) {
      expect(
        filteredInput(await prepare(other)).properties.country,
      ).toMatchObject({ type: "string", minLength: 2, maxLength: 3 });
    }
    expect((await current.search({ ...filtered, country: "US" })).ok).toBe(
      false,
    );
    expect(current.fixtureUrls()).toEqual([]);
    for (const country of [null, "ALL"]) {
      expect((await current.search({ ...filtered, country })).ok).toBe(true);
    }
  });

  test.each([
    { params: siteQuery, mode: "full_plus", start: home, destination: local },
    { params: filtered, mode: "full_access", start: home, destination: local },
    {
      params: guideQuery,
      mode: "full_plus",
      start: guide,
      destination: external,
    },
  ] as const)(
    "discovers an unopened target from $params under $mode",
    async ({ params, mode, start, destination }) => {
      const { search, open, fixtureUrls } = await prepare({ mode });
      const result = await search(params);
      expect(result.ok).toBe(true);
      expect(fixtureUrls()).toEqual([robots, start]);
      const target = result.content?.match(/"(w_[\w-]{10})"/u)?.[1];
      expect(target).toBeTruthy();
      expect(result.data).toMatchObject({
        hasData: true,
        itemCount: 1,
        eventMeta: {
          urls: [],
          fetchedUrls: [],
          lightSearch: {
            scope: "linked_pages",
            fastLookup: true,
            sources: [],
            unopenedLinks: [
              {
                url: destination,
                linkedFrom: start,
                title: topic,
                sourceId: target,
              },
            ],
          },
          webSources: { sources: [] },
        },
      });
      expect(result.content).toContain(destination);
      if (start === home) {
        expect(result.content).not.toContain(external);
        return;
      }
      expect(result.content).not.toContain("Measured value 5871.");
      const opened = await open(target!);
      expect(opened.content).toContain("Measured value 5871.");
      expect(opened.data?.eventMeta).toMatchObject({
        documents: [{ source: target, url: external }],
        webSources: {
          sources: [
            { url: external, retrieval: "retrieved", presentation: "content" },
          ],
        },
      });
      expect(fixtureUrls()).toEqual([robots, guide, external]);
    },
  );

  test.each([{ executionPolicy: null }, ...deniedLookup])(
    "never contacts the supplied site for %j",
    async (options) => {
      const { search, fixtureUrls } = await prepare(options);
      for (const params of [siteQuery, filtered, guideQuery]) {
        const result = await search(params);
        expect(result).not.toMatchObject({
          data: { eventMeta: { lightSearch: { fastLookup: true } } },
        });
      }
      expect(fixtureUrls().map((url) => new URL(url).hostname)).not.toContain(
        "hub.example",
      );
    },
  );
});

describe("EA Light explicit site search", () => {
  const executionPolicy = "execution-agent-v1";

  test.each([
    { mode: "full_plus", params: siteQuery },
    { mode: "full_access", params: { queries: [siteQuery.query] } },
    { mode: "full_plus", params: { ...filtered, terms: [siteQuery.query] } },
  ] as const)(
    "limits results and unopened links to the requested site for $params under $mode",
    async ({ mode, params }) => {
      const { search, fixtureUrls } = await prepare(
        { executionPolicy, mode },
        "index,follow",
      );
      const result = await search(params);
      expect(result.ok).toBe(true);
      expect(fixtureUrls()).toEqual([robots, home]);
      expect(result.data).toMatchObject({
        hasData: true,
        itemCount: 2,
        eventMeta: {
          urls: [home],
          lightSearch: {
            sources: [{ url: home }],
            unopenedLinks: [
              {
                url: local,
                linkedFrom: home,
                title: topic,
                sourceId: expect.any(String),
              },
            ],
          },
          webSources: { sources: [{ url: home, retrieval: "retrieved" }] },
        },
      });
      expect(result.content).toContain(local);
      expect(result.content).not.toContain(external);
    },
  );

  test.each([
    filtered,
    guideQuery,
    { query: "-site:hub.example " + topic },
    { terms: [siteQuery.query], excludeDomains: ["hub.example"] },
    { terms: [siteQuery.query], includeDomains: ["other.example"] },
  ])(
    "does not contact a site without a permitted positive filter for %j",
    async (params) => {
      const { search, fixtureUrls } = await prepare({ executionPolicy });
      const result = await search(params);
      expect(result.ok).toBe(true);
      expect(fixtureUrls()).toEqual([]);
    },
  );

  test.each(deniedLookup)(
    "does not contact an explicit site when lookup is unavailable for %j",
    async (options) => {
      const { search, fixtureUrls } = await prepare({
        executionPolicy,
        ...options,
      });
      await search(siteQuery);
      expect(fixtureUrls().map((url) => new URL(url).hostname)).not.toContain(
        "hub.example",
      );
    },
  );
});
