import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";

import type {
  LongTermMemoryManagementService,
  LongTermMemoryRecord,
} from "../long-term-memory/contracts.js";
import { LongTermMemoryManagementError } from "../long-term-memory/index.js";
import type { JsonObject } from "../../web-ui/local-runtime/contracts.js";
import {
  pathSegments,
  readBody,
  readJsonBody,
  sendJson,
} from "../../web-ui/local-runtime/http.js";
import { LongTermMemoryManagementRoutes } from "../../web-ui/local-runtime/memory-management-routes.js";

import { createLocalRuntimeConnection } from "../local-host/transport.js";
import { createLocalMemoryClient } from "../local-host/client-memory.js";
import { LocalMemoryDispatcher } from "../local-host/app-memory-dispatch.js";
import { createInMemoryLongTermMemoryRepository } from "../adapters/long-term-memory/in-memory-repository.js";
import { createLongTermMemoryService } from "../long-term-memory/service.js";

describe("long-term memory management routes", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeServer));
  });

  async function throughLocalOwner() {
    const repository = createInMemoryLongTermMemoryRepository();
    const record = createManualRecord();
    const candidate = {
      id: "candidate",
      revision: 2,
      content: "Prefers tea.",
      tags: [],
      score: 25,
      reason: "Tentative",
      certainty: "inferred" as const,
      sources: [],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastReinforcedAt: record.createdAt,
      expiresAt: "2099-11-02T10:00:00Z",
      reconsiderAt: null,
      embedding: {
        memoryId: "candidate",
        modelFingerprint: "fixture",
        dimensions: 2,
        vector: [1, 0],
      },
    };
    await repository.update((state) => ({
      ...state,
      records: [record],
      learningCandidates: [candidate],
    }));
    const memory = {
      ...createLongTermMemoryService({
        repository,
        enabled: true,
        emitClientEvents: false,
        now: () => new Date(Date.parse(record.updatedAt) + 60_000),
        embeddings: {
          embed: async () => ({
            modelFingerprint: "fixture",
            dimensions: 2,
            vectors: [[1, 0]],
          }),
        },
      }),
    };
    onTestFinished(() => memory.retention?.stop());
    const owner = new LocalMemoryDispatcher(memory);
    const directory = await mkdtemp(join(tmpdir(), "abot-memory-rpc-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const transport = await createLocalRuntimeConnection({
      directory,
      identity: directory,
      createOwner: async () => ({
        call: (method, args, peer) => owner.call(method, args, peer),
        subscribe: () => () => {},
        stop: async () => owner.stop(),
      }),
    });
    onTestFinished(() => transport.close());
    const client = createLocalMemoryClient(transport.call, true).service;
    const base =
      (await startRouteServer(client, servers)) + "/web-api/runtime/memory";
    return { base, memory, record, candidate, repository };
  }

  test("a stale Memory edit over the local owner returns the conflict and the winning record", async () => {
    const { base, record, repository } = await throughLocalOwner();
    const patch = (content: string) =>
      fetch(
        base + "/records/" + record.id,
        jsonRequest("PATCH", {
          content,
          tags: [],
          expectedUpdatedAt: record.updatedAt,
        }),
      );
    expect((await patch("The garden uses a blue watering can.")).status).toBe(
      200,
    );
    const response = await patch("An outdated change to the garden plan.");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      ok: false,
      error: "long_term_memory_management_conflict",
      memoryId: record.id,
    });
    expect((await repository.read()).records[0]?.content).toBe(
      "The garden uses a blue watering can.",
    );
  });

  test("Spark stale candidate actions over the local owner return the candidate conflict", async () => {
    const { base, candidate, repository } = await throughLocalOwner();
    for (const [method, suffix] of [
      ["POST", "/promote"],
      ["DELETE", ""],
    ] as const) {
      const response = await fetch(
        base + "/candidates/" + candidate.id + suffix,
        jsonRequest(method, { revision: 1 }),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        ok: false,
        error: "long_term_memory_management_conflict",
        memoryId: candidate.id,
      });
    }
    expect((await repository.read()).learningCandidates).toEqual([candidate]);
  });

  test("a typed owner error without an ID discloses only its code", async () => {
    const { base, memory } = await throughLocalOwner();
    vi.spyOn(memory, "list").mockRejectedValue(
      new LongTermMemoryManagementError("long_term_memory_unavailable", {
        cause: new Error("private cause"),
      }),
    );
    const response = await fetch(base + "/records");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: "long_term_memory_unavailable",
    });
  });

  test("an unrelated owner error or an unknown code remains a generic failure", async () => {
    const { base, memory } = await throughLocalOwner();
    const fault = vi.spyOn(memory, "list");
    const errors = [
      Object.assign(new Error("private detail"), {
        name: "LongTermMemoryManagementError",
        code: "long_term_memory_management_conflict",
        memoryId: "private",
      }),
      Object.assign(
        new LongTermMemoryManagementError("long_term_memory_unavailable", {
          memoryId: "private",
        }),
        { code: "future_error" },
      ),
    ];
    for (const error of errors) {
      fault.mockRejectedValueOnce(error);
      const response = await fetch(base + "/records");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        ok: false,
        error: "long_term_memory_management_failed",
      });
    }
  });

  test("lists safe record projections with exact pagination", async () => {
    const list = vi.fn(async () => ({
      items: [createPassiveRecord()],
      total: 1,
    }));
    const baseUrl = await startRouteServer(createService({ list }), servers);

    const response = await fetch(
      `${baseUrl}/web-api/runtime/memory/records?limit=25&offset=0`,
    );
    const payload = await readJsonResponse(response);

    expect(response.status).toBe(200);
    expect(list).toHaveBeenCalledWith({ limit: 25, offset: 0 });
    expect(payload).toEqual({
      ok: true,
      status: { enabled: true, available: true },
      items: [
        {
          id: "memory-1",
          content: "The user's name is Alex.",
          tags: ["identity"],
          origin: "passive_response",
          createdAt: "2026-08-26T10:00:00.000Z",
          updatedAt: "2026-08-26T10:00:00.000Z",
        },
      ],
      total: 1,
    });
    expect(JSON.stringify(payload)).not.toContain("private-session");
    expect(JSON.stringify(payload)).not.toContain("private-request");
    expect(JSON.stringify(payload)).not.toContain("vector");
  });

  test("binds semantic search to the selected service", async () => {
    const search = vi.fn(
      async (
        _input: Parameters<LongTermMemoryManagementService["search"]>[0],
      ) => ({
        items: [createManualRecord()],
        total: 1,
      }),
    );
    const baseUrl = await startRouteServer(createService({ search }), servers);

    const response = await fetch(
      `${baseUrl}/web-api/runtime/memory/records/search?q=user%20name&limit=10`,
    );
    const payload = await readJsonResponse(response);

    expect(response.status).toBe(200);
    expect(search).toHaveBeenCalledOnce();
    expect(search.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        query: "user name",
        limit: 10,
        context: { abortSignal: expect.any(AbortSignal) },
      }),
    );
    expect(payload.items).toEqual([
      expect.objectContaining({ origin: "web_ui" }),
    ]);
  });

  test("binds manual create and exact-ID update without accepting authority fields", async () => {
    const create = vi.fn(async () => ({ record: createManualRecord() }));
    const update = vi.fn(async () => ({
      record: createManualRecord({
        content: "The user's preferred name is Alex.",
        updatedAt: "2026-08-26T11:00:00.000Z",
      }),
      updated: true,
    }));
    const baseUrl = await startRouteServer(
      createService({ create, update }),
      servers,
    );

    const rejected = await fetch(
      `${baseUrl}/web-api/runtime/memory/records`,
      jsonRequest("POST", {
        content: "The user's name is Alex.",
        tags: ["identity"],
        provenance: { kind: "manual" },
      }),
    );
    expect(rejected.status).toBe(400);
    expect(create).not.toHaveBeenCalled();

    const created = await fetch(
      `${baseUrl}/web-api/runtime/memory/records`,
      jsonRequest("POST", {
        content: "The user's name is Alex.",
        tags: ["identity"],
      }),
    );
    expect(created.status).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "The user's name is Alex.",
        tags: ["identity"],
        source: "web_ui",
        context: { abortSignal: expect.any(AbortSignal) },
      }),
    );

    const updated = await fetch(
      `${baseUrl}/web-api/runtime/memory/records/memory-1`,
      jsonRequest("PATCH", {
        content: "The user's preferred name is Alex.",
        tags: ["identity"],
        expectedUpdatedAt: "2026-08-26T10:00:00.000Z",
      }),
    );
    expect(updated.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "memory-1",
        expectedUpdatedAt: "2026-08-26T10:00:00.000Z",
        context: { abortSignal: expect.any(AbortSignal) },
      }),
    );
  });

  test("maps domain failures without exposing provider details", async () => {
    const create = vi.fn(async () => {
      throw new LongTermMemoryManagementError(
        "long_term_memory_management_sensitive_data",
      );
    });
    const search = vi.fn(async () => {
      throw new LongTermMemoryManagementError("long_term_memory_unavailable", {
        cause: new Error("private provider failure"),
      });
    });
    const deleteMemory = vi.fn(async () => ({ deleted: false }));
    const baseUrl = await startRouteServer(
      createService({ create, search, delete: deleteMemory }),
      servers,
    );

    const sensitive = await fetch(
      `${baseUrl}/web-api/runtime/memory/records`,
      jsonRequest("POST", { content: "secret", tags: [] }),
    );
    expect(sensitive.status).toBe(400);
    expect(await readJsonResponse(sensitive)).toEqual({
      ok: false,
      error: "long_term_memory_management_sensitive_data",
    });

    const unavailable = await fetch(
      `${baseUrl}/web-api/runtime/memory/records/search?q=name`,
    );
    expect(unavailable.status).toBe(503);
    expect(await readJsonResponse(unavailable)).toEqual({
      ok: false,
      error: "long_term_memory_unavailable",
    });

    const missing = await fetch(
      `${baseUrl}/web-api/runtime/memory/records/missing`,
      { method: "DELETE" },
    );
    expect(missing.status).toBe(404);
    expect(await readJsonResponse(missing)).toEqual({
      ok: false,
      error: "long_term_memory_management_not_found",
      memoryId: "missing",
    });
  });
});

