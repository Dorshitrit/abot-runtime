import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { prepareSystemRequestModules } from "../../../plugins/system/source/request-system-modules.js";
import { selectedSystemModules, systemRequestPluginFixture, connectedSystemHost } from "./support/system-request-plugin-fixture.js";
import { SYSTEM_SANDBOX_CAPABILITY, SYSTEM_OUTPUT_CAPABILITY } from "../../computer-access/companion/command-output-protocol.js";
import { HOST_SECRET_PROTECTION_CAPABILITY } from "../../computer-access/companion/secret-protection-protocol.js";
import { successResult } from "../../plugin-sdk/index.js";

const pathFor = (id: string) => createRuntimeToolPathResolver({ agentWorkDir: join(tmpdir(), id), workspaceDir: join(tmpdir(), id, "workspace") });
async function fixture(id?: string, modern = false) {
  const host = systemRequestPluginFixture();
  const native = vi.fn(async () => successResult({ content: "native" }));
  if (modern) host.readHostStatus.mockResolvedValue({ ...connectedSystemHost,
    capabilities: [HOST_SECRET_PROTECTION_CAPABILITY, SYSTEM_OUTPUT_CAPABILITY, SYSTEM_SANDBOX_CAPABILITY] });
  const modules = await prepareSystemRequestModules("/runtime", selectedSystemModules(["system_command", "system_launch"]), {
    ...(id ? { sandbox: { paths: pathFor(id) } } : {}),
    observeTargets: host.observeTargets, connection: host,
    createNativeHandlers: () => ({ system_command: native, system_launch: native }),
  });
  return { ...host, native, command: modules[0]!, launch: modules[1]! };
}
const params = { target: "windows", cwd: ".", command: "demo" };
const binding = (module: Awaited<ReturnType<typeof fixture>>["command"], target: string) =>
  module.adapter!.executionBinding!({ tool: "system_command", params: { ...params, target } }, { toolPermissionMode: "ask" });

test("a sandboxed request requires the sandbox-specific route, fails before sending to a legacy Companion, and preserves desktop launch", async () => {
  const f = await fixture("project");
  expect(await f.command.implementation(params)).toMatchObject({ ok: false, errorCode: "system_companion_sandbox_unavailable" });
  expect(f.executeHostOperation).not.toHaveBeenCalled();
  expect(await f.command.implementation({ ...params, target: "linux" })).toMatchObject({ ok: false, errorCode: "system_sandbox_target_unavailable" });
  expect(f.native).not.toHaveBeenCalled();
  expect(await f.launch.implementation({ target: "linux", application_id: "demo" })).toMatchObject({ ok: true });
  expect(f.native).toHaveBeenCalledOnce();
});

test("supported remote commands send only the required wire operation and cannot widen the receiver's workspace", async () => {
  const f = await fixture("project", true);
  expect(f.command.normalInvocation.operations[0]!.summary).toContain("Linux Bash on Windows");
  expect(f.command.normalInvocation.operations[0]!.summary).toContain("empty workspace");
  expect(f.launch.normalInvocation.operations[0]!.summary).not.toContain("Bash");
  expect(await f.command.implementation({ ...params, cwd: "/somewhere" })).toMatchObject({ ok: false });
  expect(f.executeHostOperation).not.toHaveBeenCalled();
  f.executeHostOperation.mockResolvedValueOnce({ ok: false, content: "unavailable", producedNewInformation: false, errorCode: "sandbox_backend_unavailable" });
  expect(await f.command.implementation(params)).toMatchObject({ ok: false, errorCode: "sandbox_backend_unavailable" });
  expect(f.executeHostOperation.mock.calls.map(([, request]) => request.operation)).toEqual(["system_command_sandbox_capture"]);
});

test("remote staged changes are explicitly location-bound after complete output transfer", async () => {
  const f = await fixture("project", true);
  const legacy = systemRequestPluginFixture().executeHostOperation;
  f.executeHostOperation.mockImplementation(async (root, input) => {
    if (input.operation !== "system_command_sandbox_capture") return legacy(root, input);
    const receipt = await legacy(root, { ...input, operation: "system_command_capture" });
    return { ...receipt, data: { ...receipt.data, changeSetId: "remote-changes" } };
  });
  expect(await f.command.implementation(params)).toMatchObject({ ok: true, stdout: f.commandOutput,
    data: { changeSetId: "remote-changes", changeSetLocation: "companion", outputDelivery: "complete" } });
  expect(f.executeHostOperation.mock.calls.map(([, request]) => request.operation)).toEqual([
    "system_command_sandbox_capture", "system_command_output", "system_command_output_close",
  ]);
});

test("approval identities invalidate sandbox-mode or source-project changes while untouched host bindings stay stable", async () => {
  const first = await fixture("one");
  const second = await fixture("two");
  const off = await fixture();
  expect((await binding(first.command, "linux")).identity).not.toBe((await binding(second.command, "linux")).identity);
  expect((await binding(first.command, "linux")).identity).not.toBe((await binding(off.command, "linux")).identity);
  expect((await binding(first.command, "windows")).identity).not.toBe((await binding(off.command, "windows")).identity);
  const call = { tool: "system_launch", params: { target: "linux", application_id: "demo" } };
  const auth = { toolPermissionMode: "ask" as const };
  expect(await first.launch.adapter!.executionBinding!(call, auth)).toEqual(await off.launch.adapter!.executionBinding!(call, auth));
});
