import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createDashboardApprovalsController } from "../../web-ui/app/controllers/dashboard-approvals-controller.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { renderDashboardApprovals } from "../../web-ui/app/components/dashboard/approvals.js";
import {
  ApprovalRejectionDocument,
  rejectionButton,
  rejectionInput,
} from "./support/approval-rejection-dom.js";
import { ContextElement } from "./support/composer-context-window-dom.js";

class ApprovalElement extends ContextElement {
  get firstChild() {
    return this.children[0] || null;
  }
  readonly removals: ContextElement[] = [];

  removeChild(child: ContextElement) {
    const index = this.children.indexOf(child);
    if (index < 0) throw new Error("Child is not mounted");
    this.children.splice(index, 1);
    child.parentElement = null;
    this.removals.push(child);
    return child;
  }

  insertBefore(child: ContextElement, reference: ContextElement | null) {
    if (child.parentElement)
      (child.parentElement as ApprovalElement).removeChild(child);
    if (!reference) return this.appendChild(child);
    const index = this.children.indexOf(reference);
    if (index < 0) throw new Error("Reference is not mounted");
    child.parentElement = this;
    this.children.splice(index, 0, child);
    return child;
  }
}

function pending(sessionId = "first", environmentId = "prod") {
  return {
    environmentId,
    sessionId,
    requestId: `${sessionId}-request`,
    approvalId: `${sessionId}-approval`,
    event: {
      name: "tool.approval.required",
      requestId: `${sessionId}-request`,
      approvalId: `${sessionId}-approval`,
      tool: "system_command",
      meta: {
        command: "  echo '<script>inert</script>'\nsecond command",
        cwd: "/bound/workspace",
        computerName: "My computer",
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (value: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture(supported = true) {
  let environmentId = "prod";
  const client = {
    supportsToolApprovals: () => supported,
    listToolApprovals: vi.fn(async (_environment: string) => ({
      approvals: [pending()],
    })),
    decideToolApproval: vi.fn(async (_decision: unknown) => ({})),
    loadSession: vi.fn(),
    markSessionRead: vi.fn(),
  };
  const render = vi.fn();
  const controller = createDashboardApprovalsController({
    client,
    getEnvironmentId: () => environmentId,
    render,
  });
  return {
    client,
    controller,
    render,
    setEnvironment: (value: string) => {
      environmentId = value;
      controller.invalidate();
    },
  };
}

describe("Home approval lifecycle", () => {
  test("a fresh Home discovers another session and submits its exact scope without opening or reading it", async () => {
    const f = fixture();
    await f.controller.refresh();
    expect(f.controller.snapshot().approvals[0]).toMatchObject(pending());
    f.client.listToolApprovals.mockResolvedValueOnce({ approvals: [] });
    expect(await f.controller.submit(pending(), false)).toBe(true);
    expect(f.client.decideToolApproval).toHaveBeenCalledExactlyOnceWith({
      environmentId: "prod",
      sessionId: "first",
      requestId: "first-request",
      approvalId: "first-approval",
      approved: false,
    });
    expect(f.controller.snapshot().approvals).toEqual([]);
    expect(f.client.loadSession).not.toHaveBeenCalled();
    expect(f.client.markSessionRead).not.toHaveBeenCalled();
  });

  test("ignores late environment and overlapping read responses", async () => {
    const f = fixture();
    const old = deferred<{ approvals: ReturnType<typeof pending>[] }>();
    f.client.listToolApprovals.mockReturnValueOnce(old.promise);
    const oldRead = f.controller.refresh();
    f.setEnvironment("dev");
    f.client.listToolApprovals.mockResolvedValueOnce({
      approvals: [pending("new", "dev")],
    });
    await f.controller.refresh();
    old.resolve({ approvals: [pending()] });
    await oldRead;
    expect(f.controller.snapshot().approvals).toEqual([
      expect.objectContaining({ sessionId: "new", environmentId: "dev" }),
    ]);
    expect(await f.controller.submit(pending(), true)).toBe(false);
    expect(f.client.decideToolApproval).not.toHaveBeenCalled();
  });

  test("blocks duplicate submissions and isolates late approval failure from the next environment", async () => {
    const f = fixture();
    await f.controller.refresh();
    const result = deferred<unknown>();
    f.client.decideToolApproval.mockReturnValueOnce(
      result.promise as Promise<object>,
    );
    const submitted = f.controller.submit(pending(), true);
    expect(f.controller.snapshot().approvals[0].submitted).toBe(true);
    expect(await f.controller.submit(pending(), true)).toBe(false);
    f.setEnvironment("dev");
    f.client.listToolApprovals.mockResolvedValueOnce({
      approvals: [pending("next", "dev")],
    });
    await f.controller.refresh();
    result.reject(new Error("Old approval failed"));
    await submitted;
    expect(f.controller.snapshot()).toMatchObject({
      approvalDecisionError: "",
      approvals: [
        expect.objectContaining({ sessionId: "next", submitted: false }),
      ],
    });
    expect(f.client.decideToolApproval).toHaveBeenCalledOnce();
  });

  test("a stale decision is refreshed and keeps explicit failure feedback", async () => {
    const f = fixture();
    await f.controller.refresh();
    f.client.decideToolApproval.mockRejectedValueOnce(
      new Error("This action is no longer waiting."),
    );
    f.client.listToolApprovals.mockResolvedValueOnce({ approvals: [] });
    expect(await f.controller.submit(pending(), true)).toBe(false);
    expect(f.controller.snapshot()).toMatchObject({
      approvals: [],
      approvalDecisionError: "This action is no longer waiting.",
    });
    f.client.listToolApprovals.mockRejectedValueOnce(new Error("Offline"));
    await f.controller.refresh();
    expect(f.controller.snapshot().approvalsError).toBe("Offline");
  });

  test("bridge availability never invents pending approvals", async () => {
    const f = fixture(false);
    await f.controller.refresh();
    expect(f.controller.snapshot()).toMatchObject({
      supportsToolApprovals: false,
      approvals: [],
      loadingApprovals: false,
    });
    expect(f.client.listToolApprovals).not.toHaveBeenCalled();
  });
});

function descendants(root: ContextElement): ContextElement[] {
  return [root, ...root.children.flatMap(descendants)];
}

test("a failed decision on a removed request is separate from the next pending action", () => {
  const root = new ApprovalElement("section");
  const view = {
    root,
    documentRoot: { createElement: (tag: string) => new ApprovalElement(tag) },
    onDecision: vi.fn(),
  };
  const second = pending("second");
  renderDashboardApprovals({ ...view, snapshot: { approvals: [pending(), second] } });
  renderDashboardApprovals({
    ...view,
    snapshot: {
      approvals: [second],
      approvalDecisionError: "This action is no longer waiting.",
    },
  });
  expect(root.querySelector(".home-panel-state")?.textContent).toBe(
    "Previous approval decision failed. This action is no longer waiting.",
  );
  descendants(root).find((node) => node.textContent === "Approve")!.dispatch("click");
  expect(view.onDecision).toHaveBeenCalledExactlyOnceWith(second, true);
});

test("routine Home refreshes preserve the approval DOM and command scroll while a user reviews it", () => {
  const root = new ApprovalElement("section");
  const options = {
    root,
    onDecision: vi.fn(),
    documentRoot: { createElement: (tag: string) => new ApprovalElement(tag) },
    snapshot: {
      approvals: [pending()],
      sessions: [{ id: "first", title: "Reviewing" }],
      loadingApprovals: false,
    },
  };
  renderDashboardApprovals(options);
  const command = Object.assign(root.querySelector("pre")!, { scrollTop: 40 });
  renderDashboardApprovals({
    ...options,
    snapshot: { ...options.snapshot, runs: [{ id: "unrelated-job" }] },
  });
  expect(root.querySelector("pre")).toBe(command);
  expect(command.scrollTop).toBe(40);
  root.replaceChildren();
  renderDashboardApprovals(options);
  expect(root.querySelector("pre")).not.toBeNull();
});

test("another approval arriving, submitting or resolving keeps the reviewed native disclosure mounted and open", () => {
  const root = new ApprovalElement("section");
  const first = pending();
  const second = pending("second");
  const options = {
    root,
    onDecision: vi.fn(),
    documentRoot: { createElement: (tag: string) => new ApprovalElement(tag) },
    snapshot: { approvals: [first], sessions: [], loadingApprovals: false },
  };
  renderDashboardApprovals(options);
  const reviewed = root.querySelector(".home-approval")!;
  const details = Object.assign(reviewed.querySelector("details")!, {
    open: true,
  });
  const command = Object.assign(reviewed.querySelector("pre")!, {
    scrollTop: 60,
  });
  for (const approvals of [
    [second, first],
    [{ ...second, submitted: true }, first],
    [first],
  ]) {
    renderDashboardApprovals({
      ...options,
      snapshot: { ...options.snapshot, approvals },
    });
    expect(root.contains(reviewed)).toBe(true);
    expect(reviewed.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(command.scrollTop).toBe(60);
    expect(root.removals).not.toContain(reviewed);
  }
  renderDashboardApprovals({
    ...options,
    snapshot: { ...options.snapshot, approvals: [pending("first", "dev")] },
  });
  expect(root.contains(reviewed)).toBe(false);
  expect(root.querySelector("details")).not.toBe(details);
});

test("Home reuses inert command evidence, session titles and explicit approval/rejection controls", () => {
  const root = new ApprovalElement("section");
  const onDecision = vi.fn();
  const first = pending();
  const second = pending("second");
  renderDashboardApprovals({
    root,
    onDecision,
    documentRoot: { createElement: (tag: string) => new ApprovalElement(tag) },
    snapshot: {
      approvals: [first, second],
      sessions: [{ id: "first", title: "My conversation" }],
      supportsToolApprovals: true,
    },
  });
  expect(root.textContent).toContain("My conversation");
  expect(
    root
      .querySelector(".approval-message-header")
      ?.querySelector(".home-approval-conversation")?.textContent,
  ).toBe("My conversation");
  expect(root.textContent).toContain("Prepared command");
  expect(root.textContent).toContain("/bound/workspace");
  expect(root.textContent).toContain("My computer");
  expect(root.querySelector("script")).toBeNull();
  expect(root.querySelector("pre")?.textContent).toBe(first.event.meta.command);
  expect(onDecision).not.toHaveBeenCalled();
  const buttons = descendants(root).filter((node) => node.tagName === "button");
  buttons.find((button) => button.textContent === "Approve")!.dispatch("click");
  expect(onDecision).toHaveBeenLastCalledWith(first, true);
  expect(
    buttons.filter((button) => button.textContent === "Reject"),
  ).toHaveLength(1);
  buttons
    .find((button) => button.getAttribute("aria-label") === "Next approval")!
    .dispatch("click");
  expect(root.textContent).not.toContain("My conversation");
  expect(root.textContent).toContain("2 of 2");
  descendants(root)
    .find((node) => node.textContent === "Reject")!
    .dispatch("click");
  expect(onDecision).toHaveBeenLastCalledWith(second, false);
});

test("pages one action at a time without mixing decisions or rejection drafts across waits", () => {
  const documentRoot = new ApprovalRejectionDocument();
  const dock = documentRoot.createElement("div");
  const root = documentRoot.createElement("section");
  dock.appendChild(root);
  const onDecision = vi.fn();
  const approvals = Array.from({ length: 20 }, (_, n) => ({
    ...pending(),
    generation: "same-generation",
    waitId: String(n),
    rejectionDraft: { text: "", expanded: false },
  }));
  function render(pendingItems: typeof approvals) {
    renderDashboardApprovals({
      root,
      onDecision,
      documentRoot,
      snapshot: { approvals: pendingItems },
    });
    expect(root.querySelectorAll(".home-approval")).toHaveLength(1);
  }
  render(approvals);
  const [prev, next] = root.querySelectorAll(".home-approval-page");
  expect(prev!.disabled).toBe(true);
  expect(root.textContent).toContain("1 of 20");
  const first = root.querySelector(".home-approval")!;
  const oldApprove = rejectionButton(root, "Approve");
  const details = Object.assign(first.querySelector("details")!, {
    open: false,
  });
  rejectionButton(root, "Reject with message").dispatch("click");
  const input = rejectionInput(root);
  input.value = "Keep my file";
  input.dispatch("input");
  input.setSelectionRange(2, 5);
  const command = Object.assign(first.querySelector("pre")!, { scrollTop: 42 });
  dock.scrollTop = 50;
  render(approvals.map((pending) => ({ ...pending })));
  expect(documentRoot.activeElement).toBe(input);
  expect(rejectionInput(root)).toBe(input);

  next!.dispatch("click");
  expect(root.textContent).toContain("2 of 20");
  expect(root.contains(first)).toBe(false);
  expect(dock.scrollTop).toBe(0);
  expect(rejectionInput(root).value).toBe("");
  expect(root.querySelector(".tool-approval-rejection-editor")?.hidden).toBe(
    true,
  );
  oldApprove.dispatch("click");
  expect(onDecision).not.toHaveBeenCalled();

  const second = root.querySelector(".home-approval");
  render([approvals[2]!, approvals[0]!, approvals[1]!]);
  expect(root.textContent).toContain("3 of 3");
  expect(root.querySelector(".home-approval")).toBe(second);
  expect(next!.disabled).toBe(true);
  rejectionButton(root, "Approve").dispatch("click");
  expect(onDecision).toHaveBeenCalledExactlyOnceWith(approvals[1], true);

  prev!.dispatch("click");
  expect(root.querySelector(".home-approval")).toBe(first);
  expect(first.querySelector("details")).toBe(details);
  expect(details.open).toBe(false);
  expect(command.scrollTop).toBe(42);
  expect(dock.scrollTop).toBe(50);
  expect(rejectionInput(root)).toBe(input);
  expect(input.value).toBe("Keep my file");
  expect(input.selectionStart).toBe(2);
  rejectionButton(root, "Reject and send message").dispatch("click");
  expect(onDecision).toHaveBeenLastCalledWith(
    approvals[0],
    false,
    expect.stringContaining("Keep my file"),
  );

  render([approvals[2]!, approvals[1]!]);
  expect(root.textContent).toContain("2 of 2");
  expect(root.querySelector(".home-approval")).toBe(second);
  render([approvals[2]!]);
  expect(root.querySelector(".home-approval-pages")?.hidden).toBe(true);
  expect(root.querySelector(".home-approval")).not.toBe(second);
  render([
    approvals[2]!,
    { ...approvals[0]!, rejectionDraft: { text: "", expanded: false } },
  ]);
  next!.dispatch("click");
  expect(rejectionInput(root).value).toBe("");
  expect(root.querySelector(".home-approval")).not.toBe(first);
});

test("approval actions advance only after successful removal and submit the exact selected request", async () => {
  const f = fixture();
  const documentRoot = new ApprovalRejectionDocument();
  const root = documentRoot.createElement("section");
  const all = [pending(), pending("second"), pending("third")];
  f.client.listToolApprovals.mockResolvedValue({ approvals: all });
  f.render.mockImplementation(() =>
    renderDashboardApprovals({
      root,
      documentRoot,
      snapshot: f.controller.snapshot(),
      onDecision: f.controller.submit,
    }),
  );
  await f.controller.refresh();
  rejectionButton(root, "›").dispatch("click");
  expect(root.querySelector(".home-approval-conversation")?.textContent).toBe(
    "second",
  );
  f.client.decideToolApproval.mockRejectedValueOnce(new Error("Offline"));
  rejectionButton(root, "Approve").dispatch("click");
  await vi.waitFor(() => expect(root.textContent).toContain("Offline"));
  expect(root.querySelector(".home-approval-conversation")?.textContent).toBe(
    "second",
  );
  expect(root.textContent).toContain("2 of 3");
  f.client.listToolApprovals.mockResolvedValue({
    approvals: [all[0]!, all[2]!],
  });
  rejectionButton(root, "Reject").dispatch("click");
  await vi.waitFor(() => expect(root.textContent).toContain("2 of 2"));
  expect(root.querySelector(".home-approval-conversation")?.textContent).toBe(
    "third",
  );
  expect(f.client.decideToolApproval.mock.calls.map(([d]) => d)).toMatchObject([
    {
      sessionId: "second",
      requestId: "second-request",
      approvalId: "second-approval",
      approved: true,
    },
    {
      sessionId: "second",
      requestId: "second-request",
      approvalId: "second-approval",
      approved: false,
    },
  ]);
});
