import { expect, it, vi } from "vitest";
import { createProjectChangesFeature } from "../../web-ui/app/controllers/project-changes-feature.js";
import { createProjectRestoreRequests } from "../../web-ui/app/services/runtime-web-client/project-restore.js";
import type { ProjectRestoreClient } from "../../web-ui/app/services/runtime-web-client/project-restore.js";
import { createFilePreviewDom } from "./support/conversation-file-preview-dom.js";
import { changes, click, node, pending } from "./support/project-changes-view-fixture.js";

function restoreView(supportsProjectChanges = () => true) {
  const dom = createFilePreviewDom(true);
  const project = dom.element("p"); project.className = "current-project-context";
  const header = dom.element("header"); dom.host.append(header); header.append(project);
  let sessionId = "bound-chat";
  const point = { id: "pt", createdAt: "2026-12-01T00:00:00Z", status: "partial" as const, skipped: 1, fileCount: 2 };
  const files = [{ id: "cal", path: "calibration.bin" }, { id: "good", path: "target.txt" }];
  const view = { id: "cal", path: "calibration.bin", action: "replace" as const, currentBytes: 4, savedBytes: 8 };
  const client = {
    supportsProjectChanges,
    loadProjectChanges: vi.fn(async () => ({ ok: true as const, changes })),
    loadProjectOperationChanges: vi.fn(), loadProjectChangeDiff: vi.fn(),
    loadRestorePoints: vi.fn(async () => [point]), loadRestoreFiles: vi.fn(async () => files),
    previewRestoreFiles: vi.fn(async () => ({ revision: "view1", files: [view] })),
    applyRestoreFiles: vi.fn(async () => ({ applied: ["cal"], failed: [] as string[], unchanged: [] as string[] })),
  };
  const feature = createProjectChangesFeature({
    client, getScope: () => ({ environmentId: "dev", sessionId }), documentRoot: dom.documentRoot,
    viewport: dom.viewport, scrollRoot: dom.chat as unknown as HTMLElement, projectContext: project as unknown as HTMLElement,
  });
  const dialog = node(dom.host, ".project-restore-dialog") as unknown as HTMLDialogElement;
  dialog.showModal = () => { dialog.open = true; }; dialog.close = () => { dialog.open = false; };
  const sync = () => feature.sync({ messages: [], isLatestWindow: true });
  const select = async () => {
    click(node(header, ".project-restore-entry")); await vi.waitFor(() => expect(client.loadRestorePoints).toHaveBeenCalled());
    const choice = node(dom.host, ".project-restore-points"); (choice as unknown as HTMLSelectElement).value = "pt"; choice.dispatch("change");
    await vi.waitFor(() => expect(node(dom.host, ".project-restore-list").textContent).toContain("target.txt"));
    const cal = node(node(dom.host, ".project-restore-list"), "input"); (cal as unknown as HTMLInputElement).checked = true; cal.dispatch("change");
    click(node(dom.host, ".project-restore-inspect")); await vi.waitFor(() => expect(node(dom.host, ".project-restore-confirm").disabled).toBe(false));
  };
  return { dom, header, dialog, sync, feature, select, client, view, point, switchChat() { sessionId = "other"; sync(); } };
}

it("enables the project header after the runtime configuration arrives during cold startup", async () => {
  let ready = false;
  const f = restoreView(() => ready);
  const entry = node(f.header, ".project-restore-entry");
  expect(entry.hidden).toBe(true);
  click(entry); expect(f.client.loadRestorePoints).not.toHaveBeenCalled();
  ready = true; f.sync(); expect(entry.hidden).toBe(false);
  click(entry); await vi.waitFor(() => expect(f.dialog.open).toBe(true));
  ready = false; f.sync(); expect(entry.hidden).toBe(true); expect(f.dialog.open).toBe(false);
});

it("opens recovery on narrow screens for a project with no completion or diff, then refreshes stale previews before a second confirmation", async () => {
  const f = restoreView(); f.sync(); expect(f.client.loadProjectChanges).not.toHaveBeenCalled();
  await f.select(); expect(f.dialog.open).toBe(true);
  expect(node(f.dom.host, ".project-restore-coverage").textContent).toContain("1 entry skipped");
  expect(f.client.applyRestoreFiles).not.toHaveBeenCalled();
  f.client.applyRestoreFiles.mockRejectedValueOnce(Object.assign(new Error("stale"), { status: 409 }));
  f.client.previewRestoreFiles.mockResolvedValueOnce({ revision: "view2", files: [{ ...f.view, currentBytes: 15 }] });
  click(node(f.dom.host, ".project-restore-confirm"));
  await vi.waitFor(() => expect(node(f.dom.host, ".project-restore-status").textContent).toContain("updated preview"));
  expect(node(f.dom.host, ".project-restore-preview").textContent).toContain("15 bytes");
  expect(f.client.applyRestoreFiles).toHaveBeenCalledTimes(1);
  click(node(f.dom.host, ".project-restore-confirm"));
  await vi.waitFor(() => expect(node(f.dom.host, ".project-restore-status").textContent).toContain("1 restored"));
  expect(f.client.applyRestoreFiles).toHaveBeenLastCalledWith({ environmentId: "dev", sessionId: "bound-chat", pointId: "pt", revision: "view2", fileIds: ["cal"] });
});

