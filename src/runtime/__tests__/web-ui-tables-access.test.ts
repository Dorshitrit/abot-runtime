import { setImmediate as settle } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT } from "../../agent-database/index.js";
import { FakeElement } from "./support/fake-element.js";
import { createTableRequests, type TableRequests } from "../../web-ui/app/services/runtime-web-client/tables.js";
// @ts-expect-error Browser-only module.
import { createTablesFeature } from "../../web-ui/app/tables-feature.js";
// @ts-expect-error Browser-only module.
import { createOnboardingWorkspaceAccess } from "../../web-ui/app/components/onboarding-workspace-access.js";

type Access = Awaited<ReturnType<TableRequests["getTableAccess"]>>;
function deferredAccess() {
  let resolve!: (value: Access) => void;
  const request = new Promise<Access>(done => { resolve = done; });
  return { request, resolve };
}

function fixture() {
  const document = {} as ConstructorParameters<typeof FakeElement>[1];
  document.createElement = tag => {
    const node = new FakeElement(tag, document);
    if (tag === "button") Object.defineProperty(node, "type", { writable: true });
    return node;
  };
  document.body = document.createElement("body");
  const app = document.body;
  const home = document.createElement("div");
  home.innerHTML = "<div data-dashboard-tables hidden></div>";
  const tip = home.querySelector("[data-dashboard-tables]")!;
  const environmentSelect = document.createElement("select");
  environmentSelect.value = "dev";
  const client = {
    supportsTables: () => true,
    getTableAccess: vi.fn<TableRequests["getTableAccess"]>().mockResolvedValue({ enabled: false, revision: 0 }),
    setTableAccess: vi.fn<TableRequests["setTableAccess"]>(),
    queryTables: vi.fn(async ({ kind }: { kind: string }) => kind === "notes"
      ? { notes: "Private summary", details: "Private details", revision: 4,
        limits: { notes: AGENT_NOTES_LIMIT, details: AGENT_NOTES_DETAILS_LIMIT } } : { tables: [], matches: [] }),
    changeTables: vi.fn(),
  };
  let workspace = "home";
  let notify!: (destination: string) => void;
  const after = vi.fn<(button: FakeElement) => void>();
  const shell = {
    activeWorkspace: () => workspace,
    isWorkspaceAvailable: () => true,
    addWorkspaceGuard: vi.fn(),
    subscribeWorkspaceChange: (listener: typeof notify) => { notify = listener; },
    subscribeRuntimeAvailabilityChange: vi.fn(),
    activateWorkspace: vi.fn(async (destination: string) => {
      workspace = destination;
      const panel = app.querySelector(".tables-panel")!;
      panel.hidden = panel.inert = destination !== "tables";
      notify(destination);
      return true;
    }),
  };
  const setInterval = vi.fn<(refresh: () => void) => number>().mockReturnValue(1);
  const feature = createTablesFeature({
    dom: { app, homeDashboardRoot: home, environmentSelect, skillsWorkspaceButton: { after } },
    client, shell, getEnvironmentId: () => environmentSelect.value,
    documentRoot: Object.assign(document, { addEventListener: vi.fn() }),
    viewport: { addEventListener: vi.fn(), setInterval, clearInterval: vi.fn() },
  });
  feature.bind();
  const toggle = app.querySelector('[role="switch"]') as FakeElement & { checked: boolean };
  const homeToggle = tip.querySelector('[role="switch"]') as FakeElement & { checked: boolean };
  function change(enabled: boolean, control = toggle) {
    control.checked = enabled;
    control.dispatch("change");
  }
  function select(environment: string) {
    environmentSelect.value = environment;
    environmentSelect.dispatch("change");
  }
  return { feature, app, client, shell, toggle, homeToggle, change, tip, select, setInterval, button: after.mock.calls[0][0] };
}

async function homeFixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture();
  f.feature.refreshAvailability();
  await settle();
  return f;
}

