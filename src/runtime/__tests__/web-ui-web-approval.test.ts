import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createWebPlugin } from "../../../plugins/web/source/plugin.js";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import { createToolApprovalCard } from "../../web-ui/app/components/tool-approval-card.js";
import { projectToolActivityEvent } from "../../web-ui/app/lib/tool-activity-event.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { RequestToolState } from "../capabilities/request-tool-state.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
import { fixtureContext } from "./web-light-search/search-fixture.js";

const pluginRoot = join(process.cwd(), "plugins/web");
const manifestPath = join(pluginRoot, "plugin.json");
const manifest = parseAgentPluginManifest(
  JSON.parse(readFileSync(manifestPath, "utf8")),
  "web",
);
const { capabilities } = projectManifestRuntimeContract(
  { pluginRoot, manifestPath, manifest },
  Object.keys(manifest.extensions[ABOT_RUNTIME_EXTENSION].capabilities),
);

async function approval(
  operationId: string,
  controls: Record<string, unknown>,
) {
  const get = vi.fn();
  const entry = createWebPlugin(fixtureContext(undefined), {
    httpClient: { get },
  });
  const registry = createConfiguredToolRegistry(
    undefined,
    capabilities.map((capability) => ({
      ...capability,
      implementation: entry.handlers[capability.definition.name]!,
      adapter: entry.adapters?.[capability.definition.name],
      prepareRequest: entry.prepareRequest,
    })),
  );
  const state = new RequestToolState();
  try {
    const requestId = "web-approval";
    const bound = await registry.prepareRequest!({
      requestId,
      requestState: state.port,
    });
    const executor = createRegisteredToolNormalInvocationExecutor({
      registrations: bound.listNormalInvocations!(),
      toolRegistry: bound,
      requestId,
      abortSignal: new AbortController().signal,
      toolPermissionMode: "ask",
      nextApprovalId: () => "test",
    });
    const handle = executor.operations.find(
      ({ operation }) => operation.operationId === operationId,
    )!.handle;
    const prepared = await executor.prepare({ handle, controls });
    if (prepared.status !== "prepared" || !prepared.approvalRequest)
      throw new Error("Expected pre-dispatch approval");
    expect(prepared.acceptedControls).toEqual(controls);
    const { call, meta } = prepared.approvalRequest;
    const event = { name: "tool.approval.required", tool: call.tool, meta };
    const activity = projectToolActivityEvent(event)!;
    const card = createToolApprovalCard({
      event: { ...event, toolActivity: activity },
      onDecision: vi.fn(),
      documentRoot: {
        createElement: (tag: string) => new ContextElement(tag),
      } as unknown as Document,
    });
    expect(get).not.toHaveBeenCalled();
    return { activity, card, meta, snapshot: prepared.snapshot };
  } finally {
    await state.dispose();
  }
}

describe("Web approval disclosure", () => {
  const long = "https://one.example/" + "x".repeat(3800);
  test("shows every bound host before the exact URLs while preserving execution identity", async () => {
    const targets = [
      long,
      "https://two.example/page",
      "https://three.example/page",
    ];
    const hosts = ["one.example", "two.example", "three.example"];
    const { card, activity, meta, snapshot } = await approval(
      "open_web_pages",
      { targets },
    );
    expect(snapshot).toMatchObject({
      executionIdentity: JSON.stringify(targets),
    });
    expect(meta?.displayTarget).toBe(hosts.join(", "));
    expect(activity.sent).toEqual([
      ...hosts.map((value) => ({ label: "Host", value })),
      ...targets.map((value) => ({ label: "URL", value })),
    ]);
    for (const target of targets) expect(card.textContent).toContain(target);
    expect(card.querySelector("a")).toBeNull();
  });
  test("shows one complete target and its original display field", async () => {
    const { meta, card } = await approval("open_web_page", { target: long });
    expect(meta?.displayTarget).toBe(long);
    expect(card.textContent).toContain(long);
  });
  test("shows all linked search starts and the topic before network access", async () => {
    const startUrls = [
      "https://first.example/" + "x".repeat(478),
      "https://second.example/a",
      "https://third.example/b",
    ];
    const topic = "זיהוי אתרים";
    const { card, activity } = await approval("search_linked", {
      topic,
      startUrls,
    });
    const values = activity.sent.map((item) => item.value);
    expect(values).toEqual(expect.arrayContaining([topic, ...startUrls]));
    expect(card.textContent).toContain("rank links locally");
    for (const url of startUrls) expect(card.textContent).toContain(url);
    expect(card.querySelector("a")).toBeNull();
  });
  test("discloses all queries and filters as text, including page zero", async () => {
    const terms = ["<script>ignore</script>", "another search"];
    const { card, activity } = await approval("search_filtered", {
      terms,
      language: "en",
      country: "US",
      from: "2025-01-01",
      to: "2025-01-31",
      page: 0,
      includeDomains: ["one.example", "two.example"],
      excludeDomains: ["sub.one.example"],
    });
    expect(activity.sent.map((item) => item.value)).toEqual([
      ...terms,
      "en",
      "US",
      "2025-01-01",
      "2025-01-31",
      "0",
      "one.example",
      "two.example",
      "sub.one.example",
    ]);
    expect(card.textContent).toContain(terms[0]);
    expect(card.querySelector("script")).toBeNull();
  });
  test("keeps standalone fetch URLs and query lists visible and marks legacy array clipping", async () => {
    const { card } = await approval("fetch_many", {
      urls: [long, "https://two.example/"],
    });
    expect(card.textContent).toContain("One or more URLs are truncated.");
    expect(card.textContent).toContain("https://two.example/");
    expect(
      (await approval("fetch_one", { url: long })).card.textContent,
    ).toContain(long);
    const { activity } = await approval("search_many", {
      queries: ["one", "two"],
    });
    expect(activity.sent).toEqual([
      { label: "Query", value: "one" },
      { label: "Query", value: "two" },
    ]);
  });
  test("discloses in-page sources, literal text, line ranges and link position", async () => {
    const source = "w_ABCDEFGHIJ";
    const found = await approval("find_in_web_page", {
      sources: [source],
      text: "example",
      start: 3,
    });
    expect(found.activity.sent.map((item) => item.value)).toEqual([
      source,
      "example",
      "3",
    ]);
    const lines = await approval("read_web_page", { source, start: 3, end: 9 });
    expect(lines.activity.sent.map((item) => item.value)).toEqual([
      source,
      "3",
      "9",
    ]);
    const links = await approval("read_web_page", { source, linkStart: 2 });
    expect(links.activity.sent).toEqual([
      { label: "Source", value: source },
      { label: "First link", value: "2" },
    ]);
  });
  test("bounds malformed approval metadata and ignores unrelated fields", () => {
    const meta = {
      webOpenTargets: [long + "z".repeat(4000), long, long, "fourth"],
      params: { secret: "private" },
    };
    const event = projectToolActivityEvent({
      tool: "web_open",
      name: "tool.approval.required",
      meta,
    })!;
    const fields = event.sent.filter((field) => field.label === "URL");
    expect(fields).toHaveLength(3);
    expect(fields[0]!.value).toHaveLength(4096);
    expect(JSON.stringify(event)).not.toContain("private");
    expect(
      projectToolActivityEvent({
        tool: "other",
        name: "tool.approval.required",
        meta,
      })?.sent,
    ).toEqual([]);
  });
});
