import { describe, expect, test, vi } from "vitest";
import { createAutomationService } from "../automations/service.js";
import { createAutomationDraftManager } from "../automations/draft-management.js";
import type { AutomationPersistence } from "../automations/persistence.js";
import type { AutomationResultStore } from "../automations/result-store.js";
import { emptyAutomationJournalState } from "../automations/storage-records.js";
import type { RuntimeConfig, ToolRegistry } from "../ports.js";
import type { SchedulerService } from "../scheduler/contracts.js";
import { createAutomationRequests } from "../../web-ui/app/services/runtime-web-client/automations.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { renderAutomationTemplateGallery } from "../../web-ui/app/components/automations/template-gallery.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createAutomationsController } from "../../web-ui/app/controllers/automations-controller.js";

function persistenceFixture(): AutomationPersistence {
  let state = emptyAutomationJournalState();
  return {
    read: async () => structuredClone(state),
    update: async (mutate) => {
      const next = structuredClone(state);
      const result = mutate(next);
      state = next;
      return result;
    },
    updateWithScheduler: async () => { throw new Error("unexpected_scheduler_mutation"); },
  };
}

function searchRegistration(effect: string | null = "read_only", maxResults = 100) {
  const properties = {
    path: { type: "string" }, mode: { type: "string" },
    max_results: { type: "integer", minimum: 1, maximum: maxResults },
  };
  return {
    toolName: "local_search",
    definition: { catalogGroups: ["read"], requiredPermissionMode: "full_access" },
    contract: { version: 7, operations: [{ operationId: "search_local_files", summary: "Read bounded data",
      ...(effect ? { effect } : {}), approval: "request_policy", input: { type: "object", additionalProperties: false,
        properties, required: [] } }] },
  };
}

function serviceFixture() {
  const persistence = persistenceFixture();
  let registrations = [searchRegistration()];
  const service = createAutomationService({
    config: { runtimeId: "dev", models: { profiles: {} } } as RuntimeConfig,
    scheduler: { listAutomationRuns: async () => [], stopAutomationRun: async () => null } as unknown as SchedulerService,
    persistence,
    results: {} as AutomationResultStore,
    tools: { listNormalInvocations: () => registrations } as unknown as ToolRegistry,
  });
  return { service, persistence, setRegistrations: (next: typeof registrations) => { registrations = next; } };
}

