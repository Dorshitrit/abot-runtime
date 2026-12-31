import { expect, test, vi } from "vitest";
import { createTableService } from "../../agent-database/service.js";
import { AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT, type AgentNotes } from "../../agent-database/index.js";
import type { DatabaseSnapshot } from "../../agent-database/contracts.js";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
// @ts-expect-error Browser-only module.
import { createTablesController } from "../../web-ui/app/controllers/tables-controller.js";
// @ts-expect-error Browser-only module.
import { createTablesWorkspace } from "../../web-ui/app/components/tables/workspace.js";

const enabledProfile = { id: "local-1", label: 'Gemma <img src="private">' };
const options = { serverTimeZone: "UTC", supervisors: [enabledProfile] };
const noteLimits = { notes: AGENT_NOTES_LIMIT, details: AGENT_NOTES_DETAILS_LIMIT };

function fixture(initial?: Partial<AgentNotes>) {
  let database: DatabaseSnapshot = {
    version: 1, tables: [], receipts: [],
    agentNotes: { revision: 2, notes: "Original", details: "Private", ...initial,
      updatedBy: "user", updatedAt: "2026-01-01T00:00:00.000Z" },
  };
  const store = createTableService({
    read: async () => structuredClone(database),
    transaction: async apply => {
      const draft = structuredClone(database);
      const result = apply(draft);
      if (result.changed) database = draft;
      return result.result;
    },
  });
  const document = {} as FakeDocument;
  document.createElement = tag => new FakeElement(tag, document);
  document.body = document.createElement("body");
  document.documentElement = document.createElement("html");
  const root = document.createElement("div");
  const readOptions = vi.fn(async (_environment: string) => options);
  const client = {
    supportsTables: () => true,
    queryTables: async (input: { kind: string }, environment: string) => {
      if (input.kind === "personalization-options") return readOptions(environment);
      return { ...await store.query(input), limits: noteLimits };
    },
    changeTables: vi.fn((change: Record<string, unknown>) => {
      const { privateAtRevision, ...draft } = change;
      if (privateAtRevision !== undefined) expect(privateAtRevision).toBe(7);
      return store.change(draft);
    }),
  };
  let view: ReturnType<typeof createTablesWorkspace>;
  let sequence = 0;
  let environment = "dev";
  const controller = createTablesController({
    client, getEnvironmentId: () => environment, loadPersonalization: true, initialQuery: { kind: "notes" },
    render: (state: unknown, partial: boolean) => view.render(state, partial),
    confirm: async () => true, newId: () => "request-" + ++sequence,
  });
  view = createTablesWorkspace({ root, actions: controller });
  const control = (field: string) => root.querySelector(`[data-note-preference="${field}"]`)!;
  const edit = (field: string, value: string) => {
    const input = control(field);
    input.value = value;
    input.dispatch(input.tagName === "SELECT" ? "change" : "input");
  };
  const toggle = (id: string, checked: boolean) => {
    const input = root.querySelector(`[data-note-share="${id}"]`)!;
    Object.assign(input, { checked });
    input.dispatch("input");
  };
  return {
    controller, client, root, store, edit, toggle, control, readOptions, saved: () => database.agentNotes,
    switchEnvironment: (next: string) => { environment = next; return controller.environmentChanged(); },
  };
}

test("Only the owner opening Agent Notes loads profile choices, editing keeps focus and submits one revision", async () => {
  const f = fixture();
  expect(f.readOptions).not.toHaveBeenCalled();
  await f.controller.setActive(true);
  expect(f.readOptions).toHaveBeenCalledExactlyOnceWith("dev");
  const languages = f.control("preferredLanguage");
  expect(languages.value).toBe("");
  expect(f.root.textContent).toContain("Agent reply language");
  expect(languages.querySelector('[value="he"]')?.textContent).toBe("Hebrew");
  expect(languages.querySelector('[value="ja"]')?.textContent).toBe("Japanese");
  expect(f.root.querySelector('[data-do="save"]')!.disabled).toBe(true);
  expect(f.root.querySelector("img")).toBeNull();
  const firstName = f.control("firstName");
  firstName.focus();
  f.edit("firstName", " דור ");
  expect(f.control("firstName")).toBe(firstName);
  f.edit("preferredLanguage", "he");
  f.edit("timeZone", "Asia/Jerusalem");
  f.edit("responseStyle", "concise");
  expect(f.root.querySelector("[data-note-clock]")!.textContent).toContain("server (UTC)");
  expect(f.root.querySelector('[data-do="save"]')!.disabled).toBe(false);
  f.toggle("local-1", true);
  f.controller.editNotes("notes", "One line");
  expect(f.client.changeTables).not.toHaveBeenCalled();
  await f.controller.save();
  const preferences = { firstName: "דור", preferredLanguage: "he", timeZone: "Asia/Jerusalem", responseStyle: "concise" };
  expect(f.client.changeTables).toHaveBeenCalledExactlyOnceWith({
    requestId: "request-1", kind: "notes", expectedRevision: 2, preferences, sharedWith: ["local-1"], notes: "One line",
  }, "dev");
  expect(f.saved()).toMatchObject({ notes: "One line", details: "Private", preferences, sharedWith: ["local-1"], revision: 3 });
  expect(f.controller.isDirty()).toBe(false);
  expect(f.control("firstName").value).toBe("דור");
});

