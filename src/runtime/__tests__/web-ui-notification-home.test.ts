import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module.
import { createNotificationsFeature } from "../../web-ui/app/notifications-feature.js";
import { type FakeDocument, FakeElement } from "./support/fake-element.js";

const renderInbox = vi.hoisted(() => vi.fn());
vi.mock("../../web-ui/app/components/notifications/dom.js", () => ({
  mountNotificationsDom: vi.fn(),
}));
vi.mock("../../web-ui/app/components/notifications/workspace.js", () => ({
  createNotificationsWorkspace: () => ({ render: renderInbox }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fixture(supported = true) {
  const document = {} as FakeDocument;
  document.createElement = (tag) => new FakeElement(tag, document);
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("window", {});
  const panel = document.createElement("section");
  const html = readFileSync(new URL("../../web-ui/app/index.html", import.meta.url), "utf8");
  panel.innerHTML = html.match(/id="homeWorkspacePanel"[^>]*>([\s\S]*?)<\/section>/)![1];
  const dashboard = panel.querySelector('[id="homeDashboardRoot"]')!;
  Object.assign(dashboard, { before(node: FakeElement) {
    node.parentElement = panel;
    panel.children.splice(panel.children.indexOf(dashboard), 0, node);
  } });
  let environment = "prod";
  let unreadCount = 3;
  const client = {
    supportsNotifications: () => supported,
    listNotifications: vi.fn(async () => ({ items: [], unreadCount })),
    markNotificationsRead: vi.fn(async () => { unreadCount = 0; }),
  };
  const feature = createNotificationsFeature({
    dom: {
      homeWorkspacePanel: panel, homeDashboardRoot: dashboard,
      notificationsWorkspaceButton: document.createElement("button"),
    },
    state: { connected: false }, shell: { activeWorkspace: () => "home" },
    client, getEnvironmentId: () => environment,
  });
  return {
    feature, panel, client,
    switchEnvironment() {
      environment = "dev";
      unreadCount = 1;
      feature.environmentChanged();
    },
  };
}

test("ordinary unread counts update the inbox without changing the Home layout", async () => {
  const { feature, panel, client, switchEnvironment } = fixture();
  const initial = panel.innerHTML;
  expect(panel.querySelector(".home-error-attention")!.hidden).toBe(true);
  await feature.setReady();
  expect(renderInbox).toHaveBeenLastCalledWith(expect.objectContaining({ unreadCount: 3 }));
  expect(panel.innerHTML).toBe(initial);
  expect(client.markNotificationsRead).not.toHaveBeenCalled();
  expect(client.listNotifications).toHaveBeenCalledOnce();

  switchEnvironment();
  expect(feature.snapshot().unreadCount).toBe(0);
  await feature.refresh();
  expect(feature.snapshot().unreadCount).toBe(1);
  expect(panel.innerHTML).toBe(initial);
  await feature.markAllRead();
  expect(feature.snapshot().unreadCount).toBe(0);
  expect(panel.innerHTML).toBe(initial);
  feature.dispose();
});

test("Home shows no notification prompt with the bridge backend", async () => {
  const { feature, panel, client } = fixture(false);
  await feature.setReady();
  expect(client.listNotifications).not.toHaveBeenCalled();
  expect(panel.querySelector(".home-error-attention")!.hidden).toBe(true);
  expect(panel.textContent).not.toContain("unread");
  feature.dispose();
});
