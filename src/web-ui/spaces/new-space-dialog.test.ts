import { afterEach, expect, test, vi } from "vitest";
import { ContextElement } from "../../runtime/__tests__/support/composer-context-window-dom.js";
// @ts-expect-error Browser module with no declaration surface.
import { createSpacesFeature } from "../app/spaces-feature.js";
// @ts-expect-error Browser module with no declaration surface.
import { writeSpaceDraft } from "../app/services/spaces-drafts.js";

// Supply the workspace controls without parsing the static page template.
vi.mock("../app/components/spaces/workspace.js", () => ({
  mountSpacesWorkspace: ({ workspace }: { workspace: unknown }) => workspace,
}));

class SpaceElement extends ContextElement {
  value = "";
  open = false;
  focus = vi.fn();
  get firstElementChild() { return this.children.at(0); }
  get lastElementChild() { return this.children.at(-1); }
  after() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch("close"); }
}

function mountFeature(read: ReturnType<typeof vi.fn>) {
  const tabs = ["discussion", "spec", "history"].map(view => {
    const tab = new SpaceElement("button");
    tab.dataset.view = view;
    return tab;
  });
  const root = Object.assign(new SpaceElement("section"), { querySelectorAll: () => tabs });
  const controls = new Map<string, SpaceElement>();
  function ui(name: string) {
    if (!controls.has(name)) controls.set(name, new SpaceElement("div"));
    return controls.get(name)!;
  }
  const subscribeWorkspaceChange = vi.fn<(change: (page: string) => void) => void>();
  vi.stubGlobal("document", Object.assign(new SpaceElement("document"), {
    createElement: (tag: string) => new SpaceElement(tag),
  }));
  const button = new SpaceElement("button");
  createSpacesFeature({
    dom: { learningWorkspaceButton: button, workspace: { root, button, ui } },
    shell: { subscribeWorkspaceChange }, read,
  });
  const show = subscribeWorkspaceChange.mock.calls[0][0];
  show("spaces");
  return { root, ui, show, tabs };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  writeSpaceDraft(null, "selection");
  writeSpaceDraft(null, "create");
});

const existing = { id: "existing", name: "Earlier room" };
const created = { id: "created", name: "Planning" };
function roomState(space: typeof created) {
  return { space: { ...space, ownerName: "You" }, members: [], messages: [], activeDiscussionId: null };
}

test.each(["empty polls", "late initial selection"])("New space keeps its draft through %s", async scenario => {
  vi.useFakeTimers();
  let finishList!: (page: { spaces: (typeof existing)[] }) => void;
  const firstList = new Promise(resolve => { finishList = resolve; });
  const read = vi.fn().mockResolvedValueOnce(firstList).mockResolvedValue({ spaces: [] });
  const { root, ui } = mountFeature(read);
  if (scenario === "empty polls") {
    finishList({ spaces: [] });
    await vi.advanceTimersByTimeAsync(0);
  }
  ui("create").dispatch("click");
  const modal = root.querySelector("dialog") as SpaceElement;
  const name = modal.querySelector("input") as SpaceElement;
  name.value = created.name;
  if (scenario === "empty polls") {
    await vi.advanceTimersByTimeAsync(6_000);
    expect(read.mock.calls.filter(([action]) => action === "list")).toHaveLength(3);
  } else {
    read.mockResolvedValueOnce(roomState(existing));
    finishList({ spaces: [existing] });
    await vi.advanceTimersByTimeAsync(0);
    expect(ui("picker").value).toBe(existing.id);
  }
  expect(root.querySelector("dialog")).toBe(modal);
  expect(modal.open).toBe(true);
  expect(name.value).toBe(created.name);

  read.mockResolvedValueOnce({ spaceId: created.id })
    .mockResolvedValueOnce({ spaces: [existing, created] })
    .mockResolvedValueOnce(roomState(created));
  modal.querySelector("form")!.dispatch("submit", { preventDefault() {} });
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledWith("create", expect.objectContaining({ name: created.name }));
  expect(ui("picker").value).toBe(created.id);
  expect(ui("name").textContent).toBe(created.name);
  expect(root.querySelector("dialog")).toBeNull();
});

test("leaving Spaces closes the creation form", async () => {
  vi.useFakeTimers();
  const { root, ui, show } = mountFeature(vi.fn().mockResolvedValue({ spaces: [] }));
  await vi.advanceTimersByTimeAsync(0);
  ui("create").dispatch("click");
  expect(root.querySelector("dialog")).not.toBeNull();
  show("home");
  expect(root.querySelector("dialog")).toBeNull();
});

test("the participant dialog follows the selected space and retains its roster across identical polls", async () => {
  vi.useFakeTimers();
  const members = [
    { name: "Dor", status: "owner" }, { name: "A", status: "joined" },
    { name: "B", status: "waiting" }, { name: "C", status: "invited" },
  ];
  const read = vi.fn().mockResolvedValueOnce({ spaces: [existing] }).mockResolvedValue({ ...roomState(existing), members });
  const { ui, show } = mountFeature(read);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui("preview").children).toHaveLength(3);
  expect(ui("count").textContent).toBe("4 participants");
  expect(ui("roster").children).toHaveLength(4);
  expect(ui("roster").textContent).toContain("Waiting for messages");
  const replace = ui("roster").querySelector("button");
  expect(replace?.getAttribute("aria-label")).toContain("for C");
  ui("participants").dispatch("click");
  expect(ui("members").open).toBe(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(ui("roster").querySelector("button")).toBe(replace);
  ui("close-members").dispatch("click");
  expect(ui("members").open).toBe(false);
  ui("participants").dispatch("click");
  show("home");
  expect(ui("members").open).toBe(false);
});

test("keyboard tabs retain the draft, fetch only the visible list and keep archived specs read-only", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValueOnce({ spaces: [existing] }).mockResolvedValueOnce(roomState(existing))
    .mockResolvedValueOnce({ sections: [{ key: "Plan", version: 2, author: "Jules" }] })
    .mockResolvedValueOnce({ discussions: [] });
  const { ui, tabs } = mountFeature(read);
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls.map(([action]) => action)).toEqual(["list", "state"]);
  expect(ui("discussion-head").hidden).toBe(true);
  expect(ui("ended").hidden).toBe(false);
  ui("draft").value = "Unsent";
  const preventDefault = vi.fn();
  tabs[0].dispatch("keydown", { key: "ArrowRight", preventDefault });
  await vi.advanceTimersByTimeAsync(0);
  expect(ui("spec").hidden).toBe(false);
  expect(ui("add-section").hidden).toBe(true);
  expect(ui("sections").textContent).toContain("Revision 2 · Jules");
  expect(tabs[1].focus).toHaveBeenCalledOnce();
  expect(tabs[1].getAttribute("aria-selected")).toBe("true");
  expect(tabs.map(tab => tab.tabIndex)).toEqual([-1, 0, -1]);
  tabs[1].dispatch("keydown", { key: "End", preventDefault });
  await vi.advanceTimersByTimeAsync(0);
  expect(ui("history").hidden).toBe(false);
  expect(ui("spec").hidden).toBe(true);
  tabs[2].dispatch("keydown", { key: "Home", preventDefault });
  expect(ui("discussion").hidden).toBe(false);
  expect(ui("draft").value).toBe("Unsent");
  expect(read.mock.calls.map(([action]) => action)).toEqual(["list", "state", "spec-list", "history"]);
  expect(preventDefault).toHaveBeenCalledTimes(3);
});
