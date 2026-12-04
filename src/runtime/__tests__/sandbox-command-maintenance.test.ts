import { expect, test, vi } from "vitest";
import { acquireForSandboxCommand } from "../command-sandbox/host/command-maintenance.js";
import type { SandboxHostStatus } from "../command-sandbox/host/readiness.js";

const ready: SandboxHostStatus = {platform: "darwin", state: "ready", message: "Ready"};
function fixture() {
  return {
    acquire: vi.fn(async () => "guest lease"),
    autoUpdateEnabled: vi.fn(async () => true),
    maintain: vi.fn(async (): Promise<SandboxHostStatus> => ready),
  };
}

test("a healthy guest is acquired without consulting a preference or starting maintenance", async () => {
  const ops = fixture();
  await expect(acquireForSandboxCommand(undefined, ops)).resolves.toBe("guest lease");
  expect(ops.acquire).toHaveBeenCalledOnce();
  expect(ops.autoUpdateEnabled).not.toHaveBeenCalled();
  expect(ops.maintain).not.toHaveBeenCalled();
});

test.each(["sandbox_helper_update_required", "sandbox_update_verification_pending", "lima_not_running", "wsl_guest_stopped"])(
  "an enabled machine can recover a pre-dispatch %s and acquire once more", async reason => {
    const ops = fixture();
    ops.acquire.mockRejectedValueOnce(new Error(reason));
    await expect(acquireForSandboxCommand(undefined, ops)).resolves.toBe("guest lease");
    expect(ops.acquire).toHaveBeenCalledTimes(2);
    expect(ops.maintain).toHaveBeenCalledOnce();
  },
);

test.each(["disabled", "unreadable"])("a %s preference preserves the original error and never wakes a stopped guest", async pref => {
  const ops = fixture(), original = new Error("wsl_guest_stopped");
  ops.acquire.mockRejectedValue(original);
  if (pref === "disabled") ops.autoUpdateEnabled.mockResolvedValue(false);
  else ops.autoUpdateEnabled.mockRejectedValue(new Error("fixture preference is unreadable"));
  await expect(acquireForSandboxCommand(undefined, ops)).rejects.toBe(original);
  expect(ops.acquire).toHaveBeenCalledOnce();
  expect(ops.maintain).not.toHaveBeenCalled();
});

test.each(["guest_identity_invalid", "lima_config_changed", "sandbox_guest_platform_unsupported", "sandbox_guest_unavailable"])(
  "fails closed without requesting maintenance upon %s", async reason => {
    const ops = fixture(), original = new Error(reason);
    ops.acquire.mockRejectedValue(original);
    await expect(acquireForSandboxCommand(undefined, ops)).rejects.toBe(original);
    expect(ops.autoUpdateEnabled).not.toHaveBeenCalled();
    expect(ops.maintain).not.toHaveBeenCalled();
  },
);

test("failed maintenance exposes the status, and even successful maintenance cannot trigger a retry loop", async () => {
  const ops = fixture(), original = new Error("sandbox_helper_update_required");
  const failure: SandboxHostStatus = {platform: "darwin", state: "setup_required", message: "Check sandbox isolation."};
  ops.acquire.mockRejectedValue(original);
  ops.maintain.mockResolvedValueOnce(failure);
  await expect(acquireForSandboxCommand(undefined, ops)).rejects.toMatchObject({message: original.message, status: failure});
  expect(ops.acquire).toHaveBeenCalledOnce();
  ops.maintain.mockRejectedValueOnce(new Error("private maintenance error"));
  await expect(acquireForSandboxCommand(undefined, ops)).rejects.toBe(original);
  expect(ops.acquire).toHaveBeenCalledTimes(2);
  await expect(acquireForSandboxCommand(undefined, ops)).rejects.toBe(original);
  expect(ops.acquire).toHaveBeenCalledTimes(4);
  expect(ops.maintain).toHaveBeenCalledTimes(3);
});

test("a caller timing out leaves shared maintenance running and never reacquires or dispatches its command", async () => {
  const stop = new AbortController(), first = fixture(), second = fixture();
  first.acquire.mockRejectedValueOnce(new Error("lima_not_running"));
  second.acquire.mockRejectedValueOnce(new Error("lima_not_running"));
  let finish!: (value: SandboxHostStatus) => void;
  const shared = new Promise<SandboxHostStatus>(resolve => { finish = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  first.maintain.mockImplementation(() => { entered(); return shared; });
  second.maintain.mockReturnValue(shared);
  const dispatch = vi.fn();
  const expired = acquireForSandboxCommand(stop.signal, first).then(dispatch);
  const survivor = acquireForSandboxCommand(undefined, second);
  await waiting;
  const timeout = new DOMException("command expired", "TimeoutError");
  stop.abort(timeout);
  await expect(expired).rejects.toBe(timeout);
  expect(dispatch).not.toHaveBeenCalled();
  expect(first.acquire).toHaveBeenCalledOnce();
  finish(ready);
  await expect(survivor).resolves.toBe("guest lease");
  expect(second.acquire).toHaveBeenCalledTimes(2);
  expect(first.acquire).toHaveBeenCalledOnce();
});

test("cancellation before acquiring or while reading the preference never starts maintenance", async () => {
  const stop = new AbortController(), ops = fixture();
  stop.abort();
  await expect(acquireForSandboxCommand(stop.signal, ops)).rejects.toBe(stop.signal.reason);
  expect(ops.acquire).not.toHaveBeenCalled();
  const during = new AbortController();
  const reason = new DOMException("Command cancelled", "AbortError");
  ops.acquire.mockRejectedValueOnce(new Error("lima_not_running"));
  ops.autoUpdateEnabled.mockImplementation(async () => { during.abort(reason); return true; });
  await expect(acquireForSandboxCommand(during.signal, ops)).rejects.toBe(reason);
  expect(ops.maintain).not.toHaveBeenCalled();
});
