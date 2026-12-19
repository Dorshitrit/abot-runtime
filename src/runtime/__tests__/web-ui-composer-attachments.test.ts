import { afterEach, expect, test, vi } from "vitest";
import { createComposerAttachmentsController } from "../../web-ui/app/controllers/composer-attachments-controller.js";
import { createComposerDrafts } from "../../web-ui/app/controllers/composer-drafts.js";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const document = {} as FakeDocument;
  document.createElement = (tag) => new FakeElement(tag, document);
  vi.stubGlobal("document", document);
  const container = document.createElement("div");
  const preview = Object.assign(container, {
    appendChild(child: HTMLElement) {
      if (!(child instanceof FakeElement)) throw new Error("Expected an attachment chip");
      container.append(child);
    },
  });
  const draft = createComposerDrafts().open({ environmentId: "dev", sessionId: "chat" });
  const client = {
    deleteAttachment: vi.fn(async () => {}),
    attachmentPreviewUrl: vi.fn(),
    uploadAttachment: vi.fn(async () => ({
      id: "report", storageRef: "chat/report", mimeType: "application/pdf",
      name: "Weekly report.pdf", size: 248 * 1024,
    })),
  };
  const controller = createComposerAttachmentsController({
    getDraft: () => draft,
    dom: { attachmentButton: { disabled: false, title: "" }, attachmentPreview: preview },
    shell: { showToast: vi.fn() }, client, selectedEnvironmentId: () => "dev",
    selectedModelSupportsImageInput: () => true, ensureSession: vi.fn(),
    onSendStateChange: vi.fn(), onControlEvent: vi.fn(),
  });
  return { controller, draft, preview, client };
}

test("composer previews show upload size and remove only the named attachment", async () => {
  const { controller, draft, preview, client } = fixture();
  draft.attachments = [{ id: "pic", name: "Image.png", size: 1.5 * 1024 * 1024 }];
  await controller.upload(new Blob(["pdf"], { type: "application/pdf" }));
  const chips = preview.querySelectorAll(".attachment-chip");
  expect(chips.map(chip => chip.querySelector("small")?.textContent)).toEqual(["1.5 MB", "248 KB"]);
  const remove = chips[1]!.querySelector("button")!;
  expect(remove.type).toBe("button");
  expect(remove.getAttribute("aria-label")).toBe("Remove attachment Weekly report.pdf");
  remove.dispatch("click");
  expect(client.deleteAttachment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "report" }));
  expect(draft.attachments.map(item => item.id)).toEqual(["pic"]);
  expect(preview.querySelectorAll("bdi").map(node => node.textContent)).toEqual(["Image.png"]);
});

test("restored attachments isolate bidirectional filenames and omit missing or invalid sizes", () => {
  const { controller, draft, preview } = fixture();
  const name = 'דו"ח <img> & notes.pdf';
  draft.attachments = [{ id: "doc", name }, { id: "bad", size: -1 }, { id: "empty", size: 0 }];
  controller.render();
  const label = preview.querySelector("bdi")!;
  expect(label.getAttribute("dir")).toBe("auto");
  expect(label.textContent).toBe(name);
  expect(preview.querySelector("img")).toBeNull();
  expect(preview.querySelector("button")!.getAttribute("aria-label")).toBe("Remove attachment " + name);
  expect(preview.querySelectorAll("small").map(node => node.textContent)).toEqual(["0 KB"]);
});
