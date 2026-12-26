import { afterEach, beforeEach, expect, test, vi } from "vitest";

const host = vi.hoisted(() => ({
  trace: vi.fn(),
  run: vi.fn(), inspect: vi.fn(), record: vi.fn(), update: vi.fn(), previous: vi.fn(), hint: vi.fn(),
  register: vi.fn(), release: vi.fn(), idle: vi.fn(), prepare: vi.fn(),
  wslVersion: vi.fn(), policy: vi.fn(), recordPolicy: vi.fn(), preparePolicy: vi.fn(),
  begin: vi.fn(), pending: vi.fn(), verified: vi.fn(), automatic: vi.fn(), installed: vi.fn(), wake: vi.fn(), wslShell: vi.fn(),
}));
// This represents the same host storage across two independently loaded Runtimes.
const disk: {pending?: {target: string}; verified?: string; policy?: boolean} = {};
vi.mock("../observability/debug-logger.js", () => ({traceDebug: host.trace}));
vi.mock("../command-sandbox/host/process.js", () => ({hostHome: () => "/fixture", hostEnvironment: () => ({}), runHost: host.run}));
vi.mock("../command-sandbox/host/lima.js", () => ({
  limaShell: async () => ({file: "guest", args: [], env: {}}), prepareLima: host.prepare,
}));
vi.mock("../command-sandbox/host/wsl-version.js", () => ({
  assertWindowsWslVersion: host.wslVersion, minimumSandboxWslVersion: "2.9.3",
}));
vi.mock("../command-sandbox/host/wsl.js", () => ({wslShell: host.wslShell, prepareWsl: host.prepare}));
vi.mock("../command-sandbox/host/wsl-runtime-provider.js", () => ({usesManagedWindowsSandbox: () => false}));
vi.mock("../command-sandbox/host/helper-state.js", () => ({
  hasVerifiedWslPolicy: host.policy, recordVerifiedWslPolicy: host.recordPolicy,
  readHelperReceipt: async (id: string, passive: boolean) => ({
    digest: await host.verified(id, passive), pending: await host.pending(id),
    wslBinfmtPolicy: await host.policy(id, passive) ? 1 : undefined,
  }),
}));
vi.mock("../command-sandbox/host/bootstrap.js", () => ({
  packageGuest: async () => Buffer.from("current"), sha256: () => "current",
  guestNodeArgs: ["helper"], attestation: (_identity: string, digest: string) => digest,
}));
vi.mock("../command-sandbox/host/ownership.js", () => ({readIdentity: async () => "owned"}));
vi.mock("../command-sandbox/host/auto-update-preference.js", () => ({sandboxAutoUpdateEnabled: host.automatic}));
vi.mock("../command-sandbox/host/setup-lock.js", () => ({withSandboxSetupLock: async (_: string, operate: () => Promise<void>) => operate()}));
vi.mock("../command-sandbox/host/command-activity.js", () => ({registerSandboxCommand: host.register, assertSandboxCommandsIdle: host.idle}));
vi.mock("../command-sandbox/host/helper-update.js", () => ({
  inspectSandboxHelperUpdate: host.inspect, recordVerifiedSandboxHelper: host.record, updateSandboxHelper: host.update,
  previousSandboxHelperDigest: host.previous, readSandboxIdentityHint: host.hint,
  readPendingHelperUpdate: host.pending, beginSandboxHelperUpdate: host.begin, readVerifiedSandboxDigest: host.verified,
  pendingLimaSetup: async () => false, prepareExistingWslPolicy: host.preparePolicy,
  isExistingSandboxInstallation: host.installed, startExistingSandbox: host.wake,
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("process", {...process, platform: "darwin", arch: "arm64"});
  host.hint.mockResolvedValue("owned");
  host.previous.mockResolvedValue("prior");
  host.automatic.mockResolvedValue(false);
  host.installed.mockResolvedValue(true);
  host.register.mockResolvedValue(host.release);
  delete disk.pending;
  delete disk.verified;
  delete disk.policy;
  host.policy.mockImplementation(async () => Boolean(disk.policy));
  host.recordPolicy.mockImplementation(async () => { disk.policy = true; });
  host.pending.mockImplementation(async () => disk.pending);
  host.verified.mockImplementation(async () => disk.verified);
  host.inspect.mockImplementation(async () => Boolean(disk.verified && disk.verified !== "current"));
  host.begin.mockImplementation(async () => { disk.pending = {target: "current"}; });
  host.record.mockImplementation(async () => { disk.verified = "current"; delete disk.pending; });
});
afterEach(() => vi.unstubAllGlobals());

test("failed admission logs one safe host diagnostic before returning the generic error", async () => {
  const {HostOperationError} = await import("../command-sandbox/host/operation-diagnostics.js");
  const failure = new HostOperationError("guest_attestation", "host_operation_failed", 43, "ABOT_ATTEST_NODE");
  host.run.mockRejectedValue(Object.assign(failure, {cause: new Error("secret command /private/file")}));
  const {getManagedGuestInvocation} = await import("../command-sandbox/host/readiness.js");
  await expect(getManagedGuestInvocation(undefined, "web-request")).rejects.toThrow("sandbox_guest_unavailable");
  expect(host.trace).toHaveBeenCalledExactlyOnceWith("runtime.command_sandbox", "command.failed", {
    requestId: "web-request", stage: "acquire", code: "host_operation_failed",
    hostStage: "guest_attestation", exitCode: 43, osCode: "ABOT_ATTEST_NODE",
  });
  expect(host.release).toHaveBeenCalledOnce();
});

test.each([
  [new Error("lima_not_running"), "lima_not_running"],
  [Object.assign(new Error("open /private/file"), {code: "EACCES"}), "EACCES"],
])("admission preserves a known failure code despite a broken logger (%s)", async (error, code) => {
  host.trace.mockImplementation(() => { throw new Error("logger failed"); });
  host.register.mockRejectedValue(error);
  const {getManagedGuestInvocation} = await import("../command-sandbox/host/readiness.js");
  await expect(getManagedGuestInvocation()).rejects.toThrow("sandbox_guest_unavailable");
  expect(host.trace).toHaveBeenCalledExactlyOnceWith("runtime.command_sandbox", "command.failed", {stage: "acquire", code});
});

test("cancelled admission never records a sandbox failure", async () => {
  const stop = new AbortController();
  const reason = new Error("private cancellation reason");
  host.register.mockImplementation(async () => {
    stop.abort(reason);
    throw stop.signal.reason;
  });
  const {getManagedGuestInvocation} = await import("../command-sandbox/host/readiness.js");
  await expect(getManagedGuestInvocation(stop.signal)).rejects.toBe(reason);
  expect(host.trace).not.toHaveBeenCalled();
});

test("Home identifies an existing update immediately after restart without opening the guest", async () => {
  host.inspect.mockResolvedValue(true);
  const {readPassiveSandboxPreparation} = await import("../command-sandbox/host/readiness.js");
  await expect(readPassiveSandboxPreparation()).resolves.toMatchObject({state: "checked", status: {updateAvailable: true}});
  expect(host.run).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  expect(host.record).not.toHaveBeenCalled();
  host.inspect.mockResolvedValue(false);
  await expect(readPassiveSandboxPreparation()).resolves.toEqual({state: "idle"});
});

test.each([true, false])("a failed command requires a proven older helper to recommend an update (matches %s)", async matches => {
  const {HostOperationError} = await import("../command-sandbox/host/operation-diagnostics.js");
  const failure = new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
  host.run.mockImplementation(async (_command, {input, stage}) => {
    expect(stage).toBe("guest_attestation");
    if (input.toString() === "prior" && matches) return "1700";
    throw failure;
  });
  const {getManagedGuestInvocation, readPassiveSandboxPreparation} = await import("../command-sandbox/host/readiness.js");
  await expect(getManagedGuestInvocation()).rejects.toThrow(matches ? "sandbox_helper_update_required" : "sandbox_guest_unavailable");
  expect(host.release).toHaveBeenCalledOnce();
  expect(host.run).toHaveBeenCalledTimes(2);
  const event = await readPassiveSandboxPreparation();
  expect(event.state === "checked" && event.status.updateAvailable === true).toBe(matches);
  expect(host.record).not.toHaveBeenCalled();
});

test("setup cannot substitute for an update, and an active command keeps the update retryable", async () => {
  host.inspect.mockResolvedValue(true);
  host.run.mockRejectedValue(new Error("lima_not_running"));
  host.idle.mockRejectedValue(new Error("sandbox_commands_active"));
  const {setupSandboxHost, updateSandboxHost} = await import("../command-sandbox/host/readiness.js");
  await expect(setupSandboxHost()).resolves.toMatchObject({updateAvailable: true});
  await expect(updateSandboxHost()).resolves.toMatchObject({updateAvailable: true, message: expect.stringContaining("command is running")});
  expect(host.update).not.toHaveBeenCalled();
  expect(host.prepare).not.toHaveBeenCalled();
});

test("failed isolation after replacement survives a Runtime restart and blocks commands until a verified retry", async () => {
  disk.verified = "prior";
  host.update.mockImplementation(async () => { expect(disk.pending).toEqual({target: "current"}); });
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "failed" : "1700");
  const first = await import("../command-sandbox/host/readiness.js");
  await expect(first.updateSandboxHost()).resolves.toMatchObject({state: "setup_required", updateAvailable: true});
  expect(host.update).toHaveBeenCalledOnce();
  expect(host.record).not.toHaveBeenCalled();
  expect(disk.pending).toEqual({target: "current"});

  vi.resetModules();
  const restarted = await import("../command-sandbox/host/readiness.js");
  host.run.mockClear();
  await expect(restarted.getManagedGuestInvocation()).rejects.toThrow();
  expect(host.run).not.toHaveBeenCalled();
  await expect(restarted.describeSandboxHost()).resolves.toMatchObject({state: "setup_required"});
  expect(host.record).not.toHaveBeenCalled();
  expect(disk.pending).toBeDefined();

  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  await expect(restarted.updateSandboxHost()).resolves.toMatchObject({state: "ready"});
  expect(host.record).toHaveBeenCalledExactlyOnceWith("owned", Buffer.from("current"));
  expect(disk.pending).toBeUndefined();
  expect(disk.verified).toBe("current");
  expect(restarted.readSandboxPreparation()).toMatchObject({state: "finished", operation: "update", status: {state: "ready"}});
  const invocation = await restarted.getManagedGuestInvocation();
  expect("file" in invocation && invocation.file).toBe("guest");
  await invocation.release();
});

