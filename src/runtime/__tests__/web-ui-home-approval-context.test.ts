import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only component has no declaration surface.
import { renderDashboardApprovals } from "../../web-ui/app/components/dashboard/approvals.js";
import { ApprovalRejectionDocument } from "./support/approval-rejection-dom.js";

function renderRequest(event: Record<string, unknown>) {
  const documentRoot = new ApprovalRejectionDocument();
  const root = documentRoot.createElement("section");
  const onDecision = vi.fn();
  const approval = {
    sessionId: "daily",
    requestId: "request",
    approvalId: "approval",
    environmentId: "dev",
    event: { name: "tool.approval.required", approvalId: "approval", ...event },
  };
  renderDashboardApprovals({
    root,
    documentRoot,
    snapshot: {
      approvals: [approval],
      sessions: [{ id: "daily", title: "סיכום חדשות יומי" }],
    },
    onDecision,
  });
  return { root, onDecision };
}

test("Home keeps the action, tool and linked session isolated from one another and visible outside details", () => {
  const intent = "קבל סיכום חדשות RSS <script>123</script>";
  const { root, onDecision } = renderRequest({ tool: "rss_news", intent });
  const header = root.querySelector(".approval-message-header")!;
  const labels = root.querySelectorAll("bdi");
  expect(labels.map(label => label.textContent)).toEqual([intent, "Rss News", "סיכום חדשות יומי"]);
  expect(labels.every(label => label.getAttribute("dir") === "auto")).toBe(true);
  expect(header.querySelector(".home-approval-conversation")?.dataset).toMatchObject({
    dashboardAction: "conversation", sessionId: "daily", requestId: "request",
  });
  expect(root.querySelector("script")).toBeNull();
  expect(root.querySelector("details")).toBeNull();
  expect(header.querySelector(".home-approval-origin")?.textContent).toContain("Input details not recorded");
  expect(onDecision).not.toHaveBeenCalled();
});

test("the native disclosure contains the prepared input and leaves all three decisions separate", () => {
  const { root } = renderRequest({
    tool: "system_command", intent: "Inspect workspace",
    meta: { command: "pwd", commandTruncated: false, cwd: "/tmp", computerName: "Mac" },
  });
  const details = root.querySelector("details")!;
  expect(details.getAttribute("open")).toBe("");
  expect(details.querySelector("pre")?.textContent).toBe("pwd");
  expect(details.textContent).toContain("/tmp");
  expect(details.textContent).toContain("Mac");
  expect(details.querySelector(".tool-approval-actions")).toBeNull();
  const actions = root.querySelector(".tool-approval-actions")!;
  expect(actions.children.map(button => button.textContent)).toEqual(["Reject with message", "Reject", "Approve"]);
});