describe("ABot Studio starter templates", () => {
  test("supports plugin starters without an effect and keeps permission gates intact", async () => {
    const { service, persistence, setRegistrations } = serviceFixture();
    const plugin = searchRegistration(null);
    setRegistrations([plugin]);
    const catalog = await service.catalog("");
    expect(catalog.grantableOperations[0]).not.toHaveProperty("effect");
    expect(catalog.templates?.map(({ id }) => id)).toContain("local-search-brief");
    await service.create("Ignored", "local-search-brief");
    expect((await persistence.read()).grants).toEqual([]);
    plugin.definition.requiredPermissionMode = "full_plus";
    expect((await service.catalog("")).templates).toEqual([]);
    plugin.definition.requiredPermissionMode = "full_access";
    plugin.contract.operations[0]!.approval = "always";
    expect((await service.catalog("")).templates).toEqual([]);
  });

  test("does not persist a draft if template materialization fails", async () => {
    const persistence = persistenceFixture();
    const manager = createAutomationDraftManager({ persistence });
    await expect(manager.create("Starter", () => { throw new Error("invalid_starter"); }))
      .rejects.toThrow("invalid_starter");
    expect((await persistence.read()).drafts).toEqual([]);
  });

  test("offers only configured operations and creates the multi-step draft atomically", async () => {
    const { service, persistence, setRegistrations } = serviceFixture();
    const catalog = await service.catalog("");
    expect(catalog.templates?.map((item) => item.id)).toEqual(["local-search-brief"]);
    expect((await service.catalog("another-automation")).templates).toEqual([]);

    const draft = await service.create("Ignored title", "local-search-brief");
    expect(draft).toMatchObject({ revision: 1, definition: {
      title: "Local evidence finder", trigger: { kind: "manual" },
      body: { children: [{ kind: "tool", operation: {
        toolName: "local_search", operationId: "search_local_files", contractVersion: 7,
      } }, { kind: "agent", modelProfileId: "", tools: [] }] },
    } });
    expect((await persistence.read()).grants).toEqual([]);
    expect((await persistence.read()).definitions).toEqual([]);

    setRegistrations([]);
    await expect(service.create("Ignored", "local-search-brief"))
      .rejects.toThrow("automation_template_unavailable");
    expect((await persistence.read()).drafts).toHaveLength(1);
  });

  test("binds a model step to the exact selected tool result without choosing a model", async () => {
    const { service } = serviceFixture();
    const draft = await service.create("Ignored", "local-search-brief");
    const [source, reader] = draft.definition.body.children;
    expect(source).toMatchObject({ kind: "tool", operation: { contractVersion: 7 } });
    expect(reader).toMatchObject({ kind: "agent", modelProfileId: "", tools: [],
      inputs: { matches: { kind: "node_result", nodeId: source?.id, select: "text" } } });
    expect(draft.revision).toBe(1);
  });

  test("does not offer a template after its operation becomes mutating", async () => {
    const { service, setRegistrations } = serviceFixture();
    setRegistrations([searchRegistration("mutating")]);
    expect((await service.catalog("")).templates).toEqual([]);
    await expect(service.create("Ignored", "local-search-brief"))
      .rejects.toThrow("automation_template_unavailable");
  });

  test("hides a starter when its preset inputs no longer fit the tool contract", async () => {
    const { service, setRegistrations } = serviceFixture();
    setRegistrations([searchRegistration("read_only", 3)]);
    expect((await service.catalog("")).templates).toEqual([]);
    await expect(service.create("Ignored", "local-search-brief"))
      .rejects.toThrow("automation_template_unavailable");
  });

  test("shows eligible template cards and sends the selected ID", async () => {
    const { service } = serviceFixture();
    const templateCatalog = await service.catalog("");
    const markup = renderAutomationTemplateGallery({ automations: [], templateCatalog,
      templateCatalogError: "", loading: false, error: "" });
    expect(markup).toContain('data-template-id="local-search-brief"');
    expect(markup).toContain("Set the working directory and search query, then choose a model.");
    expect(markup).not.toContain('data-template-id="source-comparison"');
    expect(markup).toContain("2 steps");

    const requestApi = vi.fn(async () => ({ draft: { automationId: "new-id", revision: 1 } }));
    const client = createAutomationRequests({ requestApi, getEnvironmentId: () => "dev",
      getConfig: () => ({ backend: "runtime" }) });
    await client.createAutomation("dev", "local-search-brief");
    expect(requestApi).toHaveBeenCalledWith("/automations?environment=dev", {
      method: "POST", body: '{"templateId":"local-search-brief"}',
    });
  });

  test("opens the chosen template as an editable draft without publishing or granting", async () => {
    const { service } = serviceFixture();
    const listCatalog = await service.catalog("");
    const createdDraft = await service.create("Ignored", "local-search-brief");
    let automations: Array<{ id: string; title: string }> = [];
    const client = {
      supportsAutomations: () => true,
      listAutomations: vi.fn(async () => ({ automations })),
      getAutomationCatalog: vi.fn(async (id: string) => id ? { operations: [], models: [], savedAgents: [] } : listCatalog),
      createAutomation: vi.fn(async () => {
        automations = [{ id: createdDraft.automationId, title: createdDraft.definition.title }];
        return { draft: createdDraft };
      }),
      getAutomationDraft: vi.fn(async () => ({ draft: createdDraft, publishedDefinition: null, grant: null })),
      listAutomationRuns: vi.fn(async () => ({ runs: [] })),
      publishAutomation: vi.fn(),
      setAutomationPermission: vi.fn(),
    };
    const controller = createAutomationsController({ client, getEnvironmentId: () => "dev",
      render: () => {}, isVisible: () => true });
    await controller.openRoute("");
    expect(controller.snapshot().templateCatalog.templates).toHaveLength(1);
    expect(await controller.createTemplate("local-search-brief")).toBe(true);
    expect(client.createAutomation).toHaveBeenCalledExactlyOnceWith("dev", "local-search-brief");
    expect(controller.snapshot()).toMatchObject({ selectedAutomationId: createdDraft.automationId,
      draft: { revision: 1, definition: { title: "Local evidence finder" } } });
    expect(client.publishAutomation).not.toHaveBeenCalled();
    expect(client.setAutomationPermission).not.toHaveBeenCalled();
  });
});