test("Check setup can recover a current pending update only after a successful probe and durable receipt", async () => {
  disk.pending = {target: "current"};
  disk.verified = "prior";
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  host.record.mockRejectedValueOnce(new Error("failed fixture receipt write"));
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.setupSandboxHost()).resolves.toMatchObject({state:"setup_required", updateAvailable: true});
  expect(host.record).not.toHaveBeenCalled();
  expect(host.prepare).not.toHaveBeenCalled();
  await expect(api.describeSandboxHost()).resolves.toMatchObject({state: "setup_required"});
  expect(host.register).toHaveBeenCalledOnce();
  expect(host.release).toHaveBeenCalledOnce();
  expect(host.record).toHaveBeenCalledOnce();
  expect(disk.pending).toBeDefined();
  host.run.mockClear();
  await expect(api.getManagedGuestInvocation()).rejects.toThrow();
  expect(host.run).not.toHaveBeenCalled();
  await expect(api.describeSandboxHost()).resolves.toMatchObject({state: "ready"});
  expect(host.run.mock.calls.map(([, options]) => options.stage)).toEqual(["guest_attestation", "guest_readiness"]);
  expect(disk.pending).toBeUndefined();
  expect(disk.verified).toBe("current");
  expect(host.update).not.toHaveBeenCalled();
  const invocation = await api.getManagedGuestInvocation();
  await invocation.release();
});

