import { expect, test, vi } from "vitest";
import { projectToolActivityEvent } from "../../web-ui/app/lib/tool-activity-event.js";
// @ts-expect-error Browser-only component has no declaration surface.
import { appendScheduleCards } from "../../web-ui/app/components/schedules/creation-card.js";
// @ts-expect-error Browser-only controller has no declaration surface.
import { createSchedulesController } from "../../web-ui/app/controllers/schedules-controller.js";
import { createComposerContextDom } from "./support/composer-context-window-dom.js";

const message = { requestId: "request", role: "assistant", text: "Done" };
const meta = {
  scheduleAction: "create",
  scheduleCreatedJobId: "job-one",
  scheduleTitle: "חדשות הבוקר",
  scheduleKind: "daily",
  scheduleNextRunAt: "2026-12-19T06:30:00.000Z",
  scheduleTimeZone: "Asia/Jerusalem",
  scheduleToolPermissionMode: "ask",
};

function activity(fields = {}, input = {}, requestId = message.requestId) {
  const toolActivity = projectToolActivityEvent({
    name: "tool.completed", tool: "schedules", ok: true,
    meta: { ...meta, ...fields }, ...input,
  });
  return { requestId, toolActivity };
}

function render(events: unknown[], overrides = {}, available = true) {
  const dom = createComposerContextDom();
  const onOpen = vi.fn();
  const onEdit = vi.fn();
  const canOpen = vi.fn(() => available);
  appendScheduleCards({ ...dom, message: { ...message, ...overrides }, events, onOpen, onEdit, canOpen });
  return { ...dom, onOpen, onEdit, canOpen };
}

test.each([
  ["ask", "Ask", "approval"],
  ["full_access", "Full", "while you’re away"],
  ["full_plus", "Full+", "system commands and change files without asking"],
])("renders the committed %s permission and links to the exact Job", (mode, label, text) => {
  const event = activity({ scheduleToolPermissionMode: mode });
  const f = render([event, JSON.parse(JSON.stringify(event)), activity({}, {}, "earlier")]);
  expect(f.container.children).toHaveLength(1);
  const card = f.container.children[0]!;
  expect(card.dataset).toEqual({ jobId: "job-one", access: mode });
  expect(card.getAttribute("aria-label")).toContain(meta.scheduleTitle);
  expect(card.children).toHaveLength(2);
  const heading = card.querySelector(".schedule-receipt-heading")!;
  const access = card.querySelector(".schedule-receipt-access")!;
  expect(heading.querySelector(".schedule-receipt-title")!.textContent).toBe(meta.scheduleTitle);
  const timing = heading.querySelector(".schedule-receipt-time")!;
  expect(timing.textContent).toContain("Daily · " + meta.scheduleTimeZone);
  expect(timing.querySelector(".schedule-receipt-first-run")!.textContent).toMatch(/^First run .+/);
  expect(access.textContent).toContain("Permissions at creation " + label);
  expect(access.querySelector(".schedule-receipt-mode")!.textContent).toBe(label);
  expect(access.querySelector(".schedule-receipt-explanation")!.textContent).toContain(text);
  heading.querySelector(".schedule-view-button")!.dispatch("click");
  access.querySelector(".schedule-permissions-button")!.dispatch("click");
  expect(f.onOpen).toHaveBeenCalledWith("job-one");
  expect(f.onEdit).toHaveBeenCalledWith("job-one");
});

test("keeps the title and action together even without timing metadata", () => {
  const f = render([activity({ scheduleKind: undefined, scheduleNextRunAt: undefined })]);
  const heading = f.container.querySelector(".schedule-receipt-heading")!;
  expect(heading.querySelector(".schedule-receipt-time")).toBeNull();
  const view = heading.querySelector(".schedule-view-button")!;
  expect(view.getAttribute("aria-label")).toContain(meta.scheduleTitle);
  view.dispatch("click");
  expect(f.onOpen).toHaveBeenCalledWith("job-one");
});

test("separates multiple committed schedules and never follows a disabled link", () => {
  const f = render([activity(), activity({ scheduleCreatedJobId: "second" })], {}, false);
  expect(f.container.children.map((node) => node.dataset.jobId)).toEqual(["job-one", "second"]);
  const edit = f.container.querySelector(".schedule-permissions-button")!;
  expect(edit.disabled).toBe(true);
  edit.dispatch("click");
  expect(f.onEdit).not.toHaveBeenCalled();
});

test("does not infer success from text, input IDs, unrelated operations, failures or other requests", () => {
  const events = [
    activity({}, {}, "different"),
    activity({ scheduleAction: "update" }),
    activity({ scheduleCreatedJobId: undefined, scheduleJobId: "job-one" }),
    activity({ scheduleCreatedJobIdTruncated: true }),
    activity({ scheduleCreatedJobId: "../other" }),
    activity({ scheduleToolPermissionMode: "constructor" }),
    activity({}, { ok: false }),
    activity({}, { name: "tool.started" }),
    activity({}, { name: "tool.approval.granted" }),
    activity({}, { tool: "another" }),
  ];
  expect(render(events, { text: JSON.stringify(meta) }).container.children).toHaveLength(0);
  expect(render([activity()], { streaming: true }).container.children).toHaveLength(0);
  expect(render([activity()], { role: "user" }).container.children).toHaveLength(0);
});

function controllerFor(loadJobs: () => Promise<unknown>) {
  const client = {
    listSchedules: loadJobs,
    listScheduleRuns: async () => ({ runs: [] }),
    listSessions: async () => ({ sessions: [] }),
    listModels: async () => ({ profiles: [] }),
    updateSchedule: vi.fn(),
  };
  const controller = createSchedulesController({ client, getEnvironmentId: () => "dev", render: vi.fn() });
  return { client, controller };
}

test("the shortcut opens the latest task for explicit editing without changing it", async () => {
  const job = { id: "job-one", state: "active", revision: 3, toolPermissionMode: "full_plus" };
  const { controller, client } = controllerFor(async () => ({ jobs: [job] }));
  await controller.openJob(job.id);
  expect(controller.snapshot().editor).toBeNull();
  await controller.openJob(job.id, { editPermissions: true });
  expect(controller.snapshot().editor).toMatchObject({ job, focusPermissions: true });
  expect(client.updateSchedule).not.toHaveBeenCalled();
});

test("a missing, cancelled or stale target cannot open an editor for another job", async () => {
  const jobs = [{ id: "other", state: "active" }, { id: "cancelled", state: "cancelled" }];
  const { controller } = controllerFor(async () => ({ jobs }));
  for (const id of ["cancelled", "removed"]) {
    await controller.openJob(id, { editPermissions: true });
    expect(controller.snapshot().editor).toBeNull();
  }
  const stale = controller.openJob("other", { editPermissions: true });
  await controller.openJob("cancelled");
  await stale;
  expect(controller.snapshot()).toMatchObject({ selectedId: "cancelled", editor: null });
});
