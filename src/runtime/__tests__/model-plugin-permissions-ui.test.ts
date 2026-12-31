import { describe, expect, test, vi } from "vitest";
import { FakeElement } from "./support/fake-element.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createConfigWorkspace } from "../../web-ui/app/components/config-workspace.js";
// prettier-ignore
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { renderModelPluginPermissions } from "../../web-ui/app/components/config-workspace/model-plugin-permissions.js";

function element() {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  return {
    innerHTML: "",
    textContent: "",
    className: "",
    inert: false,
    disabled: false,
    addEventListener(type: string, listener: (event: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) || []), listener]);
    },
    dispatch(type: string, target: unknown) {
      for (const listener of listeners.get(type) || []) listener({ target });
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute: vi.fn(),
  };
}

function action(actionName: string, id: string, fields = {}) {
  const target = {
    dataset: { configAction: actionName, kind: "model", id, ...fields },
    checked: false,
    closest: () => target,
    matches: () => false,
  };
  return target;
}

function model(id: string, config: Record<string, unknown> = {}) {
  return {
    kind: "model",
    id,
    label: id,
    exists: true,
    path: `local/models/${id}.config.json`,
    revision: `${id}-revision`,
    config: { label: id, provider: "ollama", model: id, ...config },
  };
}

function dashboard(models = [model("alpha"), model("beta")]) {
  return {
    dashboard: {
      files: {
        models,
        runtime: {
          kind: "runtime",
          id: "runtime",
          path: "local/runtime.config.json",
          config: { plugins: { deny: ["globally-blocked"] } },
        },
      },
    },
  };
}

