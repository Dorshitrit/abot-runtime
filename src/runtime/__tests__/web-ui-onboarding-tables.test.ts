import { expect, test, vi } from "vitest";
import { createGuideHarness, setupSnapshot } from "./support/runtime-setup-guide-harness.js";

function tables() {
  return {
    supportsTables: () => true,
    getTableAccess: vi.fn(async () => ({ enabled: false, revision: 3 })),
    setTableAccess: vi.fn(async (enabled: boolean) => ({ enabled, revision: 4 })),
    changeTables: vi.fn(),
    queryTables: vi.fn(),
  };
}

test.each([
  ["execution-agent-v1", false, "disabled"],
  ["supervisor-worker-v1", true, "enabled"],
] as const)("profile permission on %s is separate from environment access", async (policy, checked, tablesAccess) => {
  const client = tables();
  const h = createGuideHarness({ tablesClient: client, getEnvironmentId: () => "dev" });
  await h.open();
  h.changeProvider("ollama");
  h.submit();
  h.inputModel("my-model");
  h.chooseRoute(policy);
  expect(h.container.innerHTML).toContain("Allow this model to use Tables");
  expect(/data-runtime-setup-field="model-tables" checked/.test(h.container.innerHTML)).toBe(!checked);
  h.inputTables("model-tables", checked);
  h.submit();
  await h.ready();
  expect(h.submissions[0]).toMatchObject({ executionPolicy: policy, tablesAccess });
  expect(client.setTableAccess).not.toHaveBeenCalled();
  expect(h.container.innerHTML).not.toContain("model-tables");
  await h.skipToReview();
  await h.ready();
  expect(h.container.innerHTML).toContain("Tables access");
  expect(h.container.innerHTML).toContain(checked ? "read-only summary" : "off for this model");
  expect(client.getTableAccess).toHaveBeenCalledWith("dev");
  expect(client.queryTables).not.toHaveBeenCalled();
  h.inputTables("tables-access", true);
  h.click("skip-tables");
  expect(h.container.innerHTML).toContain("Ready to finish");
  expect(client.setTableAccess).not.toHaveBeenCalled();
  expect(client.changeTables).not.toHaveBeenCalled();
  expect(h.applySetup).not.toHaveBeenCalled();
  h.click("back");
  await h.ready();
  expect(h.container.innerHTML).toContain("Tables access");
  h.inputTables("tables-access", true);
  h.submit();
  await h.ready();
  expect(client.setTableAccess).toHaveBeenCalledWith(true, 3, "dev");
  expect(h.container.innerHTML).toContain("Ready to finish");
  expect(h.container.innerHTML).toContain("<dt>Agent access to Tables</dt><dd>On</dd>");
});

test.each([false, true])("a recovered Tables denial survives switching providers until EA explicitly opts in (%s)", async (optIn) => {
  const h = createGuideHarness({
    tablesClient: tables(),
    loadSetup: async () => ({ setup: { ...setupSnapshot, configExists: true, recoveryTablesAccess: "disabled" as const } }),
  });
  await h.open();
  h.changeProvider("openai");
  h.submit();
  const permission = 'data-runtime-setup-field="model-tables"';
  expect(h.container.innerHTML).toContain(permission);
  expect(h.container.innerHTML).not.toContain(permission + " checked");
  h.inputTables("model-tables", true);
  h.click("back");
  h.changeProvider("ollama");
  h.submit();
  h.inputModel("replacement");
  h.chooseRoute("execution-agent-v1");
  expect(h.container.innerHTML).toContain(permission);
  expect(h.container.innerHTML).not.toContain(permission + " checked");
  if (optIn) h.inputTables("model-tables", true);
  h.submit();
  await h.ready();
  expect(h.submissions[0]).toMatchObject({ provider: "ollama", tablesAccess: optIn ? "default" : "disabled" });
  expect(h.submissions[0]).not.toHaveProperty("connectionRevision");
});

test("editing only the EA permission on a draft persists the change without re-entering a key", async () => {
  const h = createGuideHarness({
    tablesClient: tables(), getEnvironmentId: () => "dev",
    loadSetup: async () => ({
      setup: {
        ...setupSnapshot, status: "ready" as const,
        providers: setupSnapshot.providers.map(p => ({ ...p, credentialConfigured: true })),
        editableConnection: { revision: "draft" },
        existingModel: { provider: "openai", model: "gpt-6-luna", contextWindowTokens: 256000, tablesAccess: "disabled" },
      },
    }),
  });
  await h.open();
  expect(h.container.innerHTML).not.toContain('data-runtime-setup-field="model-tables" checked');
  h.inputTables("model-tables", true);
  h.submit();
  await h.ready();
  expect(h.submissions[0]).toMatchObject({ tablesAccess: "default", connectionRevision: "draft", provider: "openai" });
  expect(h.submissions[0]).not.toHaveProperty("apiKey");
  expect(h.submissions[0]).not.toHaveProperty("executionPolicy");
});

