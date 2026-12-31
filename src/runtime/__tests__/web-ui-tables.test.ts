import { test, expect, vi } from "vitest";
import { createTableService } from "../../agent-database/service.js";
import { AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT } from "../../agent-database/index.js";
import type { DatabaseSnapshot } from "../../agent-database/contracts.js";
import { FakeElement } from "./support/fake-element.js";
// @ts-expect-error Browser-only module.
import { createTablesController } from "../../web-ui/app/controllers/tables-controller.js";
// @ts-expect-error Browser-only module.
import { createTablesWorkspace } from "../../web-ui/app/components/tables/workspace.js";
import { createTableRequests } from "../../web-ui/app/services/runtime-web-client/tables.js";

function fixture(limits = { notes: AGENT_NOTES_LIMIT, details: AGENT_NOTES_DETAILS_LIMIT }) {
  const document = {} as ConstructorParameters<typeof FakeElement>[1];
  document.createElement = tag => new FakeElement(tag, document);
  document.documentElement = document.createElement("html");
  document.body = document.createElement("body");
  const root = document.createElement("section");
  document.body.append(root);
  let saved: DatabaseSnapshot = { version: 1, tables: [], receipts: [] };
  const store = createTableService({
    read: () => Promise.resolve(structuredClone(saved)),
    transaction: async apply => {
      const working = structuredClone(saved);
      const result = apply(working);
      if (result.changed) saved = working;
      return result.result;
    },
  });
  const client = { supportsTables: () => true,
    queryTables: vi.fn(async (body: unknown) => {
      const page = await store.query(JSON.parse(JSON.stringify(body)));
      return "notes" in page ? { ...page, limits } : page;
    }),
    changeTables: vi.fn((body: unknown) => store.change(JSON.parse(JSON.stringify(body)))),
  };
  let sequence = 0;
  let view: ReturnType<typeof createTablesWorkspace>;
  let environment = "dev";
  const confirm = vi.fn(async () => true);
  const controller = createTablesController({
    client, getEnvironmentId: () => environment,
    render: (state: unknown, partial: boolean) => view.render(state, partial),
    confirm, newId: () => "unique-" + ++sequence,
  });
  view = createTablesWorkspace({ root, actions: controller });
  const element = (selector: string) => root.querySelector(selector)!;
  const click = (action: string) => element(`[data-do="${action}"]`).dispatch("click");
  const type = (selector: string, value: string) => {
    const field = element(selector);
    field.value = value;
    field.dispatch(field.tagName === "SELECT" ? "change" : "input");
  };
  const open = async () => {
    const result = await store.change({ kind: "create", name: "List", requestId: "first",
      columns: [{ name: "Title", type: "text" }], rows: [{ Title: "First" }] });
    await controller.setActive(true);
    await controller.navigate({ kind: "rows", tableId: result.tableId });
    return saved.tables[0]!;
  };
  return { controller, saved: () => saved, click, type, confirm, store, root, element, client, open,
    setEnvironment: (id: string) => { environment = id; return controller.environmentChanged(); } };
}

test("Tables creates initial rows, renders untrusted values literally, and edits only changed cells", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  f.click("structure");
  f.type('[data-field="name"]', 'Japan <img src="bad">');
  f.type('[data-column="0"]', "City");
  f.click("add");
  f.type('[data-column="1"]', "Paid");
  f.type('select[data-column="1"]', "boolean");
  f.click("add-row");
  f.type('[data-cell="new-0"]', "京都 </textarea><script>alert(1)</script>");
  f.type('[data-cell="new-1"]', "false");
  f.click("save");
  await vi.waitFor(() => expect(f.controller.snapshot().page?.rows).toHaveLength(1));
  const { id, columns, rows } = f.saved().tables[0]!;
  expect(f.root.querySelector("script")).toBeNull();
  expect(f.root.querySelector("img")).toBeNull();
  expect(rows[0]!.values[columns[1]!.id]).toBe(false);
  f.type(`[data-cell="${columns[0]!.id}"]`, "קיוטו");
  f.click("save");
  await vi.waitFor(() => expect(f.controller.isDirty()).toBe(false));
  expect(f.client.changeTables.mock.calls.at(-1)?.[0]).toMatchObject({ tableId: id,
    actions: [{ kind: "update", id: rows[0]!.id, revision: 1, values: { [columns[0]!.id]: "קיוטו" } }] });
  expect(f.saved().tables[0]!.rows[0]!.values[columns[1]!.id]).toBe(false);
});