const catalog = {
  plugins: [
    {
      id: "filesystem",
      description: "File tools",
      state: "partial",
      pluginEnabled: true,
      capabilities: [
        { id: "read_file", description: "Read files", enabled: false },
        { id: "write_file", description: "Write files", enabled: true },
        { id: "list_directory", description: "List files", enabled: true },
      ],
    },
    {
      id: "memory",
      description: "Saved notes",
      state: "disabled",
      pluginEnabled: false,
      capabilities: [{ id: "memory", description: "Remember", enabled: false }],
    },
    {
      id: "web",
      description: "Browse pages",
      state: "enabled",
      pluginEnabled: true,
      capabilities: [{ id: "browse", description: "Browse", enabled: true }],
    },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function harness(
  options: {
    loadDashboard?: () => Promise<ReturnType<typeof dashboard>>;
    loadModelPlugins?: () => Promise<typeof catalog>;
  } = {},
) {
  const configDashboard = element();
  const saveFile = vi.fn(async (_input: Record<string, unknown>) => ({
    file: { revision: "saved-revision" },
  }));
  const workspace = createConfigWorkspace({
    dom: {
      configDashboard,
      refreshConfigButton: element(),
      configStatus: element(),
    },
    loadDashboard: options.loadDashboard || (async () => dashboard()),
    loadModelPlugins: options.loadModelPlugins || (async () => catalog),
    saveFile,
    memorySetup: { load: async () => {} },
    memoryManagement: { load: async () => {} },
    recordControlEvent: vi.fn(),
    confirmDiscard: vi.fn(() => true),
    eventTarget: {
      addEventListener: vi.fn(),
      document: { activeElement: null },
    },
  });
  workspace.bind();
  return { configDashboard, saveFile, workspace };
}

describe("Per-model access to Tables", () => {
  function controls(panel: ReturnType<typeof element>) {
    const root = new FakeElement("section", {} as ConstructorParameters<typeof FakeElement>[1]);
    root.innerHTML = panel.innerHTML;
    return {
      agent: root.querySelector('input[value="execution-agent-v1"]')!,
      supervisor: root.querySelector('input[value="supervisor-worker-v1"]')!,
      tables: root.querySelector('select[aria-describedby="configModelTablesHelp"]'),
    };
  }

  test.each([undefined, "supervisor-worker-v1"])("opts one model in and out on the %s route", async (policy) => {
    const original = model("alpha", {
      ...(policy ? { execution: { policy } } : {}),
      plugins: { deny: ["memory"] },
    });
    const payload = dashboard([structuredClone(original), model("beta")]);
    const { workspace, configDashboard, saveFile } = harness({
      loadDashboard: async () => structuredClone(payload),
    });
    await workspace.load();
    const { tables } = controls(configDashboard);
    expect(tables?.disabled).toBe(false);
    expect(tables?.querySelector("option[selected]")?.textContent).toBe("Off");
    expect(tables?.querySelectorAll("option").map((item) => item.value)).toEqual(["", "enabled"]);
    expect(configDashboard.innerHTML).toContain("Requires Agent access in Tables for this environment");
    expect(configDashboard.innerHTML).toContain("read, create, edit, delete and restore lists and tables without approval");
    expect(configDashboard.innerHTML).toMatch(/first decision.*whether active tables exist.*whether Agent Notes contain text/);
    expect(configDashboard.innerHTML).toContain("Neither the Supervisor Agent nor its workers can read or edit Agent Notes");
    expect(configDashboard.innerHTML).toContain("Data may go to cloud models.");
    tables!.value = "enabled";
    configDashboard.dispatch("change", tables);
    configDashboard.dispatch("click", action("save-file", "alpha"));
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    const updated = {
      ...original.config,
      execution: { ...(policy ? { policy } : {}), tables: "enabled" },
    };
    expect(saveFile.mock.calls[0]![0]).toEqual({
      kind: "model", id: "alpha", expectedRevision: "alpha-revision", config: updated,
    });
    payload.dashboard.files.models[0]!.config = updated;
    await vi.waitFor(() => expect(workspace.hasUnsavedChanges()).toBe(false));
    await workspace.load();
    workspace.selectModel("beta");
    expect(controls(configDashboard).tables?.querySelector("option[selected]")?.value).toBe("");
    workspace.selectModel("alpha");
    const saved = controls(configDashboard).tables!;
    expect(saved.querySelector("option[selected]")?.textContent).toBe("On");
    saved.value = "";
    configDashboard.dispatch("change", saved);
    configDashboard.dispatch("click", action("save-file", "alpha"));
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
    expect(saveFile.mock.calls[1]![0].config).toEqual(original.config);
  });

  test.each([
    { tables: "enabled", label: "On" },
    { tables: "disabled", label: "Off" },
  ])("changing routes preserves the saved $tables setting", async ({ tables, label }) => {
    const payload = dashboard([model("alpha", { execution: { tables } })]);
    const { workspace, configDashboard, saveFile } = harness({ loadDashboard: async () => payload });
    await workspace.load();
    const current = controls(configDashboard);
    expect(current.tables?.querySelector("option[selected]")?.textContent).toBe(label);
    expect(workspace.hasUnsavedChanges()).toBe(false);
    configDashboard.dispatch("change", current.agent);
    expect(controls(configDashboard).tables?.querySelector("option[selected]")?.textContent).toBe(label);
    configDashboard.dispatch("click", action("save-file", "alpha"));
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile.mock.calls[0]![0].config).toMatchObject({
      execution: { policy: "execution-agent-v1", tables },
    });
  });

  test.each([
    { saved: undefined, initial: "On", changed: "disabled" },
    { saved: "enabled", initial: "On", changed: "disabled" },
    { saved: "disabled", initial: "Off", changed: "" },
  ])("EA follows the environment by default and preserves $saved on reversal", async ({ saved, initial, changed }) => {
    const policy = "execution-agent-v1";
    const execution = { policy, ...(saved ? { tables: saved } : {}) };
    const original = model("alpha", { execution, plugins: { deny: ["memory"] } });
    const payload = dashboard([structuredClone(original), model("beta")]);
    const { workspace, configDashboard, saveFile } = harness({ loadDashboard: async () => payload });
    await workspace.load();
    const tables = controls(configDashboard).tables!;
    expect(tables.querySelector("option[selected]")?.textContent).toBe(initial);
    expect(configDashboard.innerHTML).toContain("On follows Agent access in Tables for this environment");
    expect(configDashboard.innerHTML).toContain("Off blocks Tables and Agent Notes");
    expect(configDashboard.innerHTML).toMatch(/Agent Notes summary automatically.*when space allows.*details on demand.*edit notes/);
    expect(configDashboard.innerHTML).not.toContain("whether Agent Notes contain text");
    tables.value = changed;
    configDashboard.dispatch("change", tables);
    expect(workspace.hasUnsavedChanges()).toBe(true);
    workspace.selectModel("beta");
    expect(controls(configDashboard).tables?.querySelector("option[selected]")?.textContent).toBe("Off");
    workspace.selectModel("alpha");
    const draft = controls(configDashboard).tables!;
    expect(draft.querySelector("option[selected]")?.value).toBe(changed);
    draft.value = draft.querySelectorAll("option").find((item) => item.textContent === initial)!.value;
    configDashboard.dispatch("change", draft);
    expect(workspace.hasUnsavedChanges()).toBe(false);
    draft.value = changed;
    configDashboard.dispatch("change", draft);
    configDashboard.dispatch("click", action("save-file", "alpha"));
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile.mock.calls[0]![0]).toMatchObject({ kind: "model", id: "alpha" });
    expect(saveFile.mock.calls[0]![0].config).toEqual({
      ...original.config, execution: { policy, ...(changed ? { tables: changed } : {}) },
    });
  });

  test("reverting a draft opt-in preserves a saved opt-out even after a redraw", async () => {
    const payload = dashboard([model("alpha", { execution: { tables: "disabled" } }), model("beta")]);
    const { workspace, configDashboard } = harness({ loadDashboard: async () => payload });
    await workspace.load();
    const initial = controls(configDashboard).tables!;
    initial.value = "enabled";
    configDashboard.dispatch("change", initial);
    expect(workspace.hasUnsavedChanges()).toBe(true);
    workspace.selectModel("beta");
    workspace.selectModel("alpha");
    const draft = controls(configDashboard).tables!;
    draft.value = draft.querySelectorAll("option").find((item) => item.textContent === "Off")!.value;
    configDashboard.dispatch("change", draft);
    expect(workspace.hasUnsavedChanges()).toBe(false);
  });

  test("uses the current route draft and retains the Supervisor setting across a route switch", async () => {
    const payload = dashboard([model("alpha", { execution: { tables: "enabled" } })]);
    const { workspace, configDashboard } = harness({ loadDashboard: async () => payload });
    await workspace.load();
    const { agent, supervisor } = controls(configDashboard);
    expect(supervisor.hasAttribute("checked")).toBe(true);
    expect(agent.hasAttribute("checked")).toBe(false);
    configDashboard.dispatch("change", agent);
    const ea = controls(configDashboard);
    expect(ea.tables?.querySelector("option[selected]")?.textContent).toBe("On");
    expect(ea.agent.hasAttribute("checked")).toBe(true);
    configDashboard.dispatch("change", ea.supervisor);
    expect(controls(configDashboard).tables?.querySelector("option[selected]")?.value).toBe("enabled");
    expect(workspace.hasUnsavedChanges()).toBe(false);
  });

  test.each([
    { execution: { tables: "disabled" }, selected: "Off", locked: true, routeLocked: false },
    { execution: { tables: "enabled" }, selected: "On", locked: true, routeLocked: false },
    { execution: {}, selected: "Off", locked: true, routeLocked: true },
    { execution: { policy: "supervisor-worker-v1" }, selected: "On", locked: false, routeLocked: true },
    { execution: { policy: "execution-agent-v1" }, selected: "On", locked: false, routeLocked: true },
    { execution: { policy: "execution-agent-v1", tables: "disabled" }, selected: "Off", locked: true, routeLocked: true },
    { execution: { policy: "execution-agent-v1", tables: "enabled" }, selected: "On", locked: true, routeLocked: true },
  ])("respects inline execution overrides on a linked model $execution", async ({ execution, selected, locked, routeLocked }) => {
    const payload = dashboard([model("alpha", {
      execution: { tables: execution.tables === "enabled" ? "disabled" : "enabled" },
    })]);
    Object.assign(payload.dashboard.files.runtime.config, {
      models: { profiles: { alpha: { configRef: "./models/alpha.json", execution } } },
    });
    const { workspace, configDashboard } = harness({ loadDashboard: async () => payload });
    await workspace.load();
    const { tables, agent, supervisor } = controls(configDashboard);
    expect(tables?.disabled).toBe(locked);
    expect(tables?.querySelector("option[selected]")?.textContent).toBe(selected);
    expect(agent.disabled).toBe(routeLocked);
    expect(supervisor.disabled).toBe(routeLocked);
    expect(workspace.hasUnsavedChanges()).toBe(false);
  });
});

