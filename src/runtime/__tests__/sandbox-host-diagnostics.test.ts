import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runHost } from "../command-sandbox/host/process.js";
import { verifyWslBinfmtPolicy } from "../command-sandbox/host/wsl-binfmt.js";
import { attestation } from "../command-sandbox/host/bootstrap.js";
import { describeSandboxHost } from "../command-sandbox/host/readiness.js";
import { readIdentity } from "../command-sandbox/host/ownership.js";
import { describeHostOperationError, HostOperationError, reportedHostOsError } from "../command-sandbox/host/operation-diagnostics.js";

vi.mock("../command-sandbox/host/wsl-runtime-provider.js", () => ({usesManagedWindowsSandbox: () => false}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
vi.mock("../command-sandbox/host/ownership.js", async importOriginal => ({
  ...await importOriginal<typeof import("../command-sandbox/host/ownership.js")>(), readIdentity: vi.fn(),
}));
beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

function processFixture(options: Parameters<typeof runHost>[1] = { stage: "wsl_import" }) {
  const stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const result = runHost({ file: "safe-test-program", args: [], env: {} }, options);
  return { child, stdout, stderr, result };
}

test("successful host invocations preserve stdout and drain stderr without returning it", async () => {
  const f = processFixture();
  f.stdout.write("expected output\n");
  f.stderr.write("private diagnostic that must not become stdout");
  f.child.emit("close", 0);
  await expect(f.result).resolves.toBe("expected output\n");
  expect(spawn).toHaveBeenCalledWith("safe-test-program", [], expect.objectContaining({
    shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  }));
});

test.each(["utf8", "utf16le"] as const)("decodes the WSL product version in %s before parsing", async encoding => {
  const f = processFixture({stage: "wsl_version"});
  const output = "\uFEFFWSL 版本： 2.9.3.1024\r\n";
  const bytes = Buffer.from(output, encoding);
  f.stdout.write(bytes.subarray(0, 7));
  f.stdout.write(bytes.subarray(7));
  f.child.emit("close", 0);
  await expect(f.result).resolves.toBe(output);
});

test.each(["utf8", "utf16le"] as const)("failed WSL stdout in %s retains only the observed OS error and unsigned exit code", async encoding => {
  const f = processFixture();
  const result = f.result.catch(error => error);
  const bytes = Buffer.from("\uFEFF{Application Error} private exception at C:\\Users\\private-name\\secret\r\n" +
    "Error code: Wsl/Service/ERROR_UNHANDLED_EXCEPTION\r\n", encoding);
  // Boundaries intentionally split a UTF-16 code unit and the error identifier.
  f.stdout.write(bytes.subarray(0, 19));
  f.stdout.write(bytes.subarray(19, bytes.length - 11));
  f.stdout.write(bytes.subarray(bytes.length - 11));
  f.stderr.write("TOKEN=private-token");
  f.child.emit("close", 4294967295);
  const error = await result;
  expect(error).toMatchObject({ name: "HostOperationError", message: "host_operation_failed", stage: "wsl_import",
    exitCode: 4294967295, osCode: "ERROR_UNHANDLED_EXCEPTION" });
  expect(describeHostOperationError(error)).toBe("Sandbox preparation stopped while importing the WSL distribution " +
    "(exit 4294967295; ERROR_UNHANDLED_EXCEPTION).");
  const serialized = JSON.stringify(error) + String(error) + describeHostOperationError(error);
  for (const secret of ["private-name", "private-token", "Users", "Application Error"]) expect(serialized).not.toContain(secret);
});

test("UTF-16 stderr is inspected but unrecognized codes and path-shaped input are never surfaced", async () => {
  const f = processFixture({ stage: "guest_bootstrap" });
  const result = f.result.catch(error => error);
  f.stderr.write(Buffer.from("Error code: Wsl/Service/RegisterDistro/0x80070005\r\nprivate text", "utf16le"));
  f.child.emit("close", 1);
  expect(await result).toMatchObject({ stage: "guest_bootstrap", exitCode: 1, osCode: "0x80070005" });
  for (const input of ["Error code: Wsl/Service/PRIVATE_TOKEN", "Error code: 0xdeadbeef", "C:/private/0x80070005",
    "Error code: ERROR_UNHANDLED_EXCEPTION_private", "Error code: Wsl/Service/ERROR_UNHANDLED_EXCEPTION/private"]) {
    expect(reportedHostOsError([Buffer.from(input)])).toBeUndefined();
  }
  const unknown = new HostOperationError("guest_attestation", "host_operation_failed", 1, "private text");
  expect(describeHostOperationError(unknown)).toBe("Sandbox preparation stopped while verifying the sandbox guest (exit 1).");
});

test("stdout retains its existing output budget while diagnostic stderr is bounded independently", async () => {
  const f = processFixture();
  const result = f.result.catch(error => error);
  f.stdout.write(Buffer.alloc(1024 * 1024));
  f.stderr.write(Buffer.alloc(2 * 1024 * 1024));
  expect(f.child.kill).not.toHaveBeenCalled();
  f.stdout.write(Buffer.from("overflow"));
  f.stdout.write(Buffer.from("more overflow"));
  expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  f.child.emit("close", null);
  expect(await result).toMatchObject({ message: "host_output_exceeded", stage: "wsl_import", exitCode: null });
});

test("untagged host operations drain stderr floods without changing successful stdout", async () => {
  const f = processFixture({});
  f.stderr.write(Buffer.alloc(2 * 1024 * 1024));
  f.stdout.write("result");
  f.child.emit("close", 0);
  await expect(f.result).resolves.toBe("result");
  expect(f.child.kill).not.toHaveBeenCalled();
});

test("stderr diagnostics stop retaining data after the bounded sample", async () => {
  const f = processFixture();
  const result = f.result.catch(error => error);
  f.stderr.write(Buffer.alloc(64 * 1024, 32));
  f.stderr.write("\nError code: Wsl/Service/ERROR_UNHANDLED_EXCEPTION\n");
  f.child.emit("close", 1);
  expect(await result).toMatchObject({ stage: "wsl_import", exitCode: 1, osCode: undefined });
  expect(f.child.kill).not.toHaveBeenCalled();
});

test("timeout remains enforced and carries a bounded stage diagnostic", async () => {
  vi.useFakeTimers();
  const f = processFixture({ timeout: 25, stage: "guest_readiness" });
  const result = f.result.catch(error => error);
  await vi.advanceTimersByTimeAsync(25);
  expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  f.child.emit("close", null);
  expect(describeHostOperationError(await result)).toBe("Sandbox preparation stopped while checking sandbox resource limits and isolation (timed out).");
});

test("spawn errors omit native messages and paths while cancellation keeps its original error", async () => {
  const missing = processFixture();
  const result = missing.result.catch(error => error);
  missing.child.emit("error", Object.assign(new Error("missing C:/fixture/private-name/program"), { code: "ENOENT" }));
  const failure = await result;
  expect(failure).toMatchObject({ stage: "wsl_import", exitCode: null, osCode: "ENOENT" });
  expect(String(failure) + JSON.stringify(failure)).not.toContain("private-name");
  const controller = new AbortController();
  const cancelled = processFixture({ signal: controller.signal, stage: "wsl_import" });
  const cancellation = cancelled.result.catch(error => error);
  controller.abort();
  const aborted = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  cancelled.child.emit("error", aborted);
  await expect(cancellation).resolves.toBe(aborted);
  expect(() => runHost({ file: "unused", args: [], env: {} }, { signal: controller.signal })).toThrow();
});

test("status exposes the safe stage message through the existing response fields", async () => {
  vi.mocked(readIdentity).mockRejectedValue(new HostOperationError("wsl_import", "host_operation_failed", 4294967295, "ERROR_UNHANDLED_EXCEPTION"));
  const status = await describeSandboxHost();
  expect(status).toEqual({ platform: process.platform, state: "setup_required",
    message: "Sandbox preparation stopped while importing the WSL distribution (exit 4294967295; ERROR_UNHANDLED_EXCEPTION)." });
  expect(spawn).not.toHaveBeenCalled();
});

test("a guest account collision explains the blocked setup without exposing account details", async () => {
  const f = processFixture({ stage: "guest_bootstrap" });
  const result = f.result.catch(error => error);
  f.stderr.write("private input\nABOT_WSL_ACCOUNT_CONFLICT\n");
  f.child.emit("close", 1);
  expect(describeHostOperationError(await result)).toBe(
    "Sandbox preparation stopped because ABot could not verify exclusive use of its WSL user resource group.");
});

test("a failed isolated readiness check reaches status only as a fixed safe product reason", async () => {
  const f = processFixture({ stage: "guest_readiness" });
  const result = f.result.catch(error => error);
  f.stderr.write("private tool output\nABOT_SANDBOX_READINESS_CHECK_FAILED\n");
  f.child.emit("close", 1);
  const error: unknown = await result;
  const message = "Sandbox preparation stopped because its isolated command readiness check did not complete successfully.";
  expect(describeHostOperationError(error)).toBe(message);
  expect(JSON.stringify(error) + String(error)).not.toContain("private");
  vi.mocked(readIdentity).mockRejectedValue(error);
  await expect(describeSandboxHost()).resolves.toEqual({ platform: process.platform, state: "setup_required", message });
});

test.skipIf(process.platform === "win32")("attestation reports its failing prerequisite and only prints the UID on success", () => {
  const identity = "a".repeat(64);
  const script = attestation(identity, "b".repeat(64), undefined, true)
    .replace(verifyWslBinfmtPolicy, "mock_binfmt\n")
    .replace("/usr/bin/awk -v", "mock_mounts -v")
    .replace("/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/node", "mock_node");
  // Model just the guest commands. No host file is read or modified.
  const guest = `
    id() { if [ "$1" = -u ]; then echo 1700; elif [ "$FAIL" = ACCOUNT ]; then echo unknown; else echo abot; fi; }
    cat() { if [ "$FAIL" = IDENTITY ]; then echo unknown; else echo ${identity}; fi; }
    test() {
      if [ "$1" = '!' ] && [ "$2" = -L ]; then [ "$FAIL" != PERMISSIONS ]
      elif [ "$1" = -f ]; then [ "$FAIL" != FILE_TYPES ]
      elif [ "$1" = -d ] || [ "$1" = -x ]; then return 0
      else command test "$@"; fi
    }
    stat() {
      case "$2" in
        %u:%g:%h) echo 0:0:1 ;;
        %a) echo 644 ;;
        *) echo 0 ;;
      esac
    }
    find() { :; }
    mock_binfmt() { [ "$FAIL" != BINFMT ]; }
    mock_mounts() { [ "$FAIL" != MOUNTS ]; }
    mock_node() { if [ "$FAIL" = NODE ]; then return 37; fi; }
    findmnt() { if [ "$FAIL" != SCRATCH ]; then echo 'tmpfs abot-sandbox'; fi; }
    sha256sum() {
      read -r sum path
      case "$path" in
        /etc/abot-sandbox-installation) [ "$FAIL" != IDENTITY ] ;;
        /etc/wsl.conf) [ "$FAIL" != WSL_CONFIG ] ;;
        *) [ "$FAIL" != HELPER ] ;;
      esac
    }
  `;
  function run(fail: string) {
    return spawnSync("/bin/sh", ["-s"], { input: guest + script, encoding: "utf8", env: { FAIL: fail } });
  }
  const cases = {
    ACCOUNT: "the sandbox user account", IDENTITY: "the sandbox installation identity",
    PERMISSIONS: "ownership and permissions of the installed sandbox files", MOUNTS: "the sandbox filesystem mount policy",
    WSL_CONFIG: "the sandbox filesystem mount policy", NODE: "Node.js 22.12 or newer in the sandbox",
    FILE_TYPES: "ownership and permissions of the installed sandbox files",
    SCRATCH: "the sandbox scratch filesystem", HELPER: "the integrity of the installed sandbox helper",
  };
  for (const [failure, check] of Object.entries(cases)) {
    const { status, stdout, stderr } = run(failure);
    expect(status).toBe(failure === "NODE" ? 37 : 1);
    expect(stdout).toBe("");
    const osCode = reportedHostOsError([Buffer.from(stderr)], "guest_attestation");
    const error = new HostOperationError("guest_attestation", "host_operation_failed", status, osCode);
    expect(describeHostOperationError(error)).toBe("Sandbox preparation could not verify " + check + ".");
  }
  expect(run("BINFMT")).toMatchObject({ status: 1, stdout: "", stderr: "ABOT_ATTEST_BINFMT\n" });
  expect(run("")).toMatchObject({ status: 0, stdout: "1700\n", stderr: "" });
});

test("only an exact attestation marker from the attestation stage becomes a product reason", async () => {
  const f = processFixture({stage: "guest_attestation"});
  const failure = f.result.catch(error => error);
  f.stderr.write("private path\nABOT_ATTEST_");
  f.stderr.write("HELPER\n");
  f.child.emit("close", 1);
  const error = await failure;
  vi.mocked(readIdentity).mockRejectedValue(error);
  expect((await describeSandboxHost()).message).toBe("Sandbox preparation could not verify the integrity of the installed sandbox helper.");
  expect(JSON.stringify(error)).not.toContain("private path");
  for (const text of ["ABOT_ATTEST_UNKNOWN", "prefix ABOT_ATTEST_HELPER", "ABOT_ATTEST_HELPER private-path"])
    expect(reportedHostOsError([Buffer.from(text)], "guest_attestation")).toBeUndefined();
  expect(reportedHostOsError([Buffer.from("ABOT_ATTEST_HELPER")], "guest_bootstrap")).toBeUndefined();
});

test.each([
  ["lima_create", 'field `param` key "private-name" is not used in any provision, probe, copyToHost, or portForward', "LIMA_TEMPLATE_REJECTED", "creating the private Lima VM"],
  ["lima_extract", "write /private-name/file: no space left on device", "ENOSPC", "extracting the verified Lima release"],
  ["lima_start", "private-name reports VZErrorDomain Code=1", "LIMA_VIRTUALIZATION_ERROR", "starting and provisioning the private Lima VM"],
  ["lima_inspect", "open /private-name: permission denied", "EACCES", "checking the private Lima VM"],
  ["lima_start", "download https://private-name: lookup private-name: no such host", "LIMA_DOWNLOAD_DNS", "starting and provisioning the private Lima VM"],
  ["lima_create", "private-name unsupported diagnostic", undefined, "creating the private Lima VM"],
] as const)("Lima stage %s surfaces only a recognized cause and its exit code", async (stage, raw, osCode, label) => {
  const f = processFixture({ stage });
  const result = f.result.catch(error => error);
  f.stderr.write(raw);
  f.child.emit("close", 1);
  const error = await result;
  expect(error).toMatchObject({ stage, exitCode: 1, osCode });
  vi.mocked(readIdentity).mockRejectedValue(error);
  const status = await describeSandboxHost();
  expect(status.message).toContain(label + " (exit 1");
  expect(status.state).toBe("setup_required");
  expect(JSON.stringify(error) + status.message).not.toContain("private-name");
});

test("a filesystem setup error explains the action without private paths or arbitrary error messages", async () => {
  vi.mocked(readIdentity).mockRejectedValueOnce(Object.assign(new Error("could not write /private-name"), { code: "ENOSPC" }));
  const { state, message } = await describeSandboxHost();
  expect(state).toBe("setup_required");
  expect(message).toContain("Free disk space");
  expect(message).not.toContain("private-name");
});