test("Tables refresh cannot enable navigation or suggest access on Home before initial setup", async () => {
  const { button, client, feature, shell, tip } = fixture();
  const navigation = createOnboardingWorkspaceAccess({
    dom: { tablesWorkspaceButton: button }, backendAllows: client.supportsTables,
  });
  shell.isWorkspaceAvailable = navigation.isAvailable;
  for (const status of ["loading", "setup_required", "checking"]) {
    navigation.update({ status });
    feature.refreshAvailability();
    await settle();
    expect(button.disabled).toBe(true);
    expect(tip.hidden).toBe(true);
    expect(client.getTableAccess).not.toHaveBeenCalled();
    expect(client.queryTables).not.toHaveBeenCalled();
  }
  navigation.update({ status: "ready" });
  feature.refreshAvailability();
  await settle();
  expect(button.disabled).toBe(false);
  expect(tip.hidden).toBe(false);
  expect(client.getTableAccess).toHaveBeenCalledExactlyOnceWith("dev");
});

test("Home confirms access for five seconds after the save, including across a refresh", async () => {
  const { client, toggle, homeToggle, change, feature, tip } = await homeFixture();
  const pending = deferredAccess();
  client.setTableAccess.mockReturnValueOnce(pending.request);
  const trigger = tip.querySelector("[data-tables-trigger]")!;
  trigger.dispatch("click");
  change(true, homeToggle);
  expect(trigger.textContent).toContain("Saving");
  expect(homeToggle.disabled).toBe(true);
  expect(toggle.disabled).toBe(true);
  expect(tip.textContent).toContain("Saving");
  vi.advanceTimersByTime(6000);
  expect(tip.hidden).toBe(false);
  const enabled = { enabled: true, revision: 1 };
  pending.resolve(enabled);
  await settle();
  expect(client.setTableAccess).toHaveBeenCalledExactlyOnceWith(true, 0, "dev");
  expect(homeToggle.checked).toBe(true);
  expect(toggle.checked).toBe(true);
  expect(tip.textContent).toContain("Enabled");
  expect(trigger.textContent).toContain("Enabled");
  vi.advanceTimersByTime(3000);
  client.getTableAccess.mockResolvedValue(enabled);
  feature.refreshAvailability();
  await settle();
  vi.advanceTimersByTime(1999);
  expect(tip.hidden).toBe(false);
  vi.advanceTimersByTime(1);
  expect(tip.hidden).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.checked).toBe(true);
});

test("turning access back off on Home cancels dismissal and keeps both controls in sync", async () => {
  const { client, toggle, homeToggle, change, tip } = await homeFixture();
  client.setTableAccess.mockResolvedValueOnce({ enabled: true, revision: 1 })
    .mockResolvedValueOnce({ enabled: false, revision: 2 });
  change(true, homeToggle);
  await settle();
  vi.advanceTimersByTime(2000);
  change(false, homeToggle);
  await settle();
  expect(client.setTableAccess).toHaveBeenLastCalledWith(false, 1, "dev");
  vi.advanceTimersByTime(5000);
  expect(tip.hidden).toBe(false);
  expect(homeToggle.checked).toBe(false);
  expect(toggle.checked).toBe(false);
  expect(tip.textContent).not.toContain("Enabled");
});

test("a Home confirmation cannot hide another environment's row", async () => {
  const { client, homeToggle, change, select, tip } = await homeFixture();
  client.setTableAccess.mockResolvedValueOnce({ enabled: true, revision: 1 });
  change(true, homeToggle);
  await settle();
  select("prod");
  await settle();
  vi.advanceTimersByTime(5000);
  expect(tip.hidden).toBe(false);
  expect(homeToggle.checked).toBe(false);
  expect(tip.textContent).not.toContain("Enabled");
});