describe("model plugin restrictions", () => {
  test("shows the plugin list directly with collapsible tools and read-only broad rules", () => {
    const html = renderModelPluginPermissions(
      model("alpha", {
        plugins: { deny: ["*", "memory", "filesystem.read_file"] },
      }),
      { ...catalog, error: "" },
    );
    const root = new FakeElement("section", {} as ConstructorParameters<typeof FakeElement>[1]);
    root.innerHTML = html;
    const list = root.querySelector(".model-plugin-list")!;
    expect(list.closest("details")).toBeNull();
    expect(list.querySelector('[data-config-action="model-plugin-enabled"]')!.closest("details")).toBeNull();
    expect(html).toContain('data-model-plugin-details="filesystem"');
    expect(html).toContain('data-capability-id="write_file"');
    expect(html).toContain('data-model-plugin-retained="alpha"');
    expect(html).not.toMatch(/<details[^>]+\sopen[\s>]/u);
    expect(html).not.toContain('class="config-field-grid"');
  });

  test("does not expose selection controls for malformed saved rules", () => {
    const config = { plugins: { deny: "memory" } };
    expect(
      renderModelPluginPermissions(model("alpha", config), catalog),
    ).not.toContain('type="checkbox"');
    expect(config).toEqual({ plugins: { deny: "memory" } });
  });

  test("escapes catalog and retained selector text", () => {
    const html = renderModelPluginPermissions(
      model("<model>", { plugins: { deny: ["<unknown>"] } }),
      { plugins: [{ id: '<plugin>"', description: "<script>" }] },
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<unknown>");
    expect(html).toContain("&lt;unknown&gt;");
  });

  test("saves and reloads only the selected model using its existing revision path", async () => {
    const payload = dashboard([
      model("alpha", {
        plugins: { deny: ["filesystem.read_file", "missing-plugin"] },
      }),
      model("beta"),
    ]);
    const loadDashboard = vi.fn(async () => structuredClone(payload));
    const { workspace, configDashboard, saveFile } = harness({ loadDashboard });
    await workspace.load();
    const toggle = action("model-plugin-capability-enabled", "alpha", {
      pluginId: "filesystem",
      capabilityId: "write_file",
    });
    toggle.checked = false;
    configDashboard.dispatch("change", toggle);
    expect(workspace.hasUnsavedChanges()).toBe(true);
    configDashboard.dispatch("click", action("reset-file", "alpha"));
    expect(workspace.hasUnsavedChanges()).toBe(false);
    configDashboard.dispatch("change", toggle);
    configDashboard.dispatch("click", action("save-file", "alpha"));
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile).toHaveBeenCalledWith({
      kind: "model",
      id: "alpha",
      expectedRevision: "alpha-revision",
      config: {
        label: "alpha",
        provider: "ollama",
        model: "alpha",
        plugins: {
          deny: [
            "filesystem.read_file",
            "missing-plugin",
            "filesystem.write_file",
          ],
        },
      },
    });
    await vi.waitFor(() => expect(workspace.hasUnsavedChanges()).toBe(false));
    workspace.selectModel("beta");
    expect(configDashboard.innerHTML).toMatch(
      /<input(?=[^>]*data-capability-id="write_file")(?=[^>]*checked)[^>]*>/u,
    );
    expect(payload.dashboard.files.runtime.config.plugins.deny).toEqual([
      "globally-blocked",
    ]);
    payload.dashboard.files.models[0]!.config = saveFile.mock.calls[0]![0]
      .config as (typeof payload.dashboard.files.models)[number]["config"];
    await workspace.load();
    workspace.selectModel("alpha");
    expect(configDashboard.innerHTML).not.toMatch(
      /<input(?=[^>]*data-capability-id="write_file")(?=[^>]*checked)[^>]*>/u,
    );
  });

  test("catalog failure retains saved rules and leaves model editing available", async () => {
    const payload = dashboard([
      model("alpha", { plugins: { deny: ["memory"] } }),
    ]);
    const { workspace, configDashboard } = harness({
      loadDashboard: async () => payload,
      loadModelPlugins: async () => {
        throw new Error("catalog offline");
      },
    });
    expect(await workspace.load()).toBe(true);
    expect(configDashboard.innerHTML).toContain("Plugin list unavailable");
    expect(configDashboard.innerHTML).toContain("memory");
    expect(configDashboard.innerHTML).not.toContain(
      'data-config-action="model-plugin-enabled"',
    );
    expect(configDashboard.inert).toBe(false);
    expect(payload.dashboard.files.models[0]!.config).toMatchObject({
      plugins: { deny: ["memory"] },
    });
  });

  test("changing the route draft refreshes availability without changing saved deny rules", async () => {
    const payload = dashboard([model("alpha", { plugins: { deny: ["unknown-rule"] } })]);
    const routedCatalog = { plugins: catalog.plugins.map((plugin) => ({
      ...plugin, executionPolicies: ["execution-agent-v1"],
    })) };
    const { workspace, configDashboard, saveFile } = harness({
      loadDashboard: async () => payload,
      loadModelPlugins: async () => routedCatalog,
    });
    await workspace.load();
    expect(configDashboard.innerHTML).not.toContain('data-model-plugin-active="true"');
    const route = {
      ...action("field", "alpha", {
        path: JSON.stringify(["execution", "policy"]), valueType: "execution-policy",
      }),
      value: "execution-agent-v1",
      matches: () => true,
      closest: (selector: string): unknown => selector === "[data-config-execution-route]" ? null : route,
    };
    configDashboard.dispatch("change", route);
    expect(workspace.hasUnsavedChanges()).toBe(true);
    expect(configDashboard.innerHTML).toContain('data-model-plugin-active="true"');
    configDashboard.dispatch("click", action("save-file", "alpha"));
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile.mock.calls[0]![0].config).toMatchObject({
      execution: { policy: "execution-agent-v1" }, plugins: { deny: ["unknown-rule"] },
    });
  });

  test("ignores stale catalog responses and blocks editing during a new environment load", async () => {
    const pending = deferred<typeof catalog>();
    const loadDashboard = vi
      .fn()
      .mockResolvedValueOnce(dashboard([model("alpha")]))
      .mockResolvedValueOnce(dashboard([model("old-environment")]))
      .mockResolvedValueOnce(dashboard([model("new-environment")]));
    const loadModelPlugins = vi
      .fn()
      .mockResolvedValueOnce(catalog)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({
        plugins: [{ id: "new-plugin", state: "enabled" }],
      });
    const { workspace, configDashboard } = harness({
      loadDashboard,
      loadModelPlugins,
    });
    await workspace.load();
    const oldLoad = workspace.load();
    await vi.waitFor(() => expect(loadModelPlugins).toHaveBeenCalledTimes(2));
    expect(configDashboard.setAttribute).toHaveBeenLastCalledWith(
      "aria-busy",
      "true",
    );
    const toggle = action("model-plugin-capability-enabled", "alpha", {
      pluginId: "filesystem",
      capabilityId: "write_file",
    });
    toggle.checked = false;
    configDashboard.dispatch("change", toggle);
    expect(workspace.hasUnsavedChanges()).toBe(false);
    await workspace.load();
    pending.resolve(catalog);
    expect(await oldLoad).toBe(false);
    expect(configDashboard.innerHTML).toContain('data-plugin-id="new-plugin"');
    expect(configDashboard.innerHTML).not.toContain('data-plugin-id="memory"');
    expect(configDashboard.innerHTML).toContain("new-environment");
    expect(configDashboard.inert).toBe(false);
  });
});
