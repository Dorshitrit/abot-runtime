import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createBuiltInModelProviderAdapterRegistry } from "../../model-gateway/providers/registry.js";
import { createLocalLongTermMemoryOnboardingService } from "../adapters/long-term-memory/onboarding-service.js";
import { EmbeddingProfileUsage } from "../../web-ui/local-runtime/embedding-profile-usage.js";
import type { RuntimeEnvironmentRegistry } from "../../web-ui/local-runtime/environment-registry.js";
import { LongTermMemoryOnboardingRoutes } from "../../web-ui/local-runtime/memory-onboarding-routes.js";
import { readBody, readJsonBody } from "../../web-ui/local-runtime/http.js";
import { createModelSetupFixture, type ModelSetupFixture } from "./support/model-setup-fixture.js";
// @ts-expect-error Browser JavaScript module.
import { createLongTermMemoryRequests } from "../../web-ui/app/services/runtime-web-client/memory.js";

let fixture: ModelSetupFixture;
let server: Server;
let baseUrl: string;
let usage: EmbeddingProfileUsage;
let resourcesProfile: string | null;
let unavailable: boolean;

function owner(id: string, enabled: boolean) {
  return {
    id,
    memory: { enabled, embeddingProfileId: "existing", emitClientEvents: false },
    resources: { list: async () => {
      if (unavailable) throw new Error("private source failure");
      return {
        settings: { enabled: false, embeddingProfileId: id === "other" ? resourcesProfile : null },
        embeddingProfiles: [{ id: id === "dev" ? "existing" : "other-catalog" }],
        sources: [{ path: "private source" }],
      };
    } },
  };
}

const providerFetch = vi.fn<typeof fetch>();

beforeEach(async () => {
  fixture = await createModelSetupFixture(".codex/artifacts/embedding-profiles-20261023/http");
  const config = await fixture.readConfig();
  config.models.providers.cpp = { type: "llamacpp", baseUrl: "http://127.0.0.1:8081" };
  config.models.embeddingProfiles = {
    existing: { provider: "ollama", model: "existing", label: "Existing", options: { dimensions: 512 } },
  };
  config.longTermMemory = { enabled: true, embeddingProfileId: "existing" };
  await fixture.writeConfig(config);
  providerFetch.mockReset().mockResolvedValue(Response.json({ data: [{ index: 0, embedding: [0.25, 0.75] }] }));
  const service = () => createLocalLongTermMemoryOnboardingService({
    rootDir: fixture.rootDir,
    configPath: fixture.configPath,
    providerAdapters: createBuiltInModelProviderAdapterRegistry({ ollamaUrl: "http://127.0.0.1:11434" }),
    fetchImpl: providerFetch,
  });
  resourcesProfile = null;
  unavailable = false;
  usage = new EmbeddingProfileUsage({
    embeddingProfileOwners: () => ({
      owners: [owner("dev", false), owner("other", true)], complete: true,
    }) as unknown as ReturnType<RuntimeEnvironmentRegistry["embeddingProfileOwners"]>,
  }, service);
  const routes = new LongTermMemoryOnboardingRoutes(service, usage);
  server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url!, baseUrl);
      const handled = await routes.handle({
        method: request.method!,
        route: url.pathname.slice("/web-api/".length),
        url, environmentId: "dev",
        body: request.method === "GET" ? null : readJsonBody(await readBody(request)),
        request, response,
      });
      if (!handled) { response.statusCode = 404; response.end(); }
    })().catch(() => { response.statusCode = 500; response.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fixture.cleanup();
});