test("a different Runtime version cannot clear the pending target when checking or preparing", async () => {
  disk.pending = {target: "other-version"};
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  const api = await import("../command-sandbox/host/readiness.js");
  for (const check of [api.describeSandboxHost, api.setupSandboxHost])
    await expect(check()).resolves.toMatchObject({state: "setup_required", updateAvailable: true});
  await expect(api.getManagedGuestInvocation()).rejects.toThrow();
  expect(host.record).not.toHaveBeenCalled();
  expect(disk.pending).toEqual({target: "other-version"});
  expect(host.prepare).not.toHaveBeenCalled();
});

test("if the pending marker cannot be saved, updating stops before changing the installed helper", async () => {
  disk.verified = "prior";
  host.begin.mockRejectedValueOnce(new Error("failed fixture marker write"));
  const {updateSandboxHost} = await import("../command-sandbox/host/readiness.js");
  await expect(updateSandboxHost()).resolves.toMatchObject({state:"setup_required"});
  expect(host.update).not.toHaveBeenCalled();
  expect(host.record).not.toHaveBeenCalled();
  expect(disk.verified).toBe("prior");
});

test("a verified update by another Runtime clears a previously cached update hint without a guest probe", async () => {
  disk.pending = {target:"current"};
  disk.verified = "prior";
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.getManagedGuestInvocation()).rejects.toThrow();
  await expect(api.readPassiveSandboxPreparation()).resolves.toMatchObject({status:{updateAvailable:true}});
  disk.verified = "current";
  delete disk.pending;
  const after = await api.readPassiveSandboxPreparation();
  expect(after.state === "idle" || ("status" in after && after.status.state === "ready")).toBe(true);
  expect(host.run).not.toHaveBeenCalled();
  expect(host.record).not.toHaveBeenCalled();
});

