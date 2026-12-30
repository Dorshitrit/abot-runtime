import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { runManagedGuest } from "../command-sandbox/bridge/client.js";
import { getManagedGuestInvocation } from "../command-sandbox/host/readiness.js";
import { createDefaultToolRegistry } from "../default-environment-adapters.js";
import { bindSandboxRequestPaths } from "../command-sandbox/request-authority.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { restrictToolRegistryToRequestMode } from "../capabilities/request-permission-tool-registry.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { createRuntimeConfig, disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";

vi.mock("../command-sandbox/host/readiness.js", () => ({getManagedGuestInvocation: vi.fn()}));
vi.mock("../command-sandbox/bridge/client.js", () => ({runManagedGuest: vi.fn()}));
afterEach(async () => { vi.resetAllMocks(); await disposeCompositionFixtures(); });

test.each(["ask", "full_access", "full_plus"] as const)("bundled EXEC saves to the selected project after the %s approval policy admits the command", async mode => {
  const config = {...await createRuntimeConfig(), toolSandboxEnabled: true,
    plugins: {enabled: true, allow: ["exec.exec", "system.system_command"]}};
  const registry = createDefaultToolRegistry(config);
  const resources = new RequestToolResources();
  try {
    const directory = join(await realpath(config.paths.rootDir), "project");
    await mkdir(directory);
    const project = {id: "project", name: "Demo", directory, createdAt: new Date().toISOString()};
    await runtimeProjectRepository(config.paths.runtimeDir).create(project);
    const session = {id: "chat", project};
    const scoped = await bindSandboxRequestPaths({runtimeDirectory: config.paths.runtimeDir, sessionId: session.id,
      requestId: "commands", session, requestWorkingDirectory: directory, onDispose: resources.onRequestDispose});
    const prepared = await registry.prepareRequest!({requestId: "commands", rootContractId: "execution",
      sandboxPathResolver: scoped.resolver, runtimePathResolver: scoped.resolver,
      requestState: resources.state, onRequestDispose: resources.onRequestDispose});
    const enabled = restrictToolRegistryToRequestMode(prepared, mode);
    const registrations = enabled.listNormalInvocations!();
    for (const name of ["exec", "system_command"]) {
      const declared = registry.getDefinition(name);
      expect(declared?.pluginName).toBe(name === "exec" ? "exec" : "system");
      expect(enabled.getDefinition(name)).toEqual(declared);
      const operation = registrations.find(item => item.toolName === name)?.contract.operations[0];
      expect(operation?.approval).toBe("always");
      expect(operation?.summary).toContain(name === "exec" ? "offline" : "Sandbox");
      if (name === "exec") expect(operation?.summary).toContain("node and npm");
    }
    const file = join(directory, "result.txt");
    const requestToolApproval = vi.fn(async () => {
      expect(runManagedGuest).not.toHaveBeenCalled();
      await expect(readFile(file)).rejects.toMatchObject({code: "ENOENT"});
      return {approved: true};
    });
    vi.mocked(getManagedGuestInvocation).mockResolvedValue({
      file: "fixture-guest", args: [], env: {}, release: async () => {},
    });
    vi.mocked(runManagedGuest).mockReturnValue({
      stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
      completion: Promise.resolve({
        exitCode: 0, omitted: 0, changes: [{path: "result.txt", after: "saved", executable: false}],
      }),
    });
    const executor = createRegisteredToolNormalInvocationExecutor({
      registrations, toolRegistry: enabled, requestId: "commands", toolPermissionMode: mode,
      abortSignal: new AbortController().signal, nextApprovalId: () => "approval",
      toolApprovalController: {requestToolApproval},
    });
    const handle = executor.operations.find(item => item.operation.operationId === "execute_command")!.handle;
    const command = "printf saved > result.txt";
    const action = await executor.prepare({handle, controls: {command}});
    if (action.status !== "prepared") throw new Error(action.code);
    const explicit = await executor.prepare({handle, controls: {command, cwd: "."}});
    const nested = await executor.prepare({handle, controls: {command, cwd: "sub"}});
    if (explicit.status !== "prepared" || nested.status !== "prepared") throw new Error("explicit cwd rejected");
    const first = await executor.prepare({handle, controls: {command: "cat", stdin: "saved"}});
    const second = await executor.prepare({handle, controls: {command: "cat", stdin: "saved\n"}});
    if (first.status !== "prepared" || second.status !== "prepared") throw new Error("stdin rejected");
    expect(first.actionFingerprint).not.toBe(second.actionFingerprint);
    if (mode !== "full_plus") expect(first.approvalRequest?.call.params).toEqual({command: "cat", stdin: "saved", cwd: "."});
    expect(action.actionFingerprint).toBe(explicit.actionFingerprint);
    expect(action.actionFingerprint).not.toBe(nested.actionFingerprint);
    expect(Boolean(action.approvalRequest)).toBe(mode !== "full_plus");
    if (mode !== "full_plus") expect(action.approvalRequest?.call).toEqual({tool: "exec", params: {command, cwd: "."}});
    const result = await action.execute();
    expect(result).toMatchObject({status: "executed", result: {ok: true, data: {appliedFiles: 1}}});
    expect(requestToolApproval).toHaveBeenCalledTimes(mode === "full_plus" ? 0 : 1);
    expect(await readFile(file, "utf8")).toBe("saved");
  } finally { await resources.dispose(); }
});