it("identifies a failed capture for the current turn, including when earlier restore points exist", async () => {
  const f = restoreView();
  const event = { eventName: "project.checkpoint.unavailable", sessionId: "bound-chat", requestId: "new" };
  f.feature.sync({ messages: [{ requestId: "new" }], isLatestWindow: true, getActivityForMessage: () => ({ events: [event] }) });
  await f.select();
  expect(node(f.dom.host, ".project-restore-capture-failure").hidden).toBe(false);
  f.feature.sync({ messages: [{ requestId: "later" }], isLatestWindow: true, getActivityForMessage: () => ({ events: [event] }) });
  expect(node(f.dom.host, ".project-restore-capture-failure").hidden).toBe(true);
});

it("discards stale asynchronous data when the selected conversation changes", async () => {
  const f = restoreView();
  const later = pending<Awaited<ReturnType<ProjectRestoreClient["loadRestorePoints"]>>>();
  f.client.loadRestorePoints.mockImplementationOnce(async () => { await later.promise; return [f.point]; });
  click(node(f.header, ".project-restore-entry")); expect(f.dialog.open).toBe(true);
  f.switchChat(); later.resolve([f.point]); await Promise.resolve();
  expect(f.dialog.open).toBe(false); expect(node(f.dom.host, ".project-restore-points").children).toHaveLength(0);
});

it("shows partial results by path and requires another preview for the failed selection", async () => {
  const f = restoreView(); await f.select();
  const row = node(f.dom.host, ".project-restore-list").children[1]!;
  const target = node(row, "input"); (target as unknown as HTMLInputElement).checked = true; target.dispatch("change");
  expect(node(f.dom.host, ".project-restore-confirm").hidden).toBe(true);
  f.client.previewRestoreFiles.mockResolvedValueOnce({ revision: "both", files: [f.view, { ...f.view, id: "good", path: "target.txt" }] });
  click(node(f.dom.host, ".project-restore-inspect"));
  await vi.waitFor(() => expect(node(f.dom.host, ".project-restore-confirm").hidden).toBe(false));
  f.client.applyRestoreFiles.mockResolvedValueOnce({ applied: ["cal"], unchanged: [], failed: ["good"] });
  click(node(f.dom.host, ".project-restore-confirm"));
  await vi.waitFor(() => expect(node(f.dom.host, ".project-restore-status").textContent).toContain("Could not restore target.txt"));
  expect(node(f.dom.host, ".project-restore-status").textContent).toContain("1 restored");
  expect(node(f.dom.host, ".project-restore-confirm").hidden).toBe(true);
  expect((node(row, "input") as unknown as HTMLInputElement).checked).toBe(true);
  expect((node(node(f.dom.host, ".project-restore-list"), "input") as unknown as HTMLInputElement).checked).toBe(false);
});

it("does not resubmit a pending restore or repaint its result after close and scope switch", async () => {
  const f = restoreView(); await f.select();
  const later = pending<{ applied: string[]; failed: string[]; unchanged: string[] }>();
  f.client.applyRestoreFiles.mockImplementationOnce(() => later.promise);
  click(node(f.dom.host, ".project-restore-confirm")); click(node(f.dom.host, ".project-restore-confirm"));
  expect(f.client.applyRestoreFiles).toHaveBeenCalledTimes(1);
  click(node(f.dom.host, ".confirmation-close")); f.switchChat();
  later.resolve({ applied: ["cal"], unchanged: [], failed: [] });
  await later.promise; await Promise.resolve();
  expect(f.dialog.open).toBe(false);
  expect(f.client.loadProjectChanges).not.toHaveBeenCalled();
});

it("transports only the confirmation-bound selection and rejects mismatched preview or apply responses", async () => {
  const requestApi = vi.fn().mockResolvedValueOnce({ ok: true, preview: { revision: "v1", files: [] } })
    .mockResolvedValueOnce({ ok: true, result: { unchanged: [], applied: ["different"], failed: [] } });
  const client = createProjectRestoreRequests({ requestApi });
  const input = { environmentId: "dev", sessionId: "chat one", pointId: "pt", fileIds: ["one"] };
  await expect(client.previewRestoreFiles(input)).rejects.toThrow("Invalid restore preview");
  await expect(client.applyRestoreFiles({ ...input, revision: "rev" })).rejects.toThrow("could not be verified");
  const [url, init] = requestApi.mock.calls[1]!;
  expect(new URL(url, "http://localhost").searchParams.get("sessionId")).toBe("chat one");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ pointId: "pt", fileIds: ["one"], revision: "rev", confirmed: true });
});