test("a transient maintenance lock cannot replace the last known good result", async () => {
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.describeSandboxHost()).resolves.toMatchObject({state:"ready"});
  host.run.mockClear();
  host.register.mockRejectedValueOnce(new Error("sandbox_setup_busy"));
  await expect(api.getManagedGuestInvocation()).rejects.toThrow();
  expect(host.run).not.toHaveBeenCalled();
  await expect(api.readPassiveSandboxPreparation()).resolves.toMatchObject({status:{state:"ready"}});
  const invocation = await api.getManagedGuestInvocation();
  await invocation.release();
});

test("an opted-in Runtime updates a proven old helper before returning the command's guest lease", async () => {
  disk.verified = "prior";
  host.automatic.mockResolvedValue(true);
  const {HostOperationError} = await import("../command-sandbox/host/operation-diagnostics.js");
  let installed = "prior";
  host.run.mockImplementation(async (_call, {input, stage}) => {
    if (stage === "guest_readiness") return "ready";
    if (input.toString() === installed) return "1700";
    throw new HostOperationError("guest_attestation", "host_operation_failed", 1, "ABOT_ATTEST_HELPER");
  });
  host.update.mockImplementation(async () => { expect(disk.pending?.target).toBe("current"); installed = "current"; });
  const api = await import("../command-sandbox/host/readiness.js");
  const invocation = await api.getManagedGuestInvocation();
  expect(host.update).toHaveBeenCalledOnce();
  expect(disk.pending).toBeUndefined();
  expect(disk.verified).toBe("current");
  expect("file" in invocation && invocation.file).toBe("guest");
  await invocation.release();
});

test("startup maintenance respects consent, refuses a missing install, skips a healthy guest, and updates a stale helper without a command", async () => {
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toBeUndefined();
  expect(host.installed).not.toHaveBeenCalled();
  host.automatic.mockResolvedValue(true);
  host.installed.mockResolvedValueOnce(false);
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toBeUndefined();
  expect(host.inspect).not.toHaveBeenCalled();
  disk.verified = "current";
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toBeUndefined();
  expect(host.wake).not.toHaveBeenCalled();
  expect(host.run).not.toHaveBeenCalled();

  disk.verified = "prior";
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toMatchObject({state:"ready"});
  expect(host.update).toHaveBeenCalledOnce();
  expect(host.run.mock.calls.map(([, options]) => options.stage)).toEqual(["guest_attestation", "guest_readiness"]);
  expect(host.update.mock.invocationCallOrder[0]).toBeLessThan(host.run.mock.invocationCallOrder[0]!);
  expect(disk.verified).toBe("current");
  expect(host.register).not.toHaveBeenCalled();
  vi.resetModules();
  host.run.mockClear();
  const next = await import("../command-sandbox/host/readiness.js");
  await expect(next.runAutomaticSandboxMaintenance()).resolves.toBeUndefined();
  expect(host.run).not.toHaveBeenCalled();
  expect(host.wake).not.toHaveBeenCalled();
});

function sleepingWsl() {
  vi.stubGlobal("process", {...process, platform: "win32"});
  let awake = false;
  host.wslShell.mockImplementation(async (_identity, _signal, runningOnly) => {
    if (runningOnly && !awake) throw new Error("wsl_guest_stopped");
    awake = true;
    return {file: "wsl-test", args: [], env: {}};
  });
  host.preparePolicy.mockImplementation(async () => { awake = true; return disk.verified === "prior" ? "previous" : "current"; });
  host.prepare.mockImplementation(async () => { awake = true; });
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  return () => awake;
}

