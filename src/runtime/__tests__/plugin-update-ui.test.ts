import { expect, test, vi } from "vitest";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
// @ts-expect-error Browser-only JavaScript.
import { createPluginManager } from "../../web-ui/app/components/plugins/manager.js";
// @ts-expect-error Browser-only JavaScript.
import { createUpdateDialog } from "../../web-ui/app/components/plugins/update-dialog.js";

const pluginId = "example";
const revision = {
  pluginId,
  installedRef: "a".repeat(40),
  ref: "b".repeat(40),
  version: "2.0.0",
  status: "available",
};
const review = {
  pluginId,
  installedVersion: "1.0.0",
  installedRef: revision.installedRef,
  version: revision.version,
  source: {
    repository: "https://github.com/community/examples",
    path: "plugins/example",
    ref: revision.ref,
  },
  digest: "c".repeat(64),
  reviewId: "d".repeat(64),
  changes: ["New permission <write>"],
  blockers: [] as string[],
};
const confirmation = {
  pluginId,
  ref: revision.ref,
  digest: review.digest,
  reviewId: review.reviewId,
  confirmed: true as const,
};

test("requests target the selected environment and put confirmation only in the JSON body", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    Response.json({ ok: true }),
  );
  const client = createRuntimeWebClient({
    getConfig: () => ({ apiBasePath: "/web-api" }),
    getEnvironmentId: () => "default",
    origin: "http://localhost:5177",
    fetchImpl,
  });
  await client.checkPluginUpdates({ manual: true }, "dev one");
  await client.reviewPluginUpdate({ pluginId, ref: "release" }, "dev one");
  await client.applyPluginUpdate(confirmation, "dev one");
  const expected = [
    ["check", { manual: true }],
    ["review", { pluginId, ref: "release" }],
    ["apply", confirmation],
  ];
  expect(fetchImpl.mock.calls).toEqual(
    expected.map(([path, input]) => [
      "/web-api/runtime/plugins/updates/" + path + "?environment=dev%20one",
      {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "content-type": "application/json" },
      },
    ]),
  );
});

const available = { checkedAt: Date.now(), updates: [revision] };
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function managerFixture(removable = true, check = async () => available) {
  let environment = "dev";
  let checkButton: EventTarget;
  const root = {
    innerHTML: "",
    querySelector: (selector: string) => {
      if (selector !== "[data-plugin-check-updates]") return null;
      checkButton = new EventTarget();
      return checkButton;
    },
    querySelectorAll: () => [],
  };
  const checkPluginUpdates = vi.fn(check);
  const manager = createPluginManager({
    loadPlugins: async () => ({
      plugins: [{ id: pluginId, removable }, { id: "builtin" }],
    }),
    checkPluginUpdates,
    reviewPluginUpdate: vi.fn(),
    applyPluginUpdate: vi.fn(),
    getEnvironmentId: () => environment,
  });
  manager.mount(root);
  return {
    root,
    manager,
    checkPluginUpdates,
    clickCheck: () => checkButton.dispatchEvent(new Event("click")),
    switchScope: () => {
      environment = "prod";
    },
  };
}

test("automatic checking waits for Installed, never fires on Discover or general loads, and manual refresh bypasses cache", async () => {
  const h = managerFixture();
  await h.manager.load();
  h.manager.setActive(true);
  h.manager.openRoute({ tab: "discover" });
  await settled();
  expect(h.checkPluginUpdates).not.toHaveBeenCalled();
  h.manager.openRoute({ tab: "installed" });
  await settled();
  expect(h.checkPluginUpdates).toHaveBeenCalledWith({ manual: false }, "dev");
  expect(h.checkPluginUpdates).toHaveBeenCalledOnce();
  expect(h.root.innerHTML).toContain("Update available · 2.0.0");
  expect(h.root.innerHTML).toContain('data-plugin-review-update="example"');
  expect(h.root.innerHTML).not.toContain('data-plugin-review-update="builtin"');
  h.clickCheck();
  await settled();
  expect(h.checkPluginUpdates).toHaveBeenLastCalledWith(
    { manual: true },
    "dev",
  );
});

test("no checks or controls when no installer-owned plugins exist", async () => {
  const h = managerFixture(false);
  h.manager.setActive(true);
  await h.manager.load();
  await settled();
  expect(h.root.innerHTML).not.toContain("Check for updates");
  expect(h.checkPluginUpdates).not.toHaveBeenCalled();
});

test("late discovery from a previous environment never overwrites the new view", async () => {
  let complete!: (value: typeof available) => void;
  const check = vi
    .fn<() => Promise<typeof available>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    )
    .mockResolvedValue({
      ...available,
      updates: [{ ...revision, status: "current" }],
    });
  const h = managerFixture(true, check);
  h.manager.setActive(true);
  await h.manager.load();
  await settled();
  h.switchScope();
  await h.manager.load();
  complete(available);
  await settled();
  expect(h.root.innerHTML).toContain("Up to date");
  expect(h.root.innerHTML).not.toContain("Update available");
});

