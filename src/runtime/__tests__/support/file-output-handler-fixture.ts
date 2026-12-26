import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ToolImplementation, ToolModuleDeclaration } from "../../../capabilities/tool-types.js";

/** A test tool exercising the host's request resolver, backup and presentation channels. */
export const fileOutputHandler: ToolImplementation = async (params, context) => {
  const target = context!.runtimePathResolver!.resolve(params.path, {
    allowedLocations: ["agent_work", "workspace"],
  });
  const content = String(params.content);
  const previous = existsSync(target.absolutePath) ? await readFile(target.absolutePath) : undefined;
  if (previous?.equals(Buffer.from(content))) {
    return { ok: true, content: "No change.", data: { eventMeta: { state: "unchanged" } } };
  }
  if (previous) {
    await context?.backupBeforeFileMutation?.(target, createHash("sha256").update(previous).digest("hex"));
  }
  await mkdir(dirname(target.absolutePath), { recursive: true });
  const root = await stat(target.rootPath, { bigint: true });
  await writeFile(target.absolutePath, content);
  try {
    context?.reportFileOutput?.({
      target,
      operation: previous ? "updated" : "created",
      rootIdentity: { device: String(root.dev), inode: String(root.ino), birthtimeNs: String(root.birthtimeNs) },
    });
  } catch {
    // Presentation is optional after the write commits.
  }
  return {
    ok: true, content: "Wrote " + target.logicalPath,
    actions: [{ type: previous ? "refine_target" : "establish_target", target: target.logicalPath }],
    data: { path: target.logicalPath, mutationEvidence: true },
  };
};

const fileInput = {
  type: "object", additionalProperties: false,
  properties: { path: { type: "string", minLength: 1, maxLength: 4096 } }, required: ["path"],
} as const;

export const fixtureReadOperation = {
  operationId: "read_one_file", summary: "Read one file.",
  input: fileInput, effect: "read_only", approval: "request_policy",
} as const;

export const fixtureFileReader: ToolModuleDeclaration = {
  definition: {
    name: "read_file", pluginName: "fixture-files", executionPolicies: ["supervisor-worker-v1"],
    catalogGroups: ["read"],
    runtimePathBindings: [{ operationId: fixtureReadOperation.operationId, param: "path", base: "worker_working_directory" }],
  },
  normalInvocation: { version: 1, operations: [fixtureReadOperation] },
  async implementation(params, context) {
    const target = context!.runtimePathResolver!.resolve(params.path, { allowedLocations: ["agent_work", "workspace"] });
    return { ok: true, content: await readFile(target.absolutePath, "utf8") };
  },
};

export const fixtureWriteOperation = {
  operationId: "write_complete_file", summary: "Write one complete file.",
  input: fileInput,
  effect: "mutating", approval: "request_policy",
  payload: { kind: "raw_text", param: "content", instructions: "Write the exact file content.", minBytes: 1, maxBytes: 1_048_576 },
} as const;

export const fixtureFileWriter: ToolModuleDeclaration = {
  definition: {
    name: "write_file", pluginName: "fixture-files", executionPolicies: ["supervisor-worker-v1"],
    pluginDescription: "Write local files for the test workspace.",
    catalogGroups: ["write"],
    runtimePathBindings: [{ operationId: fixtureWriteOperation.operationId, param: "path", base: "worker_working_directory" }],
    payloadChannelSpec: { params: ["content"], outputParam: "content", generationMode: "raw_text",
      targetParam: "path", targetRole: "operation_target", contextScope: "target_with_artifacts", targetContext: "full" },
    eventPresentation: { metadata: { path: { param: "path", kind: "string" } } },
  },
  normalInvocation: { version: 1, operations: [fixtureWriteOperation] },
  prepareRequest: async modules => modules,
  implementation: fileOutputHandler,
};
