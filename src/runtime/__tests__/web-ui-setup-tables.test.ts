import { expect, test, vi } from "vitest";
import type { DatabaseSnapshot } from "../../agent-database/contracts.js";
import { createTableService } from "../../agent-database/service.js";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
// @ts-expect-error Browser-only module.
import { createSetupTablesStep } from "../../web-ui/app/components/runtime-setup/tables-step.js";

function fixture(enabled = false, limits = { notes: 80, details: 200 }) {
  const document = {} as FakeDocument;
  document.createElement = tag => new FakeElement(tag, document);
  const container = document.createElement("form");
  const onComplete = vi.fn();
  let environment = "dev";
  let access = { enabled, revision: 7 };
  let saved: DatabaseSnapshot = { version: 1, tables: [], receipts: [] };
  const store = createTableService({
    read: async () => structuredClone(saved),
    transaction: async apply => {
      const draft = structuredClone(saved);
      const result = apply(draft);
      if (result.changed) saved = draft;
      return result.result;
    },
  });
  const client = {
    supportsTables: () => true,
    getTableAccess: vi.fn(async () => access),
    setTableAccess: vi.fn(async (value: boolean, revision: number) => {
      expect(revision).toBe(access.revision);
      access = { enabled: value, revision: revision + 1 };
      return access;
    }),
    queryTables: vi.fn(async (query: { kind: string }) => {
      if (query.kind === "personalization-options")
        return { serverTimeZone: "UTC", supervisors: [{ id: "primary", label: "First" }, { id: "other", label: "Second" }] };
      return { ...await store.query(query), limits };
    }),
    changeTables: vi.fn((change: Record<string, unknown>) => {
      const { privateAtRevision, ...draft } = change;
      if (privateAtRevision !== undefined) expect(access).toEqual({ enabled: false, revision: privateAtRevision });
      return store.change(draft);
    }),
  };
  const step = createSetupTablesStep({
    container, client, getEnvironmentId: () => environment, onComplete,
    onChange: () => {
      container.innerHTML = step.markup() + '<button class="runtime-setup-action" type="submit"></button>';
      button().textContent = step.primaryLabel();
      button().disabled = !step.canContinue();
      step.afterPaint();
    },
  });
  const button = () => container.querySelector(".runtime-setup-action")!;
  const field = (key: string) => container.querySelector('[data-runtime-setup-field="tables-' + key + '"]')!;
  function edit(key: string, value: string | boolean) {
    const element = field(key);
    if (typeof value === "boolean") Object.assign(element, { checked: value });
    else element.value = value;
    step.input(element);
  }
  function input(attribute: string, value: string | boolean) {
    const element = container.querySelector(attribute)!;
    if (typeof value === "boolean") Object.assign(element, { checked: value });
    else element.value = value;
    step.input(element);
  }
  const model = { profileId: "primary", effectiveExecutionPolicy: "execution-agent-v1" };
  const begin = (profile: typeof model & { tablesAccess?: string } = model) => step.personalize(profile, onComplete);
  return {
    step, client, container, onComplete, field, button, edit, store, input, begin,
    firstName: () => container.querySelector('[data-note-preference="firstName"]')!,
    name: (value: string) => input('[data-note-preference="firstName"]', value),
    switchTo: (name: string) => { environment = name; step.reset(); return step.load(); },
    saved: () => saved.agentNotes,
    open: async () => {
      await begin();
      if (!enabled) edit("access", true);
      await step.click("tables-preview");
    },
  };
}

test("Tables setup reads only access until the editor opens and never writes on skip or unchanged Continue", async () => {
  const f = fixture(true);
  await f.step.load();
  expect(f.client.getTableAccess).toHaveBeenCalledExactlyOnceWith("dev");
  expect(f.field("access").hasAttribute("checked")).toBe(true);
  expect(f.container.textContent).toMatch(/without approval.*cloud models/);
  expect(f.container.querySelector("[data-note-preference]")).toBeNull();
  expect(f.field("notes")).toBeNull();
  expect(f.container.innerHTML).not.toContain("tables-edit");
  f.edit("access", false);
  f.step.reset();
  expect(f.step.summary()).toBe("");
  await f.step.load();
  await f.step.submit();
  expect(f.onComplete).toHaveBeenCalledOnce();
  expect(f.step.summary()).toContain("On");
  expect(f.client.queryTables).not.toHaveBeenCalled();
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  expect(f.client.changeTables).not.toHaveBeenCalled();
});

