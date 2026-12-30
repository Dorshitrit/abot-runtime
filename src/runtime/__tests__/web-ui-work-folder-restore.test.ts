import { expect, it, vi } from "vitest";
import { createProjectChangesFeature } from "../../web-ui/app/controllers/project-changes-feature.js";
import { createProjectRestoreRequests } from "../../web-ui/app/services/runtime-web-client/project-restore.js";
// @ts-expect-error Browser-only Agent inspector.
import { createSessionInspector } from "../../web-ui/app/components/agents/session-inspector.js";
// @ts-expect-error Browser-only Agent display.
import { renderAgentSessionPreview } from "../../web-ui/app/components/agents/session-preview.js";
import { createFilePreviewDom } from "./support/conversation-file-preview-dom.js";
import { click, node, pending } from "./support/project-changes-view-fixture.js";

const point = { id: "point", createdAt: "2026-12-28T12:00:00Z", status: "complete", skipped: 0, fileCount: 1 };
const file = { id: "file", path: "folder/report.txt" };
const detail = { sessions: [{ sessionId: "first" }, { sessionId: "second" }] };

function fixture() {
  const dom = createFilePreviewDom();
  const dialog = dom.element("dialog");
  Object.assign(dialog, { showModal() { dialog.open = true; }, close() { dialog.open = false; } });
  Object.assign(dom.documentRoot, { createElement: (tag: string) => tag === "dialog" ? dialog : dom.element(tag) });
  const requestApi = vi.fn().mockResolvedValue({ ok: true, points: [point] });
  let backend = "runtime";
  const client = {
    ...createProjectRestoreRequests({ requestApi, getConfig: () => ({ backend }) }),
    supportsProjectChanges: () => backend === "runtime", supportsAgents: () => backend === "runtime",
    loadProjectChanges: vi.fn(), loadProjectChangeDiff: vi.fn(), loadProjectOperationChanges: vi.fn(),
    getAgentSession: async (_agent: string, sessionId: string) => ({ session: { sessionId, messages: [], requests: [],
      ...(sessionId === "second" && { project: { id: "original", name: "Original", directory: "/original" } }) } }),
  };
  const view = { session: vi.fn() };
  const scope = { environment: "dev", selected: "abot" };
  const inspector = createSessionInspector({ client, view, getScope: () => scope, documentRoot: dom.documentRoot });
  const url = (i: number) => new URL(requestApi.mock.calls[i]![0], "http://localhost");
  return { client, dialog, dom, requestApi, url, view, inspector, scope, bridge() { backend = "bridge"; } };
}

it("opens local work folder restore points from ordinary Chat without a visible project or a Git query", async () => {
  const { dom, dialog, client, requestApi, url } = fixture();
  const project = dom.element("p");
  project.hidden = true;
  dom.host.append(project);
  const scope = { environmentId: "dev", sessionId: "" };
  const feature = createProjectChangesFeature({ client, documentRoot: dom.documentRoot, viewport: dom.viewport,
    scrollRoot: dom.chat as unknown as HTMLElement, projectContext: project as unknown as HTMLElement, getScope: () => scope });
  const entry = node(dom.host, ".project-restore-entry");
  expect(entry.hidden).toBe(true);
  scope.sessionId = "general";
  feature.sync({ messages: [], isLatestWindow: true });
  expect(entry.hidden).toBe(false);
  click(entry);
  await vi.waitFor(() => expect(node(dialog, ".project-restore-points").children).toHaveLength(2));
  expect(url(0).pathname).toBe("/chat/project-changes/restore-points");
  expect(Object.fromEntries(url(0).searchParams)).toEqual({ environment: "dev", sessionId: "general" });
  expect(node(dialog, ".project-restore-retention").hidden).toBe(false);
  expect(client.loadProjectChanges).not.toHaveBeenCalled();
  scope.sessionId = "project";
  project.hidden = false;
  feature.sync({ messages: [], isLatestWindow: true });
  expect(dialog.open).toBe(false);
  click(entry);
  expect(node(dialog, ".project-restore-retention").hidden).toBe(true);
  expect(requestApi).toHaveBeenCalledTimes(2);
});

async function previewAgentFile(sessionId = "first") {
  const { inspector, view, dialog, requestApi, url } = fixture();
  await inspector.show(sessionId, detail);
  expect(renderAgentSessionPreview(view.session.mock.lastCall![0])).toContain('data-agents-action="restore-files"');
  await inspector.restore();
  const preview = { revision: "rev", files: [{ ...file, action: "create", currentBytes: null, savedBytes: 5 }] };
  requestApi.mockResolvedValueOnce({ ok: true, files: [file] }).mockResolvedValueOnce({ ok: true, preview });
  Object.assign(node(dialog, ".project-restore-points"), { value: point.id }).dispatch("change");
  const list = node(dialog, ".project-restore-list");
  await vi.waitFor(() => expect(list.textContent).toContain(file.path));
  Object.assign(node(list, "input"), { checked: true }).dispatch("change");
  click(node(dialog, ".project-restore-inspect"));
  await vi.waitFor(() => expect(node(dialog, ".project-restore-preview").textContent).toContain(file.path));
  expect(requestApi).toHaveBeenCalledTimes(3);
  return { dialog, requestApi, url, preview, inspector };
}

