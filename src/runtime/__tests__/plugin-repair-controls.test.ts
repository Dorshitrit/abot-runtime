import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseToolNormalInvocationContract, parseToolNormalInvocationForDefinition } from "../../capabilities/normal-invocation/validator.js";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-sdk/index.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";

const pluginRoot = resolve("plugins/exec");
const manifestPath = resolve(pluginRoot, "plugin.json");

function declarations(overrides: Record<string, unknown>) {
  const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  const operation = raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.exec.operations.execute_command;
  delete operation.repairControlIds;
  Object.assign(operation, overrides);
  return {
    manifest: () => parseAgentPluginManifest(raw, "exec"),
    contract: { version: 1, operations: [{ operationId: "execute_command", ...operation }] },
  };
}

describe("operation repair controls", () => {
  it("preserves an optional input through manifest projection and native registration", () => {
    const supplied = ["cwd"];
    const { manifest, contract } = declarations({ repairControlIds: supplied });
    const parsed = manifest();
    const projected = projectManifestRuntimeContract({ manifest: parsed, pluginRoot, manifestPath }, ["exec"]);
    const normal = parseToolNormalInvocationContract("exec", contract)!;
    expect(projected.capabilities[0]!.normalInvocation).toEqual(normal);
    supplied[0] = "command";
    for (const operation of [
      parsed.extensions[ABOT_RUNTIME_EXTENSION].capabilities.exec!.operations.execute_command!,
      projected.capabilities[0]!.normalInvocation.operations[0]!,
      normal.operations[0]!,
    ]) {
      expect(operation.repairControlIds).toEqual(["cwd"]);
      expect(Object.isFrozen(operation.repairControlIds)).toBe(true);
    }
  });

  it("leaves existing undeclared operations unrestricted", () => {
    const { manifest, contract } = declarations({});
    const projected = projectManifestRuntimeContract({ manifest: manifest(), pluginRoot, manifestPath }, ["exec"]);
    expect(projected.capabilities[0]!.normalInvocation.operations[0]).not.toHaveProperty("repairControlIds");
    expect(parseToolNormalInvocationContract("exec", contract)!.operations[0]).not.toHaveProperty("repairControlIds");
  });

  it.each([
    { repairControlIds: null },
    { repairControlIds: "cwd" },
    { repairControlIds: [] },
    { repairControlIds: [""] },
    { repairControlIds: [false] },
    { repairControlIds: ["cwd", " cwd "] },
    { repairControlIds: ["unknown"] },
    { repairControlIds: ["constructor"] },
    { repairControlIds: ["command"], selectionControlIds: ["command"] },
    { repairControlIds: ["cwd"], fixedParams: { cwd: "." } },
  ])("rejects malformed or immutable inputs at both boundaries %#", overrides => {
    const { manifest, contract } = declarations(overrides);
    expect(manifest).toThrow(/repairControlIds/u);
    expect(() => parseToolNormalInvocationContract("exec", contract)).toThrow(/repairControlIds/u);
  });

  it("rejects a control removed from the effective input by staged authoring", () => {
    const { contract } = declarations({ repairControlIds: ["cwd"] });
    expect(() => parseToolNormalInvocationForDefinition({
      name: "exec", params: { command: "string", cwd: "string" },
      payloadChannelSpec: { stages: [{ outputParam: "draft" }, { outputParam: "cwd" }] },
    }, contract)).toThrow(/repairControlIds/u);
  });
});