test("Home keeps an uncertain change visible without retrying or claiming success", async () => {
  const { client, homeToggle, change, tip } = await homeFixture();
  client.setTableAccess.mockRejectedValueOnce(new Error("offline"));
  client.getTableAccess.mockRejectedValueOnce(new Error("still offline"));
  change(true, homeToggle);
  await settle();
  vi.advanceTimersByTime(5000);
  expect(tip.hidden).toBe(false);
  expect(tip.textContent).toContain("Couldn’t verify");
  expect(tip.querySelector("[data-tables-trigger]")!.textContent).toContain("Check access");
  expect(homeToggle.disabled).toBe(true);
  expect(homeToggle.parentElement!.hidden).toBe(true);
  expect(client.setTableAccess).toHaveBeenCalledTimes(1);
});

test("Home hides an uncertain switch after an interrupted disable and keeps Open Tables available for recovery", async () => {
  const { client, toggle, homeToggle, change, tip, shell } = await homeFixture();
  const enabled = { enabled: true, revision: 1 };
  client.setTableAccess.mockResolvedValueOnce(enabled).mockRejectedValueOnce(new Error("offline"));
  change(true, homeToggle);
  await settle();
  expect(homeToggle.checked).toBe(true);
  client.getTableAccess.mockRejectedValueOnce(new Error("still offline")).mockResolvedValueOnce(enabled);
  change(false, homeToggle);
  await settle();
  vi.advanceTimersByTime(5000);
  expect(tip.hidden).toBe(false);
  expect(tip.textContent).toContain("Couldn’t verify");
  expect(homeToggle.parentElement!.hidden).toBe(true);
  expect(toggle.parentElement!.hidden).toBe(true);
  const open = tip.querySelector("[data-tables-open]")!;
  expect(open.isBlocked()).toBe(false);
  open.dispatch("click");
  await settle();
  expect(shell.activeWorkspace()).toBe("tables");
  expect(toggle.parentElement!.hidden).toBe(false);
  expect(toggle.checked).toBe(true);
  expect(homeToggle.checked).toBe(true);
  expect(client.setTableAccess).toHaveBeenCalledTimes(2);
});

test("access disclosure and switch focus stay independent of table polling", async () => {
  const { feature, app, toggle, tip, client, setInterval } = fixture();
  feature.refreshAvailability();
  await settle();
  tip.querySelector("[data-tables-open]")!.dispatch("click");
  await settle();
  const access = app.querySelector("[data-tables-access]")!;
  const details = access.querySelector("details")!;
  expect(access.querySelector('[id="tablesAccessWarning"]')!.textContent).toMatch(/without approval.*cloud models/);
  expect(details.querySelector("input")).toBeNull();
  expect(toggle.getAttribute("aria-describedby")).toBe("tablesAccessHelp");
  expect(access.ownerDocument.activeElement).toBe(access.querySelector("h3"));
  expect(client.queryTables).toHaveBeenCalledOnce();
  details.setAttribute("open", "");
  toggle.focus();
  setInterval.mock.calls[0]![0]();
  await settle();
  expect(client.queryTables).toHaveBeenCalledTimes(2);
  expect(client.setTableAccess).not.toHaveBeenCalled();
});

test("Agent Notes stays editable with agent access disabled and Home never receives its contents", async () => {
  const { feature, client, tip, app, toggle } = fixture();
  feature.refreshAvailability();
  await settle();
  expect(client.queryTables).not.toHaveBeenCalled();
  tip.querySelector("[data-tables-open]")!.dispatch("click");
  await settle();
  expect(toggle.checked).toBe(false);
  app.querySelector('[data-do="notes"]')!.dispatch("click");
  await settle();
  for (const [key, previous] of [["notes", "Private summary"], ["details", "Private details"]] as const) {
    const input = app.querySelector(`[data-notes="${key}"]`)!;
    expect(input.value).toBe(previous);
    input.value = key + " edited";
    input.dispatch("input");
  }
  client.changeTables.mockResolvedValueOnce({ changed: 1, revision: 5 });
  app.querySelector('[data-do="save"]')!.dispatch("click");
  await settle();
  expect(client.changeTables).toHaveBeenCalledWith(expect.objectContaining({
    kind: "notes", notes: "notes edited", details: "details edited", expectedRevision: 4,
  }), "dev");
  expect(client.setTableAccess).not.toHaveBeenCalled();
  expect(tip.textContent).not.toMatch(/Private|edited/);
  expect(tip.querySelector("textarea")).toBeNull();
});