it("binds the coordinator's preview and explicit confirmation to the inspected work session", async () => {
  const { dialog, requestApi, url } = await previewAgentFile();
  expect(node(dialog, ".project-restore-retention").hidden).toBe(false);
  expect(node(dialog, ".project-restore-preview").textContent).toContain("Changes to the work folder");
  requestApi.mockResolvedValueOnce({ ok: true, result: { applied: [file.id], failed: [], unchanged: [] } });
  click(node(dialog, ".project-restore-confirm"));
  await vi.waitFor(() => expect(node(dialog, ".project-restore-status").textContent).toContain("1 restored"));
  for (const [i, action] of ["", "/files", "/preview", "/apply"].entries()) {
    expect(url(i).pathname).toBe("/agents/work-folder-restore-points" + action);
    expect(Object.fromEntries(url(i).searchParams)).toEqual({ environment: "dev", sessionId: "first", agentId: "abot",
      ...(action === "/files" ? { pointId: point.id } : {}) });
  }
  expect(JSON.parse(requestApi.mock.calls[3]![1].body)).toEqual({ confirmed: true, revision: "rev", fileIds: [file.id], pointId: point.id });
});

it("uses the inspected session's project for restore guidance even when the Agent changed projects", async () => {
  const { dialog, inspector, url } = await previewAgentFile("second");
  const preview = node(dialog, ".project-restore-preview");
  expect(node(dialog, ".project-restore-retention").hidden).toBe(true);
  expect(preview.textContent).toContain("Changes to the working tree");
  expect(preview.textContent).toContain("Staged changes are preserved.");
  expect(Object.fromEntries(url(2).searchParams)).toEqual({ environment: "dev", sessionId: "second", agentId: "abot" });
  expect(url(2).pathname).toBe("/agents/work-folder-restore-points/preview");

  await inspector.show("first", { ...detail, agent: { definition: { projectId: "new-project" } } });
  await inspector.restore();
  expect(node(dialog, ".project-restore-retention").hidden).toBe(false);
  expect(preview.textContent).not.toContain("Staged changes are preserved.");
});

it("keeps the selection and waits for an explicit new preview when the folder is busy", async () => {
  const { dialog, requestApi, preview } = await previewAgentFile();
  const busy = Object.assign(new Error("Folder busy"), { status: 409, code: "restore_folder_busy" });
  requestApi.mockRejectedValueOnce(busy);
  const confirm = node(dialog, ".project-restore-confirm");
  click(confirm);
  await vi.waitFor(() => expect(node(dialog, ".project-restore-status").textContent).toBe(busy.message));
  expect(requestApi).toHaveBeenCalledTimes(4);
  expect(confirm.hidden).toBe(true);
  requestApi.mockResolvedValueOnce({ ok: true, preview: { ...preview, revision: "fresh" } });
  click(node(dialog, ".project-restore-inspect"));
  await vi.waitFor(() => expect(confirm.hidden).toBe(false));
  expect(requestApi).toHaveBeenCalledTimes(5);
  expect(JSON.parse(requestApi.mock.calls[4]![1].body)).toEqual({ fileIds: [file.id], pointId: point.id });
});

it("drops a delayed Agent response after switching work sessions and refuses a stale owner or environment", async () => {
  const { inspector, scope, requestApi, dialog } = fixture();
  const delayed = pending<unknown>();
  requestApi.mockReturnValueOnce(delayed.promise);
  await inspector.show("first", detail);
  const loading = inspector.restore();
  await inspector.show("second", detail);
  delayed.resolve({ ok: true, points: [point] });
  await loading;
  expect(dialog.open).toBe(false);
  expect(node(dialog, ".project-restore-points").children).toHaveLength(0);
  scope.selected = "other";
  await inspector.restore();
  scope.selected = "abot";
  scope.environment = "prod";
  await inspector.restore();
  expect(requestApi).toHaveBeenCalledTimes(1);
});

it("keeps both routes off the bridge and never falls back to Chat for a missing Agent identity", async () => {
  const { client, view, inspector, bridge, requestApi } = fixture();
  const scope = { environmentId: "dev", sessionId: "first" };
  await expect(client.loadRestorePoints({ ...scope, agentId: "" })).rejects.toThrow();
  bridge();
  await inspector.show("first", detail);
  expect(renderAgentSessionPreview(view.session.mock.lastCall![0])).not.toContain("restore-files");
  await inspector.restore();
  await expect(client.loadRestorePoints(scope)).rejects.toThrow();
  await expect(client.loadRestorePoints({ ...scope, agentId: "abot" })).rejects.toThrow();
  expect(requestApi).not.toHaveBeenCalled();
});