async function post(path: string, input: unknown, headers = {}) {
  const response = await fetch(`${baseUrl}/web-api/runtime/memory/${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(input),
  });
  return { response, payload: await response.json() as Record<string, any> };
}

async function removeProfile(profileId: string | null) {
  const response = await fetch(`${baseUrl}/web-api/runtime/memory/profiles`, {
    method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ profileId }),
  });
  return { response, payload: await response.json() as Record<string, unknown> };
}

describe("saved embedding profile HTTP contract", () => {
  test("projects running Memory separately and protects a Resources-only binding in another environment", async () => {
    const saved = await post("profiles", { providerId: "cpp", model: "text", label: "Local index" });
    resourcesProfile = saved.payload.profileId;
    const before = await fixture.readConfig();
    const response = await fetch(`${baseUrl}/web-api/runtime/memory?usage=1`);
    const payload = await response.json();
    expect(payload).toMatchObject({
      status: { enabled: true },
      usage: {
        active: { enabled: false, profileId: "existing" },
        resourcesVerified: true,
        resourceProfileIds: [resourcesProfile],
        availableProfileIds: ["existing"],
      },
    });
    expect(JSON.stringify(payload)).not.toContain("private source");
    const rejected = await removeProfile(resourcesProfile);
    expect(rejected.response.status).toBe(409);
    expect(rejected.payload.message).toContain("Resources");
    expect(await fixture.readConfig()).toEqual(before);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("failed usage lookup blocks only destructive removal", async () => {
    unavailable = true;
    const saved = await post("profiles", { providerId: "cpp", model: "text", label: "Local index" });
    expect(saved.response.status).toBe(200);
    const payload = await (await fetch(`${baseUrl}/web-api/runtime/memory?usage=1`)).json();
    expect(payload).toMatchObject({ status: { enabled: true }, usage: { resourcesVerified: false } });
    expect(payload).not.toHaveProperty("usage.availableProfileIds");
    expect(JSON.stringify(payload)).not.toContain("private source");
    const rejected = await removeProfile(saved.payload.profileId);
    expect(rejected.response.status).toBe(409);
  });

  test("serializes concurrent Resources selection with removal and rejects stale selections", async () => {
    const saved = await post("profiles", { providerId: "cpp", model: "text", label: "Local index" });
    const id = saved.payload.profileId;
    const choose = () => usage.updateResources(id, async () => { resourcesProfile = id; });
    const remove = () => usage.removeProfile(id, new AbortController().signal);
    const assign = choose();
    await expect(remove()).rejects.toMatchObject({ statusCode: 409 });
    await assign;
    await usage.updateResources(null, async () => { resourcesProfile = null; });
    const deleted = remove();
    await expect(choose()).rejects.toMatchObject({ code: "basket_embedding_profile_unavailable" });
    expect((await deleted).removed).toBe(true);
    expect(resourcesProfile).toBeNull();
  });

  test("browser client saves through canonical linked config and reads it after service recreation", async () => {
    const before = await fixture.readConfig();
    const client = createLongTermMemoryRequests({
      getEnvironmentId: () => "dev", environmentQuery: encodeURIComponent,
      requestApi: async (path: string, init: RequestInit = {}) => {
        const response = await fetch(`${baseUrl}/web-api${path}`, {
          ...init, headers: { "content-type": "application/json" },
        });
        expect(response.status).toBe(200);
        return response.json();
      },
    });
    const result = await client.saveMemoryEmbeddingProfile({
      providerId: "cpp", model: "qwen3-embedding:0.6b", label: "Qwen llama.cpp",
    });
    expect(result).not.toHaveProperty("restartRequired");
    expect(providerFetch).not.toHaveBeenCalled();
    const after = await fixture.readConfig();
    expect(after.longTermMemory).toEqual(before.longTermMemory);
    expect(after.models.providers).toEqual(before.models.providers);
    expect(after.models.profiles).toEqual(before.models.profiles);
    expect(after.models.embeddingProfiles[result.profileId]).toEqual({
      provider: "cpp", model: "qwen3-embedding:0.6b", label: "Qwen llama.cpp",
    });
    const status = await client.loadLongTermMemoryStatus();
    expect(status.status.profileId).toBe("existing");
    expect(status.status.embeddingProfiles).toContainEqual({
      id: result.profileId, providerId: "cpp", model: "qwen3-embedding:0.6b", label: "Qwen llama.cpp",
    });
    const activated = await post("enable", {
      providerId: "cpp", model: "qwen3-embedding:0.6b", profileId: result.profileId,
    });
    expect(activated.response.status).toBe(200);
    expect(providerFetch).toHaveBeenCalledOnce();
    expect(activated.payload.status.profileId).toBe(result.profileId);
    expect((await fixture.readConfig()).models.embeddingProfiles[result.profileId].label).toBe("Qwen llama.cpp");
  });

  test("browser client removes only its exact saved profile and GET reflects the persisted removal", async () => {
    const before = await fixture.readConfig();
    const saved = await post("profiles", { providerId: "cpp", model: "qwen", label: "Qwen" });
    const client = createLongTermMemoryRequests({
      getEnvironmentId: () => "dev", environmentQuery: encodeURIComponent,
      requestApi: async (path: string, init: RequestInit = {}) => {
        const response = await fetch(`${baseUrl}/web-api${path}`, {
          ...init, headers: { "content-type": "application/json" },
        });
        expect(response.status).toBe(200);
        return response.json();
      },
    });
    const result = await client.removeMemoryEmbeddingProfile({ profileId: saved.payload.profileId });
    expect(result).toMatchObject({ ok: true, removed: true, profileId: saved.payload.profileId });
    expect(result).not.toHaveProperty("restartRequired");
    expect(await fixture.readConfig()).toEqual(before);
    expect((await client.loadLongTermMemoryStatus()).status.embeddingProfiles).not.toContainEqual(
      expect.objectContaining({ id: saved.payload.profileId }),
    );
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("DELETE protects configured profiles and rejects foreign origins or missing IDs without mutation", async () => {
    const before = await fixture.readConfig();
    for (const [profileId, origin, expectedStatus] of [
      ["existing", undefined, 409], ["missing", undefined, 404],
      ["existing", "https://untrusted.test", 403],
    ] as const) {
      const response = await fetch(`${baseUrl}/web-api/runtime/memory/profiles`, {
        method: "DELETE",
        headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
        body: JSON.stringify({ profileId, environment: "dev" }),
      });
      expect(response.status).toBe(expectedStatus);
    }
    expect(await fixture.readConfig()).toEqual(before);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test("rejects cross-origin writes and invalid provider without mutating stored config", async () => {
    const before = await fixture.readConfig();
    const input = { providerId: "cpp", model: "qwen", label: "Qwen" };
    expect((await post("profiles", input, { origin: "https://untrusted.test" })).response.status).toBe(403);
    expect((await post("profiles", { ...input, providerId: "missing" })).response.status).toBe(400);
    expect(await fixture.readConfig()).toEqual(before);
    expect(providerFetch).not.toHaveBeenCalled();
  });
});