test("Open Tables grants nothing and the Tables switch preserves a draft", async () => {
  const { feature, client, shell, tip, app, toggle, change } = fixture();
  feature.refreshAvailability();
  expect(tip.hidden).toBe(true);
  await settle();
  expect(tip.hidden).toBe(false);
  expect(tip.querySelector('[role="switch"]')!.disabled).toBe(false);
  expect(tip.textContent).toMatch(/without approval.*cloud models.*Agent Notes summary.*automatically.*details on demand/);
  const trigger = tip.querySelector("[data-tables-trigger]")!;
  expect(trigger.textContent).toContain("Access off");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  trigger.dispatch("click");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(client.setTableAccess).not.toHaveBeenCalled();
  expect(tip.querySelector("p")!.textContent).toContain("without approval");
  expect(tip.querySelector("p")!.textContent).toContain("Agent Notes may go to cloud models");
  expect(tip.querySelector("details")!.hasAttribute("open")).toBe(false);
  expect(tip.querySelector("details")!.querySelector("input")).toBeNull();
  expect(tip.textContent).toContain("Off blocks access to Tables and Agent Notes for all models in this environment");
  expect(tip.textContent).toContain("read, create, edit, delete and restore lists and tables without approval");
  expect(tip.textContent).toContain("Execution Agent models have access unless disabled in Models");
  expect(tip.textContent).toContain("Supervisor Agent models require Tables access in Models");
  expect(tip.textContent).toMatch(/first decision.*whether active tables exist.*whether Agent Notes contain text/);
  expect(tip.textContent).toContain("Neither the Supervisor Agent nor its workers can read or edit Agent Notes");
  expect(tip.querySelector("[data-tables-open]")!.textContent).toBe("Open Tables");
  tip.querySelector("[data-tables-open]")!.dispatch("click");
  await settle();
  expect(shell.activeWorkspace()).toBe("tables");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(client.setTableAccess).not.toHaveBeenCalled();
  expect(toggle.checked).toBe(false);
  expect(app.querySelector('[aria-labelledby="tablesAccessTitle"]')!.textContent).toContain(tip.querySelector('[id="homeTablesHelp"]')!.textContent);
  app.querySelector('[data-do="structure"]')!.dispatch("click");
  const draft = app.querySelector('[data-field="name"]')!;
  draft.value = "Unsaved";
  draft.dispatch("input");
  const pending = deferredAccess();
  client.setTableAccess.mockReturnValueOnce(pending.request);
  change(true);
  expect(toggle.disabled).toBe(true);
  toggle.dispatch("change");
  expect(client.setTableAccess).toHaveBeenCalledExactlyOnceWith(true, 0, "dev");
  pending.resolve({ enabled: true, revision: 1 });
  await settle();
  expect(toggle.checked).toBe(true);
  expect(tip.hidden).toBe(true);
  expect(app.querySelector('[data-field="name"]')).toBe(draft);
  expect(draft.value).toBe("Unsaved");
  expect(client.changeTables).not.toHaveBeenCalled();
  client.setTableAccess.mockResolvedValueOnce({ enabled: false, revision: 2 });
  change(false);
  await settle();
  expect(client.setTableAccess).toHaveBeenLastCalledWith(false, 1, "dev");
  expect(tip.hidden).toBe(false);
});