test("A competing edit keeps the local draft, rejects stale writes and requires a deliberate discard", async () => {
  const f = fixture();
  const { id, columns, rows } = await f.open();
  const selector = `[data-cell="${columns[0]!.id}"]`;
  f.type(selector, "Draft");
  await f.store.change({ requestId: "concurrent", kind: "rows", tableId: id, schemaRevision: 1,
    actions: [{ kind: "update", id: rows[0]!.id, revision: 1, values: { [columns[0]!.id]: "Elsewhere" } }] });
  await f.controller.refreshIfIdle();
  await f.controller.save();
  expect(f.controller.snapshot().error).toMatch(/changed/i);
  expect(f.controller.isDirty()).toBe(true);
  expect(f.element(selector).outerHTML).toContain("Draft");
  f.confirm.mockResolvedValueOnce(false);
  await f.controller.navigate({ kind: "catalog" });
  expect(f.controller.isDirty()).toBe(true);
  await f.controller.navigate({ kind: "rows", tableId: id });
  expect(f.controller.isDirty()).toBe(false);
  expect(f.controller.snapshot().page.rows[0].values[columns[0]!.id]).toBe("Elsewhere");
});

test.each(["apply", "cancel"])("An expanded text edit survives a pending refresh until %s", async choice => {
  const f = fixture();
  const { id, rows, columns } = await f.open();
  const row = rows[0]!;
  const column = columns[0]!.id;
  const target = f.element("[data-cell]");
  Object.defineProperty(target, "isConnected", { get: () => f.root.contains(target) });
  await f.store.change({ requestId: "elsewhere", kind: "rows", tableId: id, schemaRevision: 1,
    actions: [{ kind: "update", id: row.id, revision: row.revision, values: { [column]: "Remote" } }] });

  // The request starts before the modal opens and settles while its draft is still in the dialog.
  const refresh = f.controller.refreshIfIdle();
  expect(refresh).toBeInstanceOf(Promise);
  f.click("expand");
  const dialog = f.element("dialog");
  dialog.querySelector("textarea")!.value = "Expanded draft";
  await refresh;
  expect(f.element("[data-cell]") === target).toBe(true);
  Object.assign(dialog, { returnValue: choice });
  dialog.dispatch("close");
  if (choice === "cancel") {
    expect(f.controller.isDirty()).toBe(false);
    await f.controller.refreshIfIdle();
    expect(f.controller.snapshot().page.rows[0].values[column]).toBe("Remote");
    return;
  }
  expect(target.value).toBe("Expanded draft");
  await f.controller.save();
  expect(f.client.changeTables.mock.calls[0]![0]).toMatchObject({
    actions: [{ kind: "update", id: row.id, revision: row.revision, values: { [column]: "Expanded draft" } }],
  });
  expect(f.controller.isDirty()).toBe(true);
  expect(f.controller.snapshot().error).toMatch(/changed/i);
  expect(f.saved().tables[0]!.rows[0]!.values[column]).toBe("Remote");
});

test("Initial column titles follow names and friendly type labels before saving", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  f.click("structure");
  f.click("add-row");
  expect(f.element('[data-heading="0"]').textContent).toContain("Column 1");
  f.type('[data-column="0"]', "Booked");
  expect(f.element('[data-heading="0"]').textContent).toContain("Booked");
  f.type('select[data-column="0"]', "boolean");
  expect(f.element('[data-heading="0"]').textContent).toContain("Yes / No");
});

