import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { runManagedGuest } from "../command-sandbox/bridge/client.js";
import { traceSandboxFailure } from "../command-sandbox/host/command-diagnostics.js";
import { HostOperationError } from "../command-sandbox/host/operation-diagnostics.js";
import { getManagedGuestInvocation } from "../command-sandbox/host/readiness.js";
import { startIsolatedCommand } from "../command-sandbox/start.js";

const trace = vi.hoisted(() => vi.fn());
vi.mock("../observability/debug-logger.js", () => ({traceDebug: trace}));
vi.mock("../command-sandbox/host/readiness.js", () => ({getManagedGuestInvocation: vi.fn()}));
vi.mock("../command-sandbox/bridge/client.js", () => ({runManagedGuest: vi.fn()}));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

test.each([
  ["start", new Error("sandbox_workspace_file_limit"), "sandbox_workspace_file_limit"],
  ["execution", new Error("sandbox_guest_execution_failed"), "sandbox_guest_execution_failed"],
  ["writeback", new Error("sandbox_sync_destination_omitted"), "sandbox_sync_destination_omitted"],
  ["writeback", Object.assign(new Error("open /private/file"), {code: "EEXIST"}), "EEXIST"],
  ["start", Object.assign(new Error("mkdir /private/folder"), {code: "EACCES"}), "EACCES"],
] as const)("records only a known %s diagnostic and request correlation (%s)", async (stage, error, code) => {
  await traceSandboxFailure(stage, error, "web-123-sample");
  expect(trace).toHaveBeenCalledExactlyOnceWith("runtime.command_sandbox", "command.failed", {
    stage, code, requestId: "web-123-sample",
  });
});

test("unknown codes, messages, paths, command text and nested causes stay private", async () => {
  const error = Object.assign(new Error("sandbox_private_token", {cause: new Error("EACCES")}), {
    code: "EPRIVATE", command: "cat /private/secret", path: "/private/secret",
  });
  await traceSandboxFailure("execution", error, "bad\nrequest /private");
  expect(trace).toHaveBeenCalledExactlyOnceWith("runtime.command_sandbox", "command.failed", {
    stage: "execution", code: "unknown",
  });
});

test("host diagnostics do not trust mutable Error fields", async () => {
  const error = new HostOperationError("lima_start", "host_operation_timed_out", 2);
  Object.assign(error, {osCode: "personal data", message: "spawn /private/secret", exitCode: "secret"});
  await traceSandboxFailure("acquire", error);
  expect(trace).toHaveBeenCalledExactlyOnceWith("runtime.command_sandbox", "command.failed", {
    stage: "acquire", hostStage: "lima_start", code: "unknown",
  });
});

test("cancellation and the standalone companion never use the Runtime logger", async () => {
  await traceSandboxFailure("execution", new DOMException("cancelled", "AbortError"));
  await traceSandboxFailure("start", new Error("sandbox_workspace_aborted"));
  vi.stubGlobal("__ABOT_COMPANION_SANDBOX_GUEST__", "bundled");
  await traceSandboxFailure("writeback", new Error("sandbox_sync_destination_omitted"));
  expect(trace).not.toHaveBeenCalled();
});

test.each([
  ["start", "sandbox_workspace_cwd_unavailable"],
  ["execution", "sandbox_guest_execution_failed"],
  ["writeback", "EEXIST"],
] as const)("a failed command traces the %s stage exactly once and releases its lease", async (stage, code) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-command-trace-")));
  const host = {stateDir: join(root, "state"), workspaceDir: root, agentWorkDir: root};
  const release = vi.fn(async () => {});
  vi.mocked(getManagedGuestInvocation).mockResolvedValue({file: "fixture", args: [], env: {}, release});
  const collision = Object.assign(new Error("open /private/target"), {code: "EEXIST"});
  const assertSessionLive = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(collision);
  vi.mocked(runManagedGuest).mockImplementation(() => ({
    stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
    completion: stage === "execution" ? Promise.reject(new Error(code)) : Promise.resolve({
      exitCode: 0, omitted: 0, changes: [{path: "private.txt", after: "private", executable: false}],
    }),
  }));
  try {
    const request = {command: "private command", cwd: stage === "start" ? "missing" : ".", timeoutMs: 30_000};
    const run = startIsolatedCommand(request, undefined, host, undefined, "session", assertSessionLive, "web-123")
      .then(child => child.completion);
    if (stage === "writeback") await expect(run).rejects.toBe(collision);
    else await expect(run).rejects.toThrow(code);
    expect(getManagedGuestInvocation).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), "web-123");
    expect(release).toHaveBeenCalledOnce();
    expect(trace).toHaveBeenCalledExactlyOnceWith("runtime.command_sandbox", "command.failed", {
      stage, code, requestId: "web-123",
    });
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