function createService(
  overrides: Partial<LongTermMemoryManagementService>,
): LongTermMemoryManagementService {
  return {
    status: async () => ({
      enabled: true,
      available: true,
      recordCount: 0,
      indexedRecordCount: 0,
    }),
    list: async () => ({ items: [], total: 0 }),
    search: async () => ({ items: [], total: 0 }),
    create: async () => ({ record: createManualRecord() }),
    update: async () => ({ record: createManualRecord(), updated: false }),
    delete: async () => ({ deleted: true }),
    ...overrides,
  };
}

function createPassiveRecord(): LongTermMemoryRecord {
  return Object.freeze({
    id: "memory-1",
    content: "The user's name is Alex.",
    tags: Object.freeze(["identity"]),
    provenance: Object.freeze({
      kind: "passive_response" as const,
      sourceSessionId: "private-session",
      sourceRequestId: "private-request",
    }),
    createdAt: "2026-08-26T10:00:00.000Z",
    updatedAt: "2026-08-26T10:00:00.000Z",
  });
}

function createManualRecord(
  overrides: Partial<LongTermMemoryRecord> = {},
): LongTermMemoryRecord {
  return Object.freeze({
    id: "memory-1",
    content: "The user's name is Alex.",
    tags: Object.freeze(["identity"]),
    provenance: Object.freeze({
      kind: "manual" as const,
      source: "web_ui" as const,
    }),
    createdAt: "2026-08-26T10:00:00.000Z",
    updatedAt: "2026-08-26T10:00:00.000Z",
    ...overrides,
  });
}

async function startRouteServer(
  service: LongTermMemoryManagementService,
  servers: Server[],
): Promise<string> {
  const routes = new LongTermMemoryManagementRoutes(() => service);
  const server = createServer((request, response) => {
    void handleRouteRequest(routes, request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

async function handleRouteRequest(
  routes: LongTermMemoryManagementRoutes,
  request: Parameters<typeof readBody>[0],
  response: Parameters<typeof sendJson>[0],
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const pathname = url.pathname.slice("/web-api".length) || "/";
  const method = request.method ?? "GET";
  const body = await readRequestBody(request, method);
  const segments = pathSegments(pathname);
  const handled = await routes.handle({
    method,
    route: segments.join("/"),
    segments,
    url,
    body,
    environmentId: "dev",
    request,
    response,
  });
  if (!handled) sendJson(response, 404, { ok: false, error: "not_found" });
}

async function readRequestBody(
  request: Parameters<typeof readBody>[0],
  method: string,
): Promise<JsonObject | null> {
  if (method === "GET" || method === "HEAD") return null;
  return readJsonBody(await readBody(request));
}

function jsonRequest(method: string, body: JsonObject): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function readJsonResponse(
  response: Response,
): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
