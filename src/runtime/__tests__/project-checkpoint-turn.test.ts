import { afterEach, expect, test, vi } from "vitest";
import type { SessionRecord } from "../../sessions/types.js";
import type { LocalPendingToolApproval } from "../local-host/request-approval-contracts.js";
import * as checkpoints from "../project-checkpoints/capture.js";
import type { RuntimeProject } from "../projects/contracts.js";
import { createExecApprovalScript } from "./support/exec-sensitive-approval-script.js";
import { createModelPluginRequestFixture } from "./support/model-plugin-request-fixture.js";

afterEach(() => vi.restoreAllMocks());

test("the first project turn awaits capture, resumes after restart, and captures anew on the next turn", async () => {
  const fixture = await createModelPluginRequestFixture("execution-agent-v1");
  const capture = vi.spyOn(checkpoints, "captureProjectCheckpoint");
  const sessionId = "checkpoint-session";
  let release!: () => void;
  capture.mockImplementationOnce(() => new Promise((resolve) => {
    release = () => resolve(null);
  }));
  try {
    const initial = await fixture.start();
    const project = await initial.call("projects.create", [{
      directory: fixture.config.paths.rootDir,
    }], fixture.peer) as RuntimeProject;
    await initial.call("sessions.getOrCreateSession", [sessionId, { project }], fixture.peer);
    const parked = fixture.run(initial, sessionId, "restricted", "allowed_effect", true);
    try {
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      expect(capture.mock.calls[0]![0]).toMatchObject({
        sessionId, requestId: sessionId, runtimeDir: fixture.config.paths.runtimeDir,
        project: { id: project.id, directory: project.directory },
        protectedPaths: expect.arrayContaining([fixture.config.paths.sessionsDir, fixture.config.requestRunner.configPath]),
      });
      expect(fixture.scripts.get(sessionId)!.invoke).not.toHaveBeenCalled();
      expect(fixture.effects.allowed).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
    expect(await parked).toMatchObject({ kind: "awaiting_approval" });
    await initial.stop();
    await initial.whenIdle?.();

    const restarted = await fixture.start();
    const [approval] = await restarted.call("request.approvals", [sessionId], fixture.peer) as LocalPendingToolApproval[];
    expect(await restarted.call("request.approval.decide", [{
      sessionId, requestId: sessionId, approvalId: approval!.request.approvalId,
      ...approval!.wait!, commandId: "checkpoint-approve", approved: true,
    }], fixture.peer)).toEqual({ accepted: true });
    await restarted.whenIdle?.();
    expect(fixture.effects.allowed).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledOnce();

    const requestId = "next-project-turn";
    capture.mockRejectedValueOnce(new Error("private-storage-path"));
    fixture.scripts.set(requestId, createExecApprovalScript("execution-agent-v1",
      [{ capabilityId: "allowed_effect", controls: {} }], "fixture"));
    await restarted.call("request.run", [{
      type: "run_request", sessionId, requestId, text: "Perform one fixture effect.",
      agentMode: "reasoning", toolPermissionMode: "full_access",
    }], fixture.peer);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]![0]).toMatchObject({ requestId, sessionId });
    expect(fixture.effects.allowed).toHaveBeenCalledTimes(2);
    const session = await restarted.call("sessions.getSessionById", [sessionId], fixture.peer) as SessionRecord;
    const turn = session.requests?.find((entry) => entry.requestId === requestId);
    expect(turn?.status).toBe("completed");
    const warning = turn?.events.find((event) => event.payload.name === "project.checkpoint.unavailable");
    expect(warning?.payload).toMatchObject({ sessionId, message: expect.any(String) });
    expect(JSON.stringify(warning)).not.toContain("private-storage-path");

    await fixture.run(restarted, "ordinary-conversation", "restricted");
    expect(fixture.effects.allowed).toHaveBeenCalledTimes(3);
    expect(capture).toHaveBeenCalledTimes(2);
  } finally {
    release?.();
    await fixture.dispose();
  }
}, 15000);
