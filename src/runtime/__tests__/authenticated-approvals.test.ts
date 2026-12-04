import { expect, test, vi } from "vitest";
import { createAuthenticatedApprovals } from "../../bridge/authenticated-approvals.js";

const request = { requestId: "request", approvalId: "approval", call: { tool: "fixture", params: {} } };

test("a replacement authenticated controller can decide earlier pending work exactly once", async () => {
  const approvals = createAuthenticatedApprovals();
  const settled = vi.fn();
  const result = approvals.controller().requestToolApproval(request).then(settled);
  approvals.controller();
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  approvals.decide({ approvalId: request.approvalId, approved: true });
  await result;
  expect(settled).toHaveBeenCalledWith({ approved: true, reason: undefined });
  expect(() => approvals.decide({ approvalId: request.approvalId, approved: true })).toThrow("approval_not_pending");
  approvals.stop();
});

test("legacy decision cannot bypass durable approval identity and whole bridge stop cancels pending work", async () => {
  const approvals = createAuthenticatedApprovals();
  const result = approvals.controller(false).requestToolApproval(request);
  expect(() => approvals.decide({ approvalId: request.approvalId, approved: true })).toThrow("approval_not_pending");
  approvals.stop();
  await expect(result).resolves.toMatchObject({ approved: false });
  await expect(approvals.controller().requestToolApproval(request)).resolves.toMatchObject({ approved: false });
});

test("aborting an old callback cannot remove its replacement approval callback", async () => {
  const approvals = createAuthenticatedApprovals();
  const abort = new AbortController();
  const old = approvals.controller().requestToolApproval(request, { abortSignal: abort.signal });
  const fresh = approvals.controller().requestToolApproval(request);
  abort.abort();
  await expect(old).resolves.toMatchObject({ approved: false });
  approvals.decide({ approvalId: request.approvalId, approved: true });
  await expect(fresh).resolves.toMatchObject({ approved: true });
  approvals.stop();
});