test("Initial row errors resolve the column name to a draft cell and keep the message literal", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  f.click("structure");
  f.type('[data-field="name"]', "Expenses");
  f.type('[data-column="0"]', " Amount ");
  f.click("add-row");
  f.click("add-row");
  const second = '[data-record="unique-2"]';
  f.type(second, "Bad input");
  const message = "Amount <img src=x> is invalid.";
  f.client.changeTables.mockRejectedValueOnce({ status: 400, message, payload: { cell: { index: 1, column: "Amount" } } });
  await f.controller.save();
  const input = f.element(second);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(input.getAttribute("aria-describedby")).toBe("tables-cell-error");
  expect(input.ownerDocument.activeElement).toBe(input);
  expect(input.closest("td")?.querySelector(".tables-cell-error")?.textContent).toBe(message);
  expect(f.element('[role="alert"]').textContent).toBe(message);
  expect(f.root.querySelector("img")).toBeNull();
  expect(f.controller.snapshot().edits.added[1].values["new-0"]).toBe("Bad input");
  f.type(second, "Corrected");
  expect(f.root.querySelector(".tables-cell-error")).toBeNull();
  expect(input.hasAttribute("aria-invalid")).toBe(false);
});

test("Mixed row changes map batch errors to updated and inserted rows by identity", async () => {
  const f = fixture();
  const { columns, rows } = await f.open();
  const column = columns[0]!.id;
  f.controller.editCell(rows[0]!.id, column, "Changed");
  f.controller.addRow();
  const inserted = f.controller.snapshot().edits.added[0].id;
  f.controller.editCell(inserted, column, "New");
  for (const [index, expectedId] of [rows[0]!.id, inserted].entries()) {
    f.client.changeTables.mockRejectedValueOnce({ status: 400, message: "Invalid cell", cell: { index, column } });
    await f.controller.save();
    const bad = f.root.querySelectorAll('[aria-invalid="true"]');
    expect(bad.map(input => input.dataset.record)).toEqual([expectedId]);
    expect(f.controller.isDirty()).toBe(true);
  }
});

test("An unchanged settings draft must not rebound to a newer revision after leaving", async () => {
  const f = fixture();
  const table = await f.open();
  f.click("structure");
  expect(f.controller.isDirty()).toBe(false);
  f.controller.setActive(false);
  await f.store.change({ requestId: "rename", kind: "schema", tableId: table.id, expectedRevision: table.revision,
    name: "Changed elsewhere", description: "", columns: table.columns });
  await f.controller.setActive(true);
  expect(f.controller.snapshot().structure).toBeNull();
  f.click("structure");
  expect(f.controller.snapshot().structure.name).toBe("Changed elsewhere");
});

test("Global matching cells open the exact row, with a route back to the entire table", async () => {
  const f = fixture();
  const table = await f.open();
  await f.controller.navigate({ kind: "catalog", search: "First" });
  f.element(".tables-hit").dispatch("click");
  await vi.waitFor(() => expect(f.controller.snapshot().query).toEqual({
    kind: "rows", tableId: table.id, rowId: table.rows[0]!.id,
  }));
  f.click("clear-view");
  await vi.waitFor(() => expect(f.controller.snapshot().query).toEqual({ kind: "rows", tableId: table.id }));
});

test("A lost acknowledgement reuses the same request and inserts once, including across retries", async () => {
  const f = fixture();
  const { columns } = await f.open();
  f.controller.addRow();
  const id = f.controller.snapshot().edits.added[0].id;
  f.controller.editCell(id, columns[0]!.id, "Second");
  f.client.changeTables.mockImplementationOnce(async body => {
    await f.store.change(body);
    throw new Error("Connection interrupted");
  });
  await f.controller.save();
  expect(f.controller.snapshot().pending).toBeTruthy();
  await f.controller.save();
  expect(f.client.changeTables.mock.calls[0]![0]).toEqual(f.client.changeTables.mock.calls[1]![0]);
  expect(f.saved().tables[0]!.rows).toHaveLength(2);
  expect(f.controller.isDirty()).toBe(false);
});