test("Late reads and writes cannot cross environments, even when returning before a save settles", async () => {
  const { client, shell, toggle, change, select, tip } = fixture();
  const old = deferredAccess();
  client.getTableAccess.mockReturnValueOnce(old.request);
  await shell.activateWorkspace("tables");
  select("prod");
  await settle();
  old.resolve({ enabled: true, revision: 11 });
  await settle();
  expect(toggle.checked).toBe(false);
  const pending = deferredAccess();
  client.setTableAccess.mockReturnValueOnce(pending.request);
  change(true);
  expect(client.setTableAccess).toHaveBeenCalledWith(true, 0, "prod");
  select("dev");
  await settle();
  expect(toggle.disabled).toBe(false);
  expect(tip.hidden).toBe(false);
  select("prod");
  expect(toggle.disabled).toBe(true);
  expect(tip.hidden).toBe(true);
  client.getTableAccess.mockResolvedValueOnce({ enabled: true, revision: 1 });
  pending.resolve({ enabled: true, revision: 1 });
  await settle();
  expect(client.getTableAccess).toHaveBeenLastCalledWith("prod");
  expect(toggle.checked).toBe(true);
  expect(toggle.disabled).toBe(false);
  expect(tip.hidden).toBe(true);
});

test("Access failures leave human editing available and conflicts reload without retrying the mutation", async () => {
  const { app, client, shell, toggle, change, tip } = fixture();
  client.getTableAccess.mockRejectedValueOnce(new Error("offline"));
  await shell.activateWorkspace("tables");
  await settle();
  expect(toggle.disabled).toBe(true);
  expect(tip.hidden).toBe(true);
  expect(app.querySelector('[data-do="structure"]')!.isBlocked()).toBe(false);
  app.querySelector("[data-access-retry]")!.dispatch("click");
  await settle();
  expect(toggle.disabled).toBe(false);
  client.setTableAccess.mockRejectedValueOnce({ status: 409 });
  client.getTableAccess.mockResolvedValueOnce({ enabled: true, revision: 5 });
  change(true);
  await settle();
  expect(client.setTableAccess).toHaveBeenCalledTimes(1);
  expect(toggle.checked).toBe(true);
  expect(app.querySelector("[data-access-notice]")!.textContent).toMatch(/changed elsewhere/);
});

test("An uncertain save and an invalid read never show an unverified state or issue a second write", async () => {
  const { app, client, shell, toggle, change, tip } = fixture();
  client.getTableAccess.mockResolvedValueOnce({ enabled: true, revision: 2 });
  await shell.activateWorkspace("tables");
  await settle();
  expect(toggle.checked).toBe(true);
  client.setTableAccess.mockRejectedValueOnce(new Error("offline"));
  client.getTableAccess.mockResolvedValueOnce({ enabled: false, revision: -1 });
  change(false);
  await settle();
  expect(toggle.isBlocked()).toBe(true);
  expect(toggle.parentElement!.hidden).toBe(true);
  expect(tip.hidden).toBe(true);
  expect(app.querySelector("[data-access-notice]")!.textContent).toMatch(/verify agent access/);
  client.getTableAccess.mockResolvedValueOnce({ enabled: false, revision: 3 });
  app.querySelector("[data-access-retry]")!.dispatch("click");
  await settle();
  expect(client.setTableAccess).toHaveBeenCalledExactlyOnceWith(false, 2, "dev");
  expect(toggle.isBlocked()).toBe(false);
  expect(toggle.checked).toBe(false);
  expect(tip.hidden).toBe(false);
});

test("Table access uses the selected environment, independent of model and human CRUD", async () => {
  const requestApi = vi.fn();
  const client = createTableRequests({ requestApi, getConfig: () => ({ backend: "runtime" }), getEnvironmentId: () => "dev 1" });
  await client.getTableAccess();
  expect(requestApi).toHaveBeenCalledWith("/runtime/tables/access?environment=dev%201",
    { method: "POST", cache: "no-store", body: "{}" });
  await client.setTableAccess(false, 4, "prod");
  expect(requestApi).toHaveBeenLastCalledWith("/runtime/tables/access?environment=prod",
    { method: "POST", cache: "no-store", body: '{"enabled":false,"expectedRevision":4}' });
});
