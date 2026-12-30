import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module.
import { createProjectCreation } from "../../web-ui/app/components/project-creation.js";
import { createProjectsController } from "../../web-ui/app/controllers/projects-controller.js";
import type { RuntimeProject } from "../projects/contracts.js";
import {
  deferredProjectResult, folderPage, project, projectClient, projectsControllerFixture,
} from "./support/projects-controller-fixture.js";

function embeddedProjectForm() {
  const client = projectClient();
  const notify = vi.fn();
  const onChange = vi.fn();
  const onProjectCreated = vi.fn<(project: RuntimeProject) => void | Promise<void>>();
  const controller = createProjectsController({
    client, getEnvironmentId: () => "dev", isRuntimeReady: () => true,
    onChange, notify, onProjectCreated,
  });
  controller.openCreate();
  return { client, notify, onChange, onProjectCreated, controller };
}

test("returns the saved project after closing the picker and draft without starting a conversation", async () => {
  const f = embeddedProjectForm();
  const saved = project("research");
  f.client.createProject.mockResolvedValueOnce({ project: saved });
  f.client.browseProjectFolders.mockResolvedValueOnce(folderPage(saved.directory));
  f.controller.updateDraft("name", " research ");
  await f.controller.openFolderPicker();
  expect(f.client.browseProjectFolders).toHaveBeenCalledWith("", "", "dev");
  await f.controller.create();
  expect(f.client.createProject).not.toHaveBeenCalled();
  f.controller.selectFolder();
  await f.controller.create();
  expect(f.client.createProject).toHaveBeenCalledExactlyOnceWith(
    { name: "research", directory: saved.directory }, "dev",
  );
  expect(f.onChange).toHaveBeenLastCalledWith(expect.objectContaining({ draft: null, projects: [saved] }));
  expect(f.onChange.mock.invocationCallOrder.at(-1)).toBeLessThan(f.onProjectCreated.mock.invocationCallOrder[0]);
  expect(f.onProjectCreated).toHaveBeenCalledExactlyOnceWith(saved);
  expect(f.client.createProjectSession).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
});

test("cancelling a folder choice retains manual input and cancelling the draft returns no project", async () => {
  const f = embeddedProjectForm();
  f.controller.updateDraft("directory", "/manual");
  await f.controller.openFolderPicker();
  f.controller.cancelFolderPicker();
  expect(f.controller.snapshot().draft).toMatchObject({ pickerOpen: false, directory: "/manual" });
  f.controller.closeCreate();
  await f.controller.create();
  expect(f.client.createProject).not.toHaveBeenCalled();
  expect(f.onProjectCreated).not.toHaveBeenCalled();
});

test("a result arriving after dismissal never populates a later draft", async () => {
  const f = embeddedProjectForm();
  const pending = deferredProjectResult<{ project: RuntimeProject }>();
  f.client.createProject.mockReturnValueOnce(pending.promise);
  f.controller.updateDraft("directory", "/work");
  const creating = f.controller.create();
  f.controller.closeCreate();
  f.controller.openCreate();
  pending.resolve({ project: project() });
  await creating;
  expect(f.controller.snapshot().draft?.directory).toBe("");
  expect(f.onProjectCreated).not.toHaveBeenCalled();
  expect(f.client.createProjectSession).not.toHaveBeenCalled();
});

test("a failed handoff reports the error without retrying creation or opening a session", async () => {
  const f = embeddedProjectForm();
  f.onProjectCreated.mockRejectedValueOnce(new Error("Selection failed"));
  f.controller.updateDraft("directory", "/work");
  await f.controller.create();
  expect(f.controller.snapshot().draft).toBeNull();
  expect(f.notify).toHaveBeenCalledWith("Selection failed", "failed");
  expect(f.client.createProject).toHaveBeenCalledOnce();
  expect(f.client.createProjectSession).not.toHaveBeenCalled();
});

test("regular Projects still opens the new conversation after saving", async () => {
  const f = projectsControllerFixture();
  f.controller.openCreate();
  f.controller.updateDraft("directory", "/work");
  await f.controller.create();
  expect(f.client.createProjectSession).toHaveBeenCalledExactlyOnceWith("project-one", "prod", "ask");
  expect(f.openSession).toHaveBeenCalledExactlyOnceWith("created-session");
});

test("embedded pickers scope both ARIA references and escape custom text while preserving defaults", async () => {
  const { controller } = embeddedProjectForm();
  await controller.openFolderPicker();
  const root = {
    innerHTML: "",
    querySelector: () => ({ addEventListener: vi.fn(), focus: vi.fn() }),
    querySelectorAll: () => [],
  };
  createProjectCreation({ root, actions: controller }).render(controller.snapshot().draft);
  expect(root.innerHTML).toContain("Choose a folder for this project's conversations.");
  expect(root.innerHTML).toContain('aria-controls="project-folder-picker"');
  createProjectCreation({
    root, actions: controller, idPrefix: 'chat-"2-', description: "<folder> & files",
  }).render(controller.snapshot().draft);
  expect(root.innerHTML).toContain("&lt;folder&gt; &amp; files");
  expect(root.innerHTML).toContain('aria-controls="chat-&quot;2-project-folder-picker"');
  expect(root.innerHTML).toContain('id="chat-&quot;2-project-folder-picker"');
  expect(root.innerHTML).toContain('aria-labelledby="chat-&quot;2-project-folder-heading"');
  expect(root.innerHTML).toContain('id="chat-&quot;2-project-folder-heading"');
});