test("Deleting a row and restoring it binds to its exact trash record", async () => {
  const f = fixture();
  const { rows } = await f.open();
  f.click("remove-row");
  await f.controller.save();
  expect(f.controller.snapshot().page.total).toBe(0);
  await f.controller.navigate({ kind: "trash" });
  f.click("restore");
  await vi.waitFor(() => expect(f.controller.snapshot().page?.items).toHaveLength(0));
  expect(f.client.changeTables.mock.calls.at(-1)![0]).toMatchObject({
    kind: "restore", target: "row", id: rows[0]!.id, deletedAt: expect.any(String),
  });
});

test("An old environment response cannot repopulate another environment’s screen", async () => {
  const f = fixture();
  type Response = Awaited<ReturnType<typeof f.client.queryTables>>;
  let resolve!: (response: Response) => void;
  f.client.queryTables.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  const pending = f.controller.setActive(true);
  await f.setEnvironment("other");
  const fresh = f.controller.snapshot().page;
  resolve({ items: [] });
  await pending;
  expect(f.controller.snapshot().page).toBe(fresh);
  expect(f.client.queryTables).toHaveBeenLastCalledWith({ kind: "catalog" }, "other");
});

test("Tables transport binds each operation to the selected environment and local backend", async () => {
  const requestApi = vi.fn();
  let backend = "runtime";
  const client = createTableRequests({ requestApi, getConfig: () => ({ backend }), getEnvironmentId: () => "dev 1" });
  client.queryTables({ kind: "catalog" });
  expect(requestApi).toHaveBeenCalledWith("/runtime/tables/query?environment=dev%201",
    { method: "POST", cache: "no-store", body: '{"kind":"catalog"}' });
  client.changeTables({ kind: "create" }, "another");
  expect(requestApi).toHaveBeenLastCalledWith("/runtime/tables/change?environment=another", expect.any(Object));
  backend = "external";
  expect(() => client.changeTables({})).toThrow(/local Runtime/);
});

test("Tables switches views once per request and keeps the active tab and draft after a cancelled discard", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  const notes = f.element('[data-do="notes"]');
  const trash = f.element('[data-do="trash"]');
  const catalog = f.element('[data-do="catalog"]');
  const panel = f.element('[role="tabpanel"]');
  expect(catalog.getAttribute("aria-selected")).toBe("true");
  f.click("notes");
  await vi.waitFor(() => expect(notes.getAttribute("aria-selected")).toBe("true"));
  expect(f.client.queryTables).toHaveBeenCalledTimes(2);
  expect(panel.getAttribute("aria-labelledby")).toBe(notes.getAttribute("id"));
  f.type("[data-notes]", "Unsaved");
  f.confirm.mockResolvedValueOnce(false);
  f.click("trash");
  await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledOnce());
  expect(notes.getAttribute("aria-selected")).toBe("true");
  expect(f.element("[data-notes]").value).toBe("Unsaved");
  expect(f.client.queryTables).toHaveBeenCalledTimes(2);
  f.click("trash");
  await vi.waitFor(() => expect(trash.getAttribute("aria-selected")).toBe("true"));
  expect(f.client.queryTables).toHaveBeenCalledTimes(3);
  expect(f.client.changeTables).not.toHaveBeenCalled();
  trash.focus();
  trash.listeners.get("keydown")![0]!({ key: "ArrowRight", preventDefault: vi.fn() });
  await vi.waitFor(() => expect(f.root.ownerDocument.activeElement).toBe(catalog));
  expect(panel.getAttribute("aria-labelledby")).toBe(catalog.getAttribute("id"));
  expect(f.client.queryTables).toHaveBeenCalledTimes(4);
});

