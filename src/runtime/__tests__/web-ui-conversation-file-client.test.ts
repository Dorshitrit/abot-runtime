import { afterEach, describe, expect, test, vi } from "vitest";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
// @ts-expect-error Browser-only feature.
import { createConversationViewFeature } from "../../web-ui/app/controllers/conversation-view-feature.js";

const input = {
  environmentId: "prod",
  sessionId: "s /?",
  requestId: "r&1",
  executionId: "e:1",
};
const payload = {
  ok: true,
  file: {
    name: "file.txt",
    mimeType: "text/plain",
    size: 0,
    kind: "text",
    content: "",
    truncated: false,
    operation: "created",
    downloadAvailable: true,
  },
};

function setup(
  data: unknown = payload,
  apiBasePath = "/web-api",
  backend = "runtime",
) {
  const calls: { url: string; options: RequestInit | undefined }[] = [];
  const client = createRuntimeWebClient({
    getConfig: () => ({ apiBasePath, backend }),
    getEnvironmentId: () => "prod",
    origin: "http://localhost:5177",
    fetchImpl: (async (url: RequestInfo | URL, options?: RequestInit) => {
      calls.push({ url: String(url), options });
      return new Response(JSON.stringify(data));
    }) as typeof fetch,
  });
  return { client, calls };
}

describe("conversation file client", () => {
  test("bridge backend exposes no usable file action URLs", async () => {
    const { client, calls } = setup(payload, "/web-api", "bridge");
    expect(client.supportsConversationFiles()).toBe(false);
    expect(client.conversationFileUrl(input)).toBe("");
    await expect(client.loadConversationFile(input)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  test("encodes every scoped ID, forwards cancellation, and never sends output paths", async () => {
    const { client, calls } = setup();
    const cancellation = new AbortController();
    await client.loadConversationFile({
      ...input,
      signal: cancellation.signal,
    });
    const url = new URL(calls[0].url, "http://localhost:5177");
    expect(url.pathname).toBe("/web-api/chat/files");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      environment: "prod",
      sessionId: "s /?",
      requestId: "r&1",
      executionId: "e:1",
    });
    expect(calls[0].options?.signal).toBe(cancellation.signal);
  });

  test("builds same-origin content and copy URLs", () => {
    const { client } = setup();
    expect(
      new URL(
        client.conversationFileUrl({ ...input, mode: "content" }),
        "http://localhost",
      ).searchParams.get("content"),
    ).toBe("1");
    expect(
      new URL(
        client.conversationFileUrl({ ...input, mode: "download" }),
        "http://localhost",
      ).searchParams.get("download"),
    ).toBe("1");
  });

  test("rejects a configured external API base before requesting file content", async () => {
    const { client, calls } = setup(payload, "https://other.example/web-api");
    expect(client.conversationFileUrl(input)).toBe("");
    await expect(client.loadConversationFile(input)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  test.each([
    { ...payload, file: { ...payload.file, kind: "html" } },
    { ...payload, file: { ...payload.file, size: -1 } },
    { ...payload, file: { ...payload.file, content: null } },
    {
      ...payload,
      file: { ...payload.file, kind: "image", mimeType: "image/svg+xml" },
    },
  ])("rejects malformed or unsafe preview responses", async (response) => {
    const { client } = setup(response);
    await expect(client.loadConversationFile(input)).rejects.toThrow(
      "Invalid file preview",
    );
  });
});

describe("conversation command results", () => {
  const scope = { ...input, generation: "gen &1" };
  const results = [{ executionId: "run", tool: "exec", exitCode: 1, appliedFiles: 4, stderr: "AssertionError" }];
  function shell() {
    vi.stubGlobal("document", { querySelector: () => ({ content: "local-proof" }) });
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  test("requests a specific generation on the local shell with no redirects or caching", async () => {
    shell();
    const { client, calls } = setup({ ok: true, results });
    await expect(client.loadCommandResults(scope)).resolves.toEqual(results);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/web-api/chat/sessions/s%20%2F%3F/command-results?environment=prod&requestId=r%261&generation=gen+%261");
    expect(calls[0].options).toMatchObject({ mode: "same-origin", redirect: "error", cache: "no-store",
      headers: { "x-abot-review-shell": "local-proof" } });
  });

  test("does not fetch without a local proof, across origins, or on a bridge", async () => {
    vi.stubGlobal("document", undefined);
    const local = setup();
    await expect(local.client.loadCommandResults(scope)).resolves.toEqual([]);
    shell();
    await expect(local.client.loadCommandResults({ ...scope, generation: "" })).resolves.toEqual([]);
    expect(local.calls).toHaveLength(0);
    for (const { client, calls } of [setup(payload, "//other.example/web-api"), setup(payload, "/web-api", "bridge")]) {
      await expect(client.loadCommandResults(scope)).resolves.toEqual([]);
      expect(calls).toHaveLength(0);
    }
  });

  test.each(["environmentId", "sessionId"] as const)("discards results after switching %s", async (field) => {
    const current = { environmentId: "dev", sessionId: "chat" };
    const read = vi.fn(async () => results);
    const activity = vi.fn((options: { loadCommandResults: (id: string, generation: string) => Promise<unknown> }) => options);
    createConversationViewFeature({
      filePreviewClient: { loadCommandResults: read }, getFileEnvironmentId: () => current.environmentId,
      getFileSessionId: () => current.sessionId, createActivityView: activity,
      dom: { messagesList: new ContextElement("div") }, viewport: {}, showContextWindow: false,
      documentRoot: { createElement: (tag: string) => new ContextElement(tag) },
    });
    const load = activity.mock.calls[0][0].loadCommandResults;
    await expect(load("req", "g")).resolves.toEqual(results);
    expect(read).toHaveBeenCalledWith({ ...current, requestId: "req", generation: "g" });
    const pending = load("req", "g");
    current[field] = "other";
    await expect(pending).resolves.toEqual([]);
  });
});

describe("native file client", () => {
  test("posts JSON with only scoped identifiers and forwards cancellation", async () => {
    const { client, calls } = setup({ ok: true });
    const cancellation = new AbortController();
    await client.openConversationFile({
      ...input,
      signal: cancellation.signal,
    });
    const url = new URL(calls[0].url, "http://localhost:5177");
    expect(url.pathname).toBe("/web-api/chat/files/open");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      environment: "prod",
      sessionId: "s /?",
      requestId: "r&1",
      executionId: "e:1",
    });
    expect(calls[0].options).toMatchObject({
      method: "POST",
      body: "{}",
      signal: cancellation.signal,
      headers: { "content-type": "application/json" },
    });
  });

  test.each(["bridge", "external"])(
    "rejects %s native action without a request",
    async (kind) => {
      const { client, calls } =
        kind === "bridge"
          ? setup({ ok: true }, "/web-api", "bridge")
          : setup({ ok: true }, "https://other.example/web-api");
      await expect(client.openConversationFile(input)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    },
  );
});