test("preview edits only changed fields, keeps untrusted text literal and reviews no personal data", async () => {
  const f = fixture(true);
  const details = "</textarea><img src=x>";
  await f.store.change({ kind: "notes", notes: "Earlier", details, expectedRevision: 0, requestId: "previous" });
  await f.open();
  expect(f.client.queryTables).toHaveBeenCalledWith({ kind: "notes" }, "dev");
  expect(f.client.queryTables).toHaveBeenCalledTimes(2);
  await f.step.click("tables-privacy");
  expect(f.container.textContent).toContain("Execution Agent");
  expect(f.container.textContent).toContain("passwords");
  expect(f.field("details").value).toBe(details);
  expect(f.field("notes").value).toBe("Earlier");
  expect(f.container.querySelector("img")).toBeNull();
  f.edit("notes", "Call me Riley");
  expect(f.button().textContent).toBe("Save & start");
  await f.step.submit();
  expect(f.client.changeTables).toHaveBeenCalledExactlyOnceWith({
    kind: "notes", notes: "Call me Riley", requestId: expect.any(String), expectedRevision: 1,
  }, "dev");
  expect(f.saved()).toMatchObject({ notes: "Call me Riley", details, revision: 2 });
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  expect(f.onComplete).toHaveBeenCalledOnce();
  expect(f.step.summary()).not.toMatch(/Earlier|Riley|textarea/);
  await f.step.load();
  expect(f.field("notes")).toBeNull();
});

test("typing preserves the focused field and uses server Unicode limits for both counters and submission", async () => {
  const f = fixture(false, { notes: 2, details: 3 });
  await f.open();
  const summary = f.field("notes");
  summary.focus();
  f.edit("notes", "🙂🙂!");
  expect(f.field("notes")).toBe(summary);
  expect(f.field("notes").getAttribute("aria-invalid")).toBe("true");
  expect(f.container.textContent).toContain("3 / 2");
  expect(f.button().disabled).toBe(true);
  await f.step.submit();
  expect(f.client.changeTables).not.toHaveBeenCalled();
  f.edit("notes", "🙂🙂");
  f.edit("details", "שלום");
  expect(f.container.textContent).toContain("4 / 3");
  expect(f.button().disabled).toBe(true);
  f.edit("details", "יום");
  expect(f.button().disabled).toBe(false);
  await f.step.submit();
  expect(f.saved()).toMatchObject({ notes: "🙂🙂", details: "יום" });
});

test("a stale draft stays visible and does not enable access or overwrite a concurrent update", async () => {
  const f = fixture();
  await f.open();
  f.edit("notes", "My draft");
  await f.store.change({ kind: "notes", expectedRevision: 0, requestId: "remote", notes: "Remote" });
  await f.step.submit();
  expect(f.field("notes").value).toBe("My draft");
  expect(f.container.textContent).toContain("Discard draft and reload");
  expect(f.saved()?.notes).toBe("Remote");
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  expect(f.onComplete).not.toHaveBeenCalled();
});

test("an unconfirmed save retries exactly once before granting access and ignores duplicate submissions", async () => {
  const f = fixture();
  await f.open();
  f.edit("notes", "Draft");
  f.client.changeTables.mockImplementationOnce(async change => {
    await f.store.change(change);
    throw new Error("Connection lost");
  });
  await Promise.all([f.step.submit(), f.step.submit()]);
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  expect(f.client.changeTables).toHaveBeenCalledOnce();
  expect(f.button().textContent).toBe("Retry save");
  expect(f.field("notes").hasAttribute("readonly")).toBe(true);
  await f.step.submit();
  expect(f.client.changeTables.mock.calls[1]).toEqual(f.client.changeTables.mock.calls[0]);
  expect(f.saved()?.revision).toBe(1);
  expect(f.client.setTableAccess).toHaveBeenCalledExactlyOnceWith(true, 7, "dev");
  expect(f.onComplete).toHaveBeenCalledOnce();
});