test("a prepared Windows guest wakes for a command with automatic updates disabled", async () => {
  const awake = sleepingWsl();
  disk.verified = "current";
  disk.policy = true;
  const api = await import("../command-sandbox/host/readiness.js");
  const lease = await api.getManagedGuestInvocation();
  expect(awake()).toBe(true);
  expect(host.wslShell).toHaveBeenCalledExactlyOnceWith("owned", undefined, false);
  expect(host.run.mock.calls.map(([, options]) => options.stage)).toEqual(["guest_attestation"]);
  expect(host.register.mock.invocationCallOrder[0]).toBeLessThan(host.wslShell.mock.invocationCallOrder[0]!);
  expect(host.release).not.toHaveBeenCalled();
  await lease.release();
  expect(host.release).toHaveBeenCalledOnce();
  expect(host.update).not.toHaveBeenCalled();
  expect(host.begin).not.toHaveBeenCalled();
  expect(host.prepare).not.toHaveBeenCalled();
});

test("passive and live Windows status leave a prepared current guest asleep", async () => {
  const awake = sleepingWsl();
  disk.verified = "current";
  disk.policy = true;
  const api = await import("../command-sandbox/host/readiness.js");
  await api.readPassiveSandboxPreparation();
  expect(host.wslShell).not.toHaveBeenCalled();
  const status = await api.describeSandboxHost();
  expect(status).toMatchObject({state: "ready", message: expect.stringContaining("will wake")});
  expect(host.wslShell).toHaveBeenCalledExactlyOnceWith("owned", undefined, true);
  expect(await api.readPassiveSandboxPreparation()).toMatchObject({state: "checked", status});
  expect(awake()).toBe(false);
  expect(host.run).not.toHaveBeenCalled();
  expect(host.record).not.toHaveBeenCalled();
});

test.each(["fresh", "legacy", "policy-only", "untrusted"])("%s Windows receipts never authorize command cold-start", async kind => {
  const awake = sleepingWsl();
  if (kind === "legacy" || kind === "untrusted") disk.verified = "current";
  if (kind === "policy-only") disk.policy = true;
  if (kind === "untrusted") host.policy.mockRejectedValue(new Error("host_storage_untrusted"));
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.getManagedGuestInvocation()).rejects.toThrow();
  expect(awake()).toBe(false);
  expect(host.release).toHaveBeenCalledOnce();
  expect(host.run).not.toHaveBeenCalled();
  expect(host.wake).not.toHaveBeenCalled();
  expect(host.prepare).not.toHaveBeenCalled();
  expect(host.preparePolicy).not.toHaveBeenCalled();
});

test.each(["darwin", "linux"])("%s command admission stays on its existing platform", async platform => {
  vi.stubGlobal("process", {...process, platform, getuid: () => 1700});
  host.run.mockResolvedValue("1700");
  const api = await import("../command-sandbox/host/readiness.js");
  const lease = await api.getManagedGuestInvocation();
  expect(lease).toMatchObject({ file: platform === "darwin" ? "guest" : "/usr/bin/env" });
  await lease.release();
  expect(host.wslShell).not.toHaveBeenCalled();
  expect(host.policy).not.toHaveBeenCalled();
  expect(host.wake).not.toHaveBeenCalled();
});

test.each(["stale", "pending"])("a %s Windows helper cannot run commands and reports an update while asleep", async kind => {
  const awake = sleepingWsl();
  disk.verified = "prior";
  disk.policy = true;
  if (kind === "pending") disk.pending = {target: "current"};
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.readPassiveSandboxPreparation()).resolves.toMatchObject({status: {updateAvailable: true}});
  await expect(api.describeSandboxHost()).resolves.toMatchObject({state: "setup_required", updateAvailable: true});
  expect(awake()).toBe(false);
  await expect(api.getManagedGuestInvocation()).rejects.toThrow(kind === "pending" ?
    "sandbox_update_verification_pending" : "sandbox_helper_update_required");
  expect(awake()).toBe(false);
  expect(host.run).not.toHaveBeenCalled();
  expect(host.release).toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  expect(host.begin).not.toHaveBeenCalled();
});

