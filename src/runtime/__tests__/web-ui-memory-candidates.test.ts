import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { createLongTermMemoryController } from "../../web-ui/app/controllers/long-term-memory/controller.js";
import type { LongTermMemoryClient, LongTermMemoryRecord } from "../../web-ui/app/controllers/long-term-memory/controller.js";
// @ts-expect-error Browser-only component has no declaration surface.
import { createLongTermMemoryManager } from "../../web-ui/app/components/long-term-memory/manager.js";
// @ts-expect-error Browser-only controller has no declaration surface.
import { createPassiveLearningController } from "../../web-ui/app/controllers/passive-learning-controller.js";
// @ts-expect-error Browser-only component has no declaration surface.
import { mountMemoryCandidates } from "../../web-ui/app/components/long-term-memory/candidates.js";
import { FakeElement } from "./support/fake-element.js";

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../web-ui/app/components/confirmation-dialog.js", () => ({ confirmDialog: confirm }));

function fixture(size = 1) {
  const document = {} as ConstructorParameters<typeof FakeElement>[1];
  document.createElement = tag => new FakeElement(tag, document);
  const root = document.createElement("section");
  const html = readFileSync(new URL("../../web-ui/app/index.html", import.meta.url), "utf8");
  const start = html.indexOf('<div class="workspace-page-body memory-workspace-body">');
  root.innerHTML = html.slice(start, html.indexOf("</section>", start));
  const find = (selector: string) => root.querySelector(selector)!;
  find('[data-memory-panel="candidates"]').hidden = false;
  const candidates = Array.from({ length: size }, (_, id) => ({
    id: String(id), content: `כחול <img> ${id}`, revision: 3, reason: "A conversation",
  }));
  const records: LongTermMemoryRecord[] = [];
  function addRecord(id: string, content: string) {
    const record = { id, content, tags: [], origin: "web_ui", createdAt: "2026-12-01", updatedAt: "2026-12-01" };
    records.push(record);
    return { record };
  }
  const client = {
    listPassiveLearningCandidates: vi.fn(async () => ({ items: [...candidates] })),
    listLongTermMemories: vi.fn<LongTermMemoryClient["listLongTermMemories"]>(async ({ origin, offset, limit }) => {
      const visible = records.filter(record => !origin || record.origin === origin);
      return { items: visible.slice(offset, offset + limit), total: visible.length, status: { enabled: true, available: true } };
    }),
    promoteLearningCandidate: vi.fn(async () => addRecord("saved", candidates.shift()!.content)),
    deleteLearningCandidate: vi.fn(async () => { candidates.shift(); return { deleted: true }; }),
    searchLongTermMemories: vi.fn(async () => ({ items: [], total: 0 })),
    createLongTermMemory: vi.fn<LongTermMemoryClient["createLongTermMemory"]>(async ({ content }) => addRecord("manual", content)),
    updateLongTermMemory: vi.fn(), deleteLongTermMemory: vi.fn(),
  };
  const getEnvironmentId = () => "dev";
  const render = vi.fn();
  const onSavedCount = vi.fn();
  const saved = createLongTermMemoryController({ client, getEnvironmentId, render, onSavedCount });
  const actions = createPassiveLearningController({
    client, getEnvironmentId, isVisible: () => true, onMemoryPromoted: saved.refreshAfterPromotion,
    render: (snapshot: unknown) => panel.render(snapshot),
  });
  const panel = mountMemoryCandidates(root, actions);
  actions.setWorkspace("memory");
  return { actions, client, root, find, saved, render, onSavedCount, addRecord };
}