test("Marketplace failure still allows review by GitHub ref", async () => {
  const h = managerFixture(true, async () => {
    throw new Error("Offline");
  });
  h.manager.setActive(true);
  await h.manager.load();
  await settled();
  expect(h.root.innerHTML).toContain("Offline");
  expect(h.root.innerHTML).toContain("Review revision");
});

function dialogFixture(overrides = {}) {
  let environment = "dev";
  const field = Object.assign(new EventTarget(), { value: "", focus: vi.fn() });
  const form = Object.assign(new EventTarget(), {
    elements: { ref: field },
    querySelector: () => ({}),
  });
  const details = { innerHTML: "" };
  const status = { textContent: "" };
  const confirm = Object.assign(new EventTarget(), { disabled: true });
  const close = new EventTarget();
  const controls: Record<string, unknown> = {
    "[data-plugin-update-details]": details,
    "[data-plugin-update-status]": status,
    "[data-plugin-update-confirm]": confirm,
    "[data-plugin-update-close]": close,
    "[data-plugin-revision]": form,
  };
  const panel = Object.assign(new EventTarget(), {
    querySelector: (selector: string) => controls[selector],
    querySelectorAll: () => [field, confirm, close],
    setAttribute: vi.fn(),
    close: vi.fn(),
    showModal: vi.fn(),
    remove: vi.fn(),
  });
  const root = {
    ownerDocument: { createElement: () => panel, body: { append: vi.fn() } },
  };
  const deps = {
    reviewPluginUpdate: vi.fn(async () => ({ review })),
    applyPluginUpdate: vi.fn(async () => ({ activation: { status: "ready" } })),
    getEnvironmentId: () => environment,
    beginRuntimeMutation: vi.fn(() => true),
    endRuntimeMutation: vi.fn(),
    onUpdated: vi.fn(),
    render: vi.fn(),
    onConfigurationApplied: vi.fn(),
    onConfigurationSettled: vi.fn(),
    refreshRuntimeConfig: vi.fn(async () => true),
    ...overrides,
  };
  const controller = createUpdateDialog(deps);
  controller.open(root, pluginId, "");
  return {
    ...deps,
    details,
    status,
    confirm,
    field,
    controller,
    inspect: () => {
      field.value = "release";
      form.dispatchEvent(new Event("submit"));
    },
    approve: () => confirm.dispatchEvent(new Event("click")),
    switchScope: () => {
      environment = "prod";
    },
  };
}

test("review by branch pins the displayed commit, escapes changes and requires explicit approval", async () => {
  const h = dialogFixture();
  h.inspect();
  await settled();
  expect(h.reviewPluginUpdate).toHaveBeenCalledWith(
    { pluginId, ref: "release" },
    "dev",
  );
  for (const detail of [
    revision.installedRef,
    revision.ref,
    review.source.path,
    "1.0.0",
    "2.0.0",
    "&lt;write&gt;",
  ])
    expect(h.details.innerHTML).toContain(detail);
  expect(h.applyPluginUpdate).not.toHaveBeenCalled();
  h.approve();
  h.approve();
  await settled();
  expect(h.applyPluginUpdate).toHaveBeenCalledOnce();
  expect(h.applyPluginUpdate).toHaveBeenCalledWith(confirmation, "dev");
  expect(h.onConfigurationApplied).toHaveBeenCalledOnce();
  expect(h.refreshRuntimeConfig).toHaveBeenCalledOnce();
  expect(h.endRuntimeMutation).toHaveBeenCalledOnce();
  expect(h.controller.isOpen()).toBe(false);
});

test.each(["cancel", "edit", "change environment"])(
  "%s invalidates a pending review",
  async (action) => {
    const h = dialogFixture();
    h.inspect();
    if (action === "cancel") h.controller.cancel();
    if (action === "edit") h.field.dispatchEvent(new Event("input"));
    if (action === "change environment") h.switchScope();
    await settled();
    h.approve();
    expect(h.applyPluginUpdate).not.toHaveBeenCalled();
    expect(h.details.innerHTML).toBe("");
  },
);

test("missing required settings block approval", async () => {
  const h = dialogFixture({
    reviewPluginUpdate: async () => ({
      review: { ...review, blockers: ["Missing API key"] },
    }),
  });
  h.inspect();
  await settled();
  expect(h.details.innerHTML).toContain("Missing API key");
  expect(h.confirm.disabled).toBe(true);
  h.approve();
  expect(h.applyPluginUpdate).not.toHaveBeenCalled();
});

test("a rejected update never claims success or permits reuse of its confirmation", async () => {
  const h = dialogFixture({
    applyPluginUpdate: vi.fn(async () => {
      throw new Error("Plugin changed");
    }),
  });
  h.inspect();
  await settled();
  h.approve();
  await settled();
  expect(h.status.textContent).toContain("Plugin changed");
  expect(h.onUpdated).not.toHaveBeenCalled();
  h.approve();
  expect(h.applyPluginUpdate).toHaveBeenCalledOnce();
  h.controller.cancel();
  expect(h.endRuntimeMutation).toHaveBeenCalledOnce();
});