test("Agent Notes pins a summary and details editor independent of an ordinary table with the same name", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  expect(f.element('[data-do="notes"]').textContent).toContain("System table");
  expect(f.client.queryTables).toHaveBeenCalledExactlyOnceWith({ kind: "catalog" }, "dev");
  await f.store.change({ kind: "create", name: "Agent Notes", requestId: "regular",
    columns: [{ name: "Text", type: "text" }], rows: [{ Text: "Unrelated" }] });
  await f.controller.refreshIfIdle();
  expect(f.element('[data-do="open"]').textContent).toContain("Agent Notes");
  f.click("notes");
  await vi.waitFor(() => expect(f.controller.snapshot().query.kind).toBe("notes"));
  expect(f.client.queryTables).toHaveBeenLastCalledWith({ kind: "notes" }, "dev");
  expect(f.root.querySelectorAll("textarea").map(field => field.dataset.notes)).toEqual(["notes", "details"]);
  expect(f.element('[data-notes="notes"]').value).toBe("");
  expect(f.element('[data-notes="details"]').value).toBe("");
  for (const action of ["structure", "delete-table", "add-row", "remove-row"]) {
    expect(f.root.querySelector(`[data-do="${action}"]`)).toBeNull();
  }
  const notes = "\nשלום </textarea><script>bad</script>";
  f.type("[data-notes]", notes);
  f.click("save");
  await vi.waitFor(() => expect(f.controller.snapshot().page?.revision).toBe(1));
  expect(f.root.querySelector("script")).toBeNull();
  expect(f.element("[data-notes]").value).toBe(notes);
  expect(f.client.changeTables).toHaveBeenCalledWith({ kind: "notes", requestId: "unique-1", notes, expectedRevision: 0 }, "dev");
  f.type("[data-notes]", "");
  await f.controller.save();
  expect(await f.store.query({ kind: "notes" })).toMatchObject({ notes: "", revision: 2 });
  expect(Object.values(f.saved().tables[0]!.rows[0]!.values)).toEqual(["Unrelated"]);
});

test("Agent Notes submits both fields atomically or only edited fields, including explicit clearing", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  await f.controller.navigate({ kind: "notes" });
  const summary = '[data-notes="notes"]';
  const detail = '[data-notes="details"]';
  const details = "שלום\n</textarea><img src=x>";
  f.type(summary, "Short");
  f.type(detail, details);
  await f.controller.save();
  expect(f.client.changeTables).toHaveBeenLastCalledWith({
    kind: "notes", requestId: "unique-1", notes: "Short", details, expectedRevision: 0,
  }, "dev");
  expect(f.element(detail).value).toBe(details);
  expect(f.root.querySelector("img")).toBeNull();
  f.type(summary, "Revised");
  f.type(detail, "Transient");
  f.type(detail, details);
  await f.controller.save();
  expect(f.client.changeTables).toHaveBeenLastCalledWith({
    kind: "notes", requestId: "unique-2", notes: "Revised", expectedRevision: 1,
  }, "dev");
  expect(f.element(detail).value).toBe(details);
  f.type(detail, "");
  await f.controller.save();
  expect(f.client.changeTables).toHaveBeenLastCalledWith({
    kind: "notes", requestId: "unique-3", details: "", expectedRevision: 2,
  }, "dev");
  expect(f.controller.snapshot().page).toMatchObject({ notes: "Revised", details: "", revision: 3 });
  f.type(detail, "Unsaved");
  f.type(detail, "");
  expect(f.controller.isDirty()).toBe(false);
  await f.controller.save();
  expect(f.client.changeTables).toHaveBeenCalledTimes(3);
});

test("Agent Notes uses the server's per-field limits for counters and submission", async () => {
  const f = fixture({ notes: 2, details: 4 });
  await f.controller.setActive(true);
  await f.controller.navigate({ kind: "notes" });
  f.type('[data-notes="notes"]', "🌱🌱🌱");
  expect(f.element('[data-notes-count="notes"]').textContent).toContain("3 / 2");
  await f.controller.save();
  f.type('[data-notes="notes"]', "🌱🌱");
  f.type('[data-notes="details"]', "12345");
  expect(f.element('[data-notes-count="details"]').textContent).toContain("5 / 4");
  await f.controller.save();
  expect(f.client.changeTables).not.toHaveBeenCalled();
  f.type('[data-notes="details"]', "1234");
  await f.controller.save();
  expect(f.client.changeTables).toHaveBeenCalledTimes(1);
});

