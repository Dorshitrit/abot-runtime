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
  after() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch("close"); }
}

function mountFeature(read: ReturnType<typeof vi.fn>) {
  const root = Object.assign(new SpaceElement("section"), { querySelectorAll: () => [] });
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
  return { root, ui, show };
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