test("An unavailable model list prevents new grants but allows revoking prior consent and clearing preferences", async () => {
  const f = fixture({ preferences: { firstName: '"><script>bad</script>', preferredLanguage: "fr" }, sharedWith: ["old"] });
  f.readOptions.mockRejectedValue(new Error("offline"));
  await f.controller.setActive(true);
  expect(f.root.querySelector("script")).toBeNull();
  expect(f.root.querySelector('[data-note-share="local-1"]')).toBeNull();
  f.controller.shareSummary("ineligible", true);
  expect(f.controller.isDirty()).toBe(false);
  f.toggle("old", false);
  f.edit("firstName", "");
  f.edit("preferredLanguage", "");
  await f.controller.save();
  expect(f.client.changeTables.mock.calls[0]![0]).toMatchObject({ preferences: {}, sharedWith: [] });
  expect(f.saved()?.preferences).toBeUndefined();
  expect(f.saved()?.sharedWith).toBeUndefined();
  expect(f.saved()?.details).toBe("Private");
});

test("Saving preferences only preserves existing grants and private text even after editing answers", async () => {
  const f = fixture({ preferences: { preferredLanguage: "he" }, sharedWith: ["previous"] });
  await f.controller.setActive(true);
  f.controller.editNotes("notes", "Draft");
  f.controller.editNotes("details", "More");
  f.toggle("local-1", true);
  f.edit("responseStyle", "technical");
  await f.controller.savePreferences(7);
  expect(f.saved()).toMatchObject({
    sharedWith: ["previous"], preferences: { preferredLanguage: "he", responseStyle: "technical" }, notes: "Original", details: "Private",
  });
  f.edit("firstName", "A");
  f.edit("firstName", "");
  f.toggle("local-1", true);
  f.toggle("local-1", false);
  expect(f.controller.isDirty()).toBe(false);
});

test("A rejected access-off save retains the edited preview for a retry with access on", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  f.controller.editNotes("notes", "Custom preview");
  f.edit("timeZone", "UTC");
  f.client.changeTables.mockRejectedValueOnce(Object.assign(new Error("Invalid"), { status: 400 }));
  await f.controller.savePreferences(7);
  expect(f.client.changeTables.mock.calls[0]![0]).not.toHaveProperty("notes");
  expect(f.controller.snapshot().notesEditor.notes.value).toBe("Custom preview");
  await f.controller.save();
  expect(f.saved()).toMatchObject({ notes: "Custom preview", preferences: { timeZone: "UTC" } });
  f.controller.editNotes("notes", "Discard without saving");
  await f.controller.savePreferences(7);
  expect(f.controller.isDirty()).toBe(false);
  expect(f.saved()?.notes).toBe("Custom preview");
  expect(f.client.changeTables).toHaveBeenCalledTimes(2);
});

test("A retry remains tied to its original revision and approved sharing list", async () => {
  const f = fixture();
  await f.controller.setActive(true);
  f.edit("timeZone", "UTC");
  f.toggle("local-1", true);
  f.client.changeTables.mockImplementationOnce(async input => {
    await f.store.change(input);
    throw new Error("connection lost");
  });
  await f.controller.save();
  expect(f.controller.snapshot().pending).toBeTruthy();
  f.controller.editPreference("timeZone", "Europe/London");
  f.controller.shareSummary("local-1", false);
  await f.controller.save();
  expect(f.client.changeTables.mock.calls[1]).toEqual(f.client.changeTables.mock.calls[0]);
  expect(f.saved()).toMatchObject({ revision: 3, preferences: { timeZone: "UTC" }, sharedWith: ["local-1"] });
});

test("An earlier environment's late model list cannot offer sharing on the new environment", async () => {
  const f = fixture();
  let resolve!: (result: typeof options) => void;
  const old = new Promise<typeof options>(accept => { resolve = accept; });
  f.readOptions.mockReturnValueOnce(old).mockResolvedValueOnce({ serverTimeZone: "UTC", supervisors: [] });
  const first = f.controller.setActive(true);
  await f.switchEnvironment("elsewhere");
  resolve(options);
  await first;
  expect(f.readOptions).toHaveBeenLastCalledWith("elsewhere");
  expect(f.root.querySelector("[data-note-share]")).toBeNull();
  expect(f.controller.snapshot().notesEditor.supervisors).toEqual([]);
});