test("Agent Notes reports invalid field limits without opening an unbounded editor", async () => {
  const f = fixture({ notes: 2, details: 0 });
  await f.controller.setActive(true);
  await f.controller.navigate({ kind: "notes" });
  expect(f.controller.snapshot().error).toContain("limits are unavailable");
  expect(f.root.querySelector("[data-notes]")).toBeNull();
  expect(f.client.changeTables).not.toHaveBeenCalled();
});

test("Agent Notes counts Unicode characters, preserves over-limit drafts and retries unconfirmed submissions exactly", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  await f.controller.navigate({ kind: "notes" });
  const exact = "🌱".repeat(AGENT_NOTES_LIMIT);
  const details = "🍃".repeat(AGENT_NOTES_DETAILS_LIMIT);
  const input = f.element("[data-notes]");
  const detail = '[data-notes="details"]';
  f.type("[data-notes]", exact + "x");
  expect(f.element('[data-do="save"]').disabled).toBe(true);
  expect(f.element("[data-notes-count]").textContent).toContain("801 / 800");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  await f.controller.save();
  expect(input.value).toBe(exact + "x");
  expect(f.client.changeTables).not.toHaveBeenCalled();
  f.type(detail, details + "y");
  f.type("[data-notes]", exact);
  expect(f.element("[data-notes]")).toBe(input);
  expect(input.getAttribute("aria-invalid")).toBe("false");
  expect(f.element('[data-do="save"]').disabled).toBe(true);
  expect(f.element('[data-notes-count="details"]').textContent).toContain("8,001 / 8,000");
  expect(f.element(detail).getAttribute("aria-invalid")).toBe("true");
  await f.controller.save();
  expect(f.client.changeTables).not.toHaveBeenCalled();
  f.type(detail, details);
  expect(f.element('[data-do="save"]').disabled).toBe(false);
  f.client.changeTables.mockImplementationOnce(async body => {
    await f.store.change(body);
    throw new Error("Connection interrupted");
  });
  await f.controller.save();
  expect(f.controller.snapshot().pending).toBeTruthy();
  await f.controller.save();
  expect(f.client.changeTables.mock.calls[0]).toEqual(f.client.changeTables.mock.calls[1]);
  expect(f.controller.snapshot().page).toMatchObject({ notes: exact, details, revision: 1 });
  expect(f.controller.isDirty()).toBe(false);
});

test("Agent Notes rejects stale writes after a concurrent refresh and keeps the draft until discarded", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  await f.controller.navigate({ kind: "notes" });
  await f.store.change({ kind: "notes", requestId: "remote", details: "New", expectedRevision: 0 });
  const refresh = f.controller.refreshIfIdle();
  f.type("[data-notes]", "Draft");
  await refresh;
  await f.controller.save();
  expect(f.controller.snapshot().error).toMatch(/changed/i);
  expect(f.controller.isDirty()).toBe(true);
  expect(f.element("[data-notes]").value).toBe("Draft");
  f.confirm.mockResolvedValueOnce(false);
  await f.controller.navigate({ kind: "catalog" });
  expect(f.element("[data-notes]").value).toBe("Draft");
  await f.controller.navigate({ kind: "notes" });
  expect(f.element("[data-notes]").value).toBe("");
  expect(f.element('[data-notes="details"]').value).toBe("New");
  expect(f.controller.isDirty()).toBe(false);
});

test("Agent Notes drops previous environment content and ignores its late refresh", async () => {
  const f = fixture();
  await f.store.change({ kind: "notes", requestId: "saved", notes: "Private", details: "Old", expectedRevision: 0 });
  await f.controller.setActive(true);
  await f.controller.navigate({ kind: "notes" });
  expect(f.element("[data-notes]").value).toBe("Private");
  expect(f.element('[data-notes="details"]').value).toBe("Old");
  const refresh = f.controller.refreshIfIdle();
  await f.setEnvironment("other");
  await refresh;
  expect(f.root.querySelector("[data-notes]")).toBeNull();
  expect(f.controller.snapshot().notesEditor).toBeUndefined();
  expect(f.client.queryTables).toHaveBeenLastCalledWith({ kind: "catalog" }, "other");
});