describe("Candidates in Memory", () => {
  test.each(["", "blue"])("creation refreshes the overall count under the activity filter (query %j)", async query => {
    const h = fixture();
    await h.saved.load();
    await h.saved.setOriginFilter("passive_observation");
    if (query) await h.saved.search(query);
    h.saved.beginCreate();
    await h.saved.save({ content: "Blue", tags: [] });
    expect(h.saved.snapshot()).toMatchObject({ originFilter: "passive_observation", query: "", items: [], total: 0 });
    expect(h.onSavedCount).toHaveBeenLastCalledWith(1);
    expect(h.client.createLongTermMemory).toHaveBeenCalledOnce();
  });

  test.each(["create", "edit"])("a late promotion response preserves an active %s draft and refreshes on close", async mode => {
    const h = fixture();
    h.addRecord("existing", "Original");
    const manager = createLongTermMemoryManager({ actions: h.saved });
    h.render.mockImplementation(manager.render);
    manager.mount(h.find('[data-memory-panel="memories"]'));
    await h.saved.load();
    h.addRecord("saved", "Promoted");
    let finish!: () => void;
    const list = h.client.listLongTermMemories.getMockImplementation()!;
    h.client.listLongTermMemories.mockImplementationOnce(input => new Promise(resolve => {
      // Simulate a transport that completes successfully even after cancellation.
      finish = () => resolve(list(input));
    }));
    const refresh = h.saved.refreshAfterPromotion();
    const request = h.client.listLongTermMemories.mock.lastCall![0];
    if (mode === "create") h.saved.beginCreate();
    else h.saved.beginEdit("existing");
    const textarea = h.find("[data-memory-editor-content]");
    textarea.value = "Draft in progress";
    const tags = h.find("[data-memory-editor-tags]");
    tags.value = "unsaved";
    finish();
    await refresh;
    expect(h.find("[data-memory-editor-content]") === textarea).toBe(true);
    expect(h.find("[data-memory-editor-content]").value).toBe("Draft in progress");
    expect(h.find("[data-memory-editor-tags]").value).toBe("unsaved");
    expect(request.signal.aborted).toBe(true);
    expect(h.saved.snapshot()).toMatchObject({ loading: false, total: 1 });
    expect(h.onSavedCount).toHaveBeenLastCalledWith(2);
    h.saved.cancelEdit();
    await vi.waitFor(() => expect(h.saved.snapshot().total).toBe(2));
    expect(h.find('[data-memory-panel="memories"]').textContent).toContain("Promoted");
    expect(h.client.createLongTermMemory).not.toHaveBeenCalled();
    expect(h.client.updateLongTermMemory).not.toHaveBeenCalled();
  });

  test("zero saved records can coexist with visible learning candidates and confirmed promotion", async () => {
    const h = fixture();
    await h.saved.load();
    expect(h.onSavedCount).toHaveBeenLastCalledWith(0);
    await vi.waitFor(() => expect(h.find("[data-memory-candidates-count]").textContent).toBe("(1)"));
    expect(h.find("[data-learning-candidates]").textContent).toContain("כחול <img>");
    expect(h.root.querySelector("img")).toBeNull();
    h.find('[data-candidate-action="promote"]').dispatch("click");
    await vi.waitFor(() => expect(h.onSavedCount).toHaveBeenLastCalledWith(1));
    expect(h.client.promoteLearningCandidate).toHaveBeenCalledExactlyOnceWith({ environmentId: "dev", id: "0", revision: 3 });
    expect(h.saved.snapshot().items[0]?.id).toBe("saved");
    expect(h.find("[data-memory-candidates-count]").textContent).toBe("(0)");
    expect(h.client.deleteLearningCandidate).not.toHaveBeenCalled();
  });

  test("cancel and confirmed deletion use only the existing candidate action", async () => {
    const h = fixture();
    await vi.waitFor(() => expect(h.actions.snapshot().candidatesLoaded).toBe(true));
    confirm.mockResolvedValueOnce(false);
    h.find('[data-candidate-action="delete"]').dispatch("click");
    await Promise.resolve();
    expect(h.client.deleteLearningCandidate).not.toHaveBeenCalled();
    h.find('[data-candidate-action="delete"]').dispatch("click");
    await vi.waitFor(() => expect(h.find("[data-memory-candidates-count]").textContent).toBe("(0)"));
    expect(h.client.deleteLearningCandidate).toHaveBeenCalledExactlyOnceWith({ environmentId: "dev", id: "0", revision: 3 });
    expect(h.client.deleteLongTermMemory).not.toHaveBeenCalled();
    expect(h.client.listLongTermMemories).not.toHaveBeenCalled();
  });

  test("retains pagination and shows a read error instead of a misleading zero", async () => {
    const h = fixture(21);
    await vi.waitFor(() => expect(h.actions.snapshot().candidatesLoaded).toBe(true));
    expect(h.root.querySelectorAll("[data-learning-candidate-id]")).toHaveLength(20);
    h.find('[data-learning-knowledge-page="next"]').dispatch("click");
    expect(h.find("[data-learning-candidate-id]").dataset.learningCandidateId).toBe("20");
    h.client.listPassiveLearningCandidates.mockRejectedValueOnce(new Error("Unavailable"));
    await h.actions.refresh();
    expect(h.find("[data-memory-candidates-count]").textContent).toBe("");
    expect(h.find("[data-learning-candidate-note]").textContent).toContain("Unavailable");
    h.find("[data-memory-candidates-refresh]").dispatch("click");
    await vi.waitFor(() => expect(h.find("[data-memory-candidates-count]").textContent).toBe("(21)"));
    expect(h.find("[data-learning-candidate-id]").dataset.learningCandidateId).toBe("20");
  });

  test("a promotion updates the total without replacing a draft or counting filtered search results", async () => {
    const h = fixture();
    await h.saved.load();
    await vi.waitFor(() => expect(h.actions.snapshot().candidatesLoaded).toBe(true));
    h.saved.beginCreate();
    h.render.mockClear();
    h.find('[data-candidate-action="promote"]').dispatch("click");
    await vi.waitFor(() => expect(h.onSavedCount).toHaveBeenLastCalledWith(1));
    expect(h.render).not.toHaveBeenCalled();
    h.saved.cancelEdit();
    await vi.waitFor(() => expect(h.saved.snapshot().total).toBe(1));
    await h.saved.search("unrelated");
    expect(h.saved.snapshot().total).toBe(0);
    expect(h.onSavedCount).toHaveBeenLastCalledWith(1);
  });
});