test("recovery no longer overrides the saved EA default after opting back in", async () => {
  const h = createGuideHarness({
    tablesClient: tables(),
    loadSetup: async () => ({ setup: { ...setupSnapshot, configExists: true, recoveryTablesAccess: "disabled" as const } }),
    saveSetup: async () => ({
      setup: {
        ...setupSnapshot,
        editableConnection: { revision: "new-draft" },
        existingModel: { provider: "ollama", model: "replacement", executionPolicy: "execution-agent-v1" },
      },
      activation: { status: "restart_required" },
    }),
  });
  await h.open();
  h.changeProvider("ollama");
  h.submit();
  h.inputModel("replacement");
  h.chooseRoute("execution-agent-v1");
  h.inputTables("model-tables", true);
  h.submit();
  await h.ready();
  h.click("back");
  h.click("back");
  h.changeProvider("openai");
  h.submit();
  expect(h.container.innerHTML).toContain('data-runtime-setup-field="model-tables" checked');
});

async function finishSetup(offer?: Promise<boolean>) {
  let environment = "dev";
  const client = tables();
  client.queryTables.mockImplementation(async ({ kind }: { kind: string }) =>
    kind === "personalization-options" ? { serverTimeZone: "UTC", supervisors: [] }
      : { revision: 0, notes: "", details: "", limits: { notes: 800, details: 8000 } });
  client.changeTables.mockResolvedValue({ changed: 1, revision: 1 });
  const onFirstModelReady = vi.fn(() => offer);
  const h = createGuideHarness({ tablesClient: client, getEnvironmentId: () => environment, onFirstModelReady });
  await h.open();
  const onApplied = vi.fn();
  h.guide.bind({ onApplied });
  h.changeProvider("ollama");
  h.submit();
  h.inputModel("my-model");
  h.chooseRoute("execution-agent-v1");
  h.submit();
  await h.skipToReview();
  await h.ready();
  h.click("skip-tables");
  h.click("apply");
  await vi.waitFor(() => expect(onFirstModelReady).toHaveBeenCalledExactlyOnceWith("dev"));
  return {
    h, client, onApplied,
    switchEnvironment() {
      environment = "prod";
      h.guide.render({ status: "loading" });
    },
  };
}

test("Agent Notes opens after the Socket offer and skipping it continues to Home without writes", async () => {
  let release!: (proceed: boolean) => void;
  const { h, client, onApplied } = await finishSetup(new Promise(resolve => { release = resolve; }));
  expect(client.queryTables).not.toHaveBeenCalled();
  release(true);
  await vi.waitFor(() => expect(h.container.innerHTML).toContain("Make ABot yours"));
  await h.ready();
  expect(h.container.innerHTML).toContain("Enable Tables");
  expect(onApplied).not.toHaveBeenCalled();
  h.click("tables-skip");
  expect(onApplied).toHaveBeenCalledOnce();
  expect(client.changeTables).not.toHaveBeenCalled();
  expect(client.setTableAccess).not.toHaveBeenCalled();
});

test("when Socket is unavailable, Save & start persists device time before opening Home", async () => {
  const { h, client, onApplied } = await finishSetup();
  await h.ready();
  expect(h.container.innerHTML).toContain("Make ABot yours");
  h.submit();
  await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
  expect(client.changeTables).toHaveBeenCalledExactlyOnceWith({
    kind: "notes", expectedRevision: 0, privateAtRevision: 3, requestId: expect.any(String),
    preferences: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  }, "dev");
  expect(client.changeTables).toHaveBeenCalledBefore(onApplied);
  expect(client.setTableAccess).not.toHaveBeenCalled();
});

test("a late Socket reply cannot open personal data from a different environment", async () => {
  let release!: (proceed: boolean) => void;
  const offer = new Promise<boolean>(resolve => { release = resolve; });
  const { h, client, onApplied, switchEnvironment } = await finishSetup(offer);
  switchEnvironment();
  release(true);
  await offer;
  expect(h.container.hidden).toBe(true);
  expect(client.queryTables).not.toHaveBeenCalled();
  expect(onApplied).not.toHaveBeenCalled();
});