test.each(["current", "stale", "pending"])("only explicit Prepare migrates the Windows policy with a %s helper", async kind => {
  const awake = sleepingWsl();
  disk.verified = kind === "current" ? "current" : "prior";
  if (kind === "pending") disk.pending = {target: "current"};
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.readPassiveSandboxPreparation()).resolves.toMatchObject({status: {
    state: "setup_required", message: expect.stringContaining("Prepare sandbox"),
  }});
  expect(awake()).toBe(false);
  expect(host.preparePolicy).not.toHaveBeenCalled();
  const status = await api.setupSandboxHost();
  expect(host.preparePolicy).toHaveBeenCalledExactlyOnceWith("owned", Buffer.from("current"));
  expect(host.idle.mock.invocationCallOrder[0]).toBeLessThan(host.preparePolicy.mock.invocationCallOrder[0]!);
  expect(host.preparePolicy.mock.invocationCallOrder[0]).toBeLessThan(host.recordPolicy.mock.invocationCallOrder[0]!);
  expect(host.recordPolicy).toHaveBeenCalledExactlyOnceWith("owned");
  expect(host.prepare).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  expect(host.begin).not.toHaveBeenCalled();
  if (kind === "current") {
    expect(status).toMatchObject({state: "ready"});
    expect(host.run.mock.calls.map(([, options]) => options.stage)).toEqual(["guest_attestation", "guest_readiness"]);
  } else {
    expect(status).toMatchObject({state: "setup_required", updateAvailable: true});
    expect(disk.verified).toBe("prior");
    expect(host.record).not.toHaveBeenCalled();
    expect(host.run).not.toHaveBeenCalled();
    if (kind === "pending") expect(disk.pending).toEqual({target: "current"});
  }
});

test("explicit Prepare recognizes a previous helper even when the installation predates helper receipts", async () => {
  sleepingWsl();
  host.preparePolicy.mockResolvedValueOnce("previous");
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.setupSandboxHost()).resolves.toMatchObject({state: "setup_required", updateAvailable: true});
  expect(host.recordPolicy).toHaveBeenCalledExactlyOnceWith("owned");
  expect(host.prepare).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  expect(disk.verified).toBeUndefined();
});

test.each(["fresh", "partial", "digest", "pending", "policy"])("incomplete WSL setup respects existing %s state", async kind => {
  sleepingWsl();
  if (kind === "fresh") host.installed.mockResolvedValue(false);
  if (kind === "digest") disk.verified = "current";
  if (kind === "pending") disk.pending = {target: "current"};
  if (kind === "policy") disk.policy = true;
  host.preparePolicy.mockResolvedValue("incomplete");
  const api = await import("../command-sandbox/host/readiness.js");
  const status = await api.setupSandboxHost();
  if (kind === "fresh" || kind === "partial") {
    expect(status.state).toBe("ready");
    expect(host.prepare).toHaveBeenCalledOnce();
  } else {
    expect(status.state).toBe("setup_required");
    expect(host.prepare).not.toHaveBeenCalled();
    expect(host.record).not.toHaveBeenCalled();
  }
  expect(host.preparePolicy).toHaveBeenCalledTimes(kind === "fresh" ? 0 : 1);
  expect(host.recordPolicy).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
});

test("opted-in startup cannot migrate or wake a Windows installation predating the policy receipt", async () => {
  const awake = sleepingWsl();
  host.automatic.mockResolvedValue(true);
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toMatchObject({state: "setup_required", message: expect.stringContaining("Prepare sandbox")});
  expect(awake()).toBe(false);
  expect(host.wake).not.toHaveBeenCalled();
  expect(host.wslShell).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  expect(host.preparePolicy).not.toHaveBeenCalled();
  expect(host.recordPolicy).not.toHaveBeenCalled();
  expect(disk.verified).toBeUndefined();
});

test("automatic maintenance reports active commands for retry without caching a permanent failure", async () => {
  disk.verified = "prior";
  host.automatic.mockResolvedValue(true);
  host.idle.mockRejectedValueOnce(new Error("sandbox_commands_active"));
  host.run.mockImplementation(async (_call, {stage}) => stage === "guest_readiness" ? "ready" : "1700");
  const api = await import("../command-sandbox/host/readiness.js");
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toMatchObject({busy:true});
  expect(api.readSandboxPreparation()).toEqual({state:"idle"});
  expect(host.begin).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  await expect(api.runAutomaticSandboxMaintenance()).resolves.toMatchObject({state:"ready"});
  expect(disk.verified).toBe("current");
});

test("Prepare reports an old Windows WSL version before touching a previously prepared installation", async () => {
  vi.stubGlobal("process", {...process, platform: "win32", arch: "x64"});
  host.wslVersion.mockRejectedValue(new Error("wsl_update_required"));
  const {setupSandboxHost} = await import("../command-sandbox/host/readiness.js");
  await expect(setupSandboxHost()).resolves.toMatchObject({state: "setup_required", message: expect.stringContaining("2.9.3")});
  expect(host.wslShell).not.toHaveBeenCalled();
  expect(host.preparePolicy).not.toHaveBeenCalled();
  expect(host.prepare).not.toHaveBeenCalled();
});