test("revocation precedes personal text and a failed write keeps the draft and reports partial success", async () => {
  const f = fixture(true);
  await f.open();
  f.edit("notes", "Should not be sent");
  f.edit("access", false);
  f.name("Sensitive");
  f.client.changeTables.mockRejectedValueOnce(Object.assign(new Error("Write failed"), { status: 400 }));
  await f.step.submit();
  expect(f.client.setTableAccess).toHaveBeenCalledBefore(f.client.changeTables);
  expect(f.container.textContent).toContain("Agent access updated.");
  expect(f.firstName().value).toBe("Sensitive");
  expect(f.field("notes")).toBeNull();
  expect(f.client.changeTables.mock.calls[0]?.[0]).not.toHaveProperty("notes");
  expect(f.client.changeTables.mock.calls[0]?.[0]).toHaveProperty("privateAtRevision", 8);
  expect(f.onComplete).not.toHaveBeenCalled();
  await f.step.submit();
  expect(f.client.setTableAccess).toHaveBeenCalledExactlyOnceWith(false, 7, "dev");
  expect(f.onComplete).toHaveBeenCalledOnce();
});

test("a rejected preferences-only save retains the private preview if the user re-enables Tables", async () => {
  const f = fixture(true);
  await f.open();
  f.edit("notes", "Not sent with access off");
  f.name("Riley");
  f.edit("access", false);
  f.client.changeTables.mockRejectedValueOnce({ status: 400, message: "Try again" });
  await f.step.submit();
  expect(f.client.changeTables.mock.calls[0]?.[0]).not.toHaveProperty("notes");
  f.edit("access", true);
  await f.step.click("tables-preview");
  expect(f.field("notes").value).toBe("Not sent with access off");
  await f.step.submit();
  expect(f.saved()).toMatchObject({ notes: "Not sent with access off", preferences: { firstName: "Riley" } });
  expect(f.onComplete).toHaveBeenCalledOnce();
});

test("a conflicting grant reports saved notes and requires review without repeating the notes write", async () => {
  const f = fixture();
  await f.open();
  f.edit("notes", "Saved");
  f.client.setTableAccess.mockRejectedValueOnce({ status: 409 });
  await f.step.submit();
  expect(f.container.textContent).toContain("Agent Notes saved.");
  expect(f.container.textContent).toContain("Access changed elsewhere");
  expect(f.step.canContinue()).toBe(false);
  expect(f.onComplete).not.toHaveBeenCalled();
  await f.step.click("tables-refresh");
  f.edit("access", true);
  await f.step.submit();
  expect(f.client.changeTables).toHaveBeenCalledOnce();
  expect(f.onComplete).toHaveBeenCalledOnce();
});

test("switching environment during a notes write clears private text and cannot grant access in either environment", async () => {
  const f = fixture();
  await f.open();
  f.edit("notes", "Private");
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.client.changeTables.mockImplementationOnce(async change => { await pending; return f.store.change(change); });
  const submitting = f.step.submit();
  await f.switchTo("prod");
  release();
  await submitting;
  expect(f.client.getTableAccess).toHaveBeenLastCalledWith("prod");
  expect(f.step.summary()).toBe("");
  expect(f.field("notes")).toBeNull();
  expect(f.container.textContent).not.toContain("Private");
  expect(f.onComplete).not.toHaveBeenCalled();
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
});

test("a newly enabled grant elsewhere interrupts an access-off save without losing the draft", async () => {
  const f = fixture();
  await f.begin();
  f.name("Private draft");
  f.client.getTableAccess.mockResolvedValue({ enabled: true, revision: 8 });
  await f.step.submit();
  expect(f.container.textContent).toContain("Access changed elsewhere");
  expect(f.firstName().value).toBe("Private draft");
  expect(f.step.canContinue()).toBe(false);
  expect(f.client.changeTables).not.toHaveBeenCalled();
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  await f.step.click("tables-refresh");
  expect(f.field("access").hasAttribute("checked")).toBe(true);
  expect(f.firstName().value).toBe("Private draft");
  expect(f.onComplete).not.toHaveBeenCalled();
});

