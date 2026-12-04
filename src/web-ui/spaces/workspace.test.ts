import { expect, test, vi } from "vitest";
import { normalizeWorkspaceDestination } from "../app/ui-behavior.js";
import { readWorkspaceRoute, workspaceRouteUrl } from "../app/lib/workspace-route.js";
import { createWorkspaceShellHarness } from "../../runtime/__tests__/support/workspace-shell-harness.js";
import { ContextElement } from "../../runtime/__tests__/support/composer-context-window-dom.js";
// @ts-expect-error Browser module with no declaration surface.
import { mountSpacesWorkspace } from "../app/components/spaces/workspace.js";
// @ts-expect-error Browser module with no declaration surface.
import { createWorkspaceShell } from "../app/components/workspace-shell.js";
// @ts-expect-error Browser module with no declaration surface.
import { createWorkspaceRouteController } from "../app/controllers/workspace-route-controller.js";
// @ts-expect-error Browser module with no declaration surface.
import { createOnboardingWorkspaceAccess } from "../app/components/onboarding-workspace-access.js";
// @ts-expect-error Browser module with no declaration surface.
import { readSpaceDraft, spaceRequestId, writeSpaceDraft } from "../app/services/spaces-drafts.js";

test("Spaces inserts its navigation button immediately after ABot Spark", () => {
  const learningWorkspaceButton = { after: vi.fn() };
  const dom = { learningWorkspaceButton, app: new ContextElement("main") };
  const doc = { createElement: (tag: string) => new ContextElement(tag) };
  const { button } = mountSpacesWorkspace(dom, doc);
  expect(learningWorkspaceButton.after).toHaveBeenCalledExactlyOnceWith(button);
  expect(button.id).toBe("spacesWorkspaceButton");
});

test("Spaces can be opened from its URL before runtime setup", () => {
  const route = readWorkspaceRoute(new URL("http://localhost/spaces?environment=removed"));
  const access = createOnboardingWorkspaceAccess({ dom: {}, backendAllows: () => true });
  access.update({ status: "setup_required" });
  expect(route.workspace).toBe("spaces");
  expect(normalizeWorkspaceDestination(route.workspace)).toBe("spaces");
  expect(route.environment).toBe("");
  expect(workspaceRouteUrl({ ...route, environment: "irrelevant" })).toBe("/spaces");
  expect(access.isAvailable("spaces")).toBe(true);
  expect(access.isAvailable("chat")).toBe(false);
});

test("a stale environment link opens the room even when the chat session cannot be restored", async () => {
  const harness = createWorkspaceShellHarness();
  const shell = createWorkspaceShell(harness);
  shell.load();
  shell.runtimeAvailabilityChanged({ status: "setup_required" });
  const viewport = {
    location: new URL("http://localhost/spaces?environment=gone"),
    history: { state: {}, replaceState: vi.fn() },
  };
  const changeEnvironment = vi.fn();
  const restoreLastSession = vi.fn().mockRejectedValue(new Error("Runtime unavailable"));
  const routes = createWorkspaceRouteController({
    viewport, shell, selection: { environmentOptions: () => [] },
    configuration: { navigationRevision: () => 0 },
    schedules: { navigationRevision: () => 0, selectedJobId: () => "" },
    getEnvironmentId: () => "gone", getSessionId: () => "",
    changeEnvironment, restoreLastSession,
  });
  await routes.restoreInitial();
  expect(shell.activeWorkspace()).toBe("spaces");
  expect(changeEnvironment).not.toHaveBeenCalled();
  expect(restoreLastSession).toHaveBeenCalledOnce();
  expect(viewport.history.replaceState).toHaveBeenCalledWith(expect.anything(), "", "/spaces");
});

test("create retries keep the same request ID until fields change or success is acknowledged", () => {
  const fields = JSON.stringify({ name: "Review", ownerName: "Owner", topic: "API" });
  const requestId = spaceRequestId(fields, "create");
  expect(spaceRequestId(fields, "create")).toBe(requestId);
  expect(spaceRequestId(fields + "changed", "create")).not.toBe(requestId);
  writeSpaceDraft(null, "create");
  expect(spaceRequestId(fields, "create")).not.toBe(requestId);
  writeSpaceDraft(null, "create");
});

test("unsent messages are scoped to both space and discussion", () => {
  const path = ["message", "space", "discussion"];
  writeSpaceDraft({ text: "draft" }, ...path);
  expect(readSpaceDraft(...path)).toEqual({ text: "draft" });
  expect(readSpaceDraft("message", "other-space", "discussion")).toBeNull();
  expect(readSpaceDraft("message", "space", "other-discussion")).toBeNull();
  writeSpaceDraft(null, ...path);
});
