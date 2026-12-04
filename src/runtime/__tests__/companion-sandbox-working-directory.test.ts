import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import { createCompanionCommandSandbox } from "../../computer-access/companion/command-sandbox.js";
import { createCommandSandbox } from "../command-sandbox/service.js";
import { isHostOperation, isHostWireOperation } from "../../computer-access/companion/protocol.js";
import { assertNativeOperationTarget, readNativeServerMessage } from "../../computer-access/companion/native-messages.js";
import { companionReleaseStatus } from "../../computer-access/companion/release-version.js";

vi.mock("../command-sandbox/service.js", () => ({ createCommandSandbox: vi.fn() }));
const hostId = "550e8400-e29b-41d4-a716-446655440000";
const id = "550e8400-e29b-41d4-a716-446655440001";
const operation = "system_command_sandbox_capture" as const;
const request = { cwd: ".", command: "demo", timeoutMs: 2000 };
test("the receiver supplies an empty per-pair source distinct from captured state and pairing credentials", async () => {
  const parent = await mkdtemp(join(tmpdir(), "abot-companion-workspace-"));
  try {
    await writeFile(join(parent, "connection.json"), "fixture-private-pairing");
    const start = vi.fn(async () => ({
      stdout: Readable.from([]), stderr: Readable.from([]), completion: Promise.resolve({ exitCode: 0 }), cancel: vi.fn(),
    }));
    vi.mocked(createCommandSandbox).mockReturnValue({ start });
    const sandbox = createCompanionCommandSandbox(parent, () => hostId);
    await expect(sandbox.start({ ...request, cwd: parent })).rejects.toThrow("empty sandbox workspace");
    expect(createCommandSandbox).not.toHaveBeenCalled();
    await sandbox.start(request);
    const dirs = vi.mocked(createCommandSandbox).mock.calls[0]![0];
    const canonicalOwner = join(await realpath(parent), "command-sandboxes", hostId);
    expect(dirs.workspaceDir).toBe(join(canonicalOwner, "workspace"));
    expect(dirs.agentWorkDir).toBe(dirs.workspaceDir);
    expect(dirs.stateDir).toBe(join(canonicalOwner, "state"));
    expect(await readdir(dirs.workspaceDir)).toEqual([]);
    expect(start).toHaveBeenCalledWith({ ...request, cwd: dirs.workspaceDir });
    expect(await readFile(join(parent, "connection.json"), "utf8")).toBe("fixture-private-pairing");
    await writeFile(join(dirs.workspaceDir, "unexpected"), "fixture");
    await expect(sandbox.start(request)).rejects.toThrow("no longer empty");
    expect(start).toHaveBeenCalledOnce();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("the private wire operation preserves native target and payload field validation and offers an upgrade for old companions", () => {
  expect(isHostWireOperation(operation)).toBe(true);
  expect(isHostOperation(operation)).toBe(false);
  const message = { type: "execute" as const, id, hostId, operation, params: { target: "windows", cwd: ".", command: "demo" } };
  expect(readNativeServerMessage(JSON.stringify(message))).toEqual(message);
  expect(() => assertNativeOperationTarget(message, "windows")).not.toThrow();
  expect(() => assertNativeOperationTarget(message, "linux")).toThrow();
  expect(() => assertNativeOperationTarget({ ...message, params: { ...message.params, workspaceRoot: "/private" } }, "windows")).toThrow();
  expect(companionReleaseStatus(12)).toMatchObject({ updateAvailable: true });
});