test("access off keeps saved notes and stores only preferences, including an explicitly chosen time zone", async () => {
  const f = fixture();
  await f.store.change({ kind: "notes", notes: "Original", details: "Keep", expectedRevision: 0, requestId: "existing" });
  await f.begin();
  expect(f.container.textContent).toContain("Enable Tables");
  expect(f.container.querySelector('[data-runtime-setup-field="work"]')).toBeNull();
  f.name("דור");
  f.input('[data-note-preference="timeZone"]', "Asia/Jerusalem");
  f.input('[data-note-preference="preferredLanguage"]', "he");
  f.input('[data-note-preference="responseStyle"]', "concise");
  await f.step.submit();
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  expect(f.saved()).toMatchObject({
    notes: "Original", details: "Keep",
    preferences: { firstName: "דור", timeZone: "Asia/Jerusalem", preferredLanguage: "he", responseStyle: "concise" },
  });
});

test("answers append to existing notes, manual preview edits take precedence when going back", async () => {
  const f = fixture(true);
  await f.store.change({ kind: "notes", notes: "Keep", details: "Original", expectedRevision: 0, requestId: "existing" });
  await f.begin();
  f.input('[data-runtime-setup-field="work"]', "Software engineer");
  f.input('[data-runtime-setup-field="interests"]', "Photography");
  f.input('[data-runtime-setup-field="goals"]', "Build a studio");
  f.input('[data-runtime-setup-field="extra"]', "Weekdays");
  await f.step.click("tables-preview");
  expect(f.field("notes").value).toBe("Keep\nSoftware engineer\nInterests · Photography");
  expect(f.field("details").value).toBe("Original\nGoals · Build a studio\nWeekdays");
  const reset = f.container.querySelector('[data-restore-answer="notes"]')!;
  expect(reset.hidden).toBe(true);
  f.edit("notes", "Manual summary");
  expect(reset.hidden).toBe(false);
  await f.step.click("tables-use-notes");
  expect(f.field("notes").value).toBe("Keep\nSoftware engineer\nInterests · Photography");
  f.edit("notes", "Manual summary");
  await f.step.click("tables-answers");
  f.input('[data-runtime-setup-field="work"]', "Changed");
  await f.step.submit();
  expect(f.saved()).toMatchObject({ notes: "Manual summary", details: "Original\nGoals · Build a studio\nWeekdays" });
});

test("SA sharing is off by default and applies only to the exact saved profile, not another eligible SA", async () => {
  const f = fixture(true);
  const model = { profileId: "primary", effectiveExecutionPolicy: "supervisor-worker-v1", tablesAccess: "enabled" };
  await f.begin(model);
  expect(f.container.textContent).toContain("Supervisor Agent");
  const share = '[data-note-share="primary"]';
  expect(f.container.querySelector(share)?.hasAttribute("checked")).toBe(false);
  expect(f.container.querySelector('[data-note-share="other"]')).toBeNull();
  f.input(share, true);
  await f.step.submit();
  expect(f.saved()?.sharedWith).toEqual(["primary"]);
  await f.begin({ ...model, tablesAccess: "disabled" });
  await f.step.click("tables-privacy");
  expect(f.container.querySelector(share)).toBeNull();
});

test("skipping personalization after changing answers and toggling access saves nothing", async () => {
  const f = fixture();
  await f.open();
  f.edit("notes", "Not saved");
  await f.step.click("tables-skip");
  expect(f.onComplete).toHaveBeenCalledOnce();
  expect(f.client.changeTables).not.toHaveBeenCalled();
  expect(f.client.setTableAccess).not.toHaveBeenCalled();
  expect(f.step.personalizing()).toBe(false);
});
