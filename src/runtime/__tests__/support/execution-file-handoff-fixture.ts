import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolModuleDeclaration, ToolNormalInvocationInput } from "../../../capabilities/tool-types.js";
import { createConfiguredToolRegistry } from "../../capabilities/configured-tool-registry.js";
import { createRuntimeToolPathResolver } from "../../capabilities/runtime-target-path.js";
import { RequestToolState } from "../../capabilities/request-tool-state.js";
import { createRequestWorkerCapabilityProvider } from "../../request/worker-capability-composition.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./request-execution-scope.js";
import { loadPublicRuntimeConfig } from "../public-runtime-config-fixture.js";
import { filePayloadFixture } from "./execution-file-payload-fixture.js";
import { filesystemScopeFixture } from "./filesystem-scope-integration-fixture.js";
import type { ModelGatewayClient, RuntimeConfig, ToolPermissionMode } from "../../ports.js";

const path = { type: "string", minLength: 1, maxLength: 4096 } as const;
const line = { type: "integer", minimum: 1, maximum: 1000 } as const;
const inputs = {
  read_text: { type: "object", additionalProperties: false, required: ["path"],
    properties: { path, start_line: line, end_line: line, locator: path, context_lines: line } },
  create_text: { type: "object", additionalProperties: false, required: ["path"], properties: { path } },
  edit_text: { type: "object", additionalProperties: false, required: ["path", "range_ref"],
    properties: { path, range_ref: path } },
} satisfies Record<string, ToolNormalInvocationInput>;
type FileTool = keyof typeof inputs;

/** Tiny registered source and sink for testing the runtime's file author and approval boundaries. */
export function fileTestModules(config: RuntimeConfig,
  names: readonly FileTool[] = ["read_text", "create_text", "edit_text"]): ToolModuleDeclaration[] {
  const resolve = (value: unknown) => createRuntimeToolPathResolver(config.paths).resolve(value);
  const windows = new Map<string, { path: string; text: string; before: string; selected: string; after: string }>();
  function receipt(path: string, text: string, start = 1, end?: number) {
    const lines = text.split(/(?<=\n)/u);
    const selected = lines.slice(start - 1, end).join("");
    const range_ref = "range:" + (windows.size + 1);
    windows.set(range_ref, { path, text, selected,
      before: lines.slice(0, start - 1).join(""), after: end ? lines.slice(end).join("") : "" });
    return { ok: true, content: `range_ref: ${range_ref}\n${selected}`, data: { path, range_ref,
      eventMeta: { startLine: start, endLine: end ?? lines.length, totalLines: lines.length,
        complete: selected === text, truncated: false, outputPreview: selected } } };
  }
  return names.map((name): ToolModuleDeclaration => {
    const input = inputs[name];
    const writer = name !== "read_text";
    return {
      definition: { name, pluginName: "fixture-documents", executionPolicies: ["execution-agent-v1"],
        catalogGroups: [writer ? "write" : "read"],
        runtimePathBindings: [{ operationId: name, param: "path", base: "worker_working_directory" }],
        ...(writer ? { payloadChannelSpec: { outputParam: "content", params: ["content"], generationMode: "raw_text" } } : {}) },
      normalInvocation: { version: 1, operations: [{ operationId: name, summary: `Fixture: ${name.replace("_", " ")}.`,
        input, selectionControlIds: input.required, approval: "request_policy",
        effect: writer ? "mutating" : "read_only",
        ...(writer ? { payload: { kind: "raw_text", param: "content", instructions: "Write exact text.",
          minBytes: 0, maxBytes: 262_144 } } : {}) }] },
      prepareRequest: async modules => modules,
      ...(writer ? { adapter: {
        executionBinding({ params }) {
          const file = resolve(params.path).absolutePath;
          return { identity: existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "new" };
        },
        async preparePayload({ params }) {
          const path = String(params.path);
          const file = resolve(path).absolutePath;
          const authoringContract = "execution_file_v1";
          if (name === "create_text") {
            if (existsSync(file)) throw new Error("Target already exists.");
            return { authoringContract, context: { mode: "create", path }, bind: body => body };
          }
          const source = windows.get(String(params.range_ref));
          if (source?.path !== path) throw Object.assign(new Error("Unknown source."), { code: "source_invalid" });
          function check(message: string) {
            if (readFileSync(file, "utf8") !== source!.text)
              throw Object.assign(new Error(message), { code: "filesystem_target_changed" });
          }
          check("The file changed after the range was read. Read it again.");
          return { authoringContract, context: { mode: "range", path, sourceText: source.selected },
            bind(body) {
              check("The target changed after payload preparation. Read it again.");
              return source.before + body + source.after;
            } };
        },
      } } : {}),
      async implementation(params, context) {
        const path = String(params.path);
        const target = resolve(path);
        const file = target.absolutePath;
        if (writer) {
          if (existsSync(file)) await context?.backupBeforeFileMutation?.(target, createHash("sha256").update(readFileSync(file)).digest("hex"));
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, String(params.content));
        } else if (!existsSync(file) || params.locator) {
          return { ok: false, errorCode: "source_not_found", content: "Source not found." };
        }
        const result = receipt(path, readFileSync(file, "utf8"), params.start_line as number, params.end_line as number);
        return writer ? { ...result, data: { ...result.data, mutationEvidence: true } } : result;
      },
    };
  });
}

export async function executionFileScopeFixture(capacity: number, names: readonly FileTool[]) {
  const fixture = await filesystemScopeFixture("execution-agent-v1", capacity);
  const registry = createConfiguredToolRegistry(fixture.config, fileTestModules(fixture.config, names));
  return { ...fixture, registry, run: (model: ModelGatewayClient) => fixture.run(model, registry) };
}

export const toolSelection = (path = "dependency.txt") => ({
  action: "invoke_capability", capabilityId: "read_text", selectionControls: { path },
});
export const createSelection = (path = "target.txt") => ({
  action: "invoke_capability", capabilityId: "create_text", operationObjective: `Write ${path} using the exact dependency.`,
  selectionControls: { path },
});
export type HandoffModelInput = Parameters<ModelGatewayClient["invoke"]>[0];

export async function fileHandoffFixture(permission: ToolPermissionMode = "full_access",
  selection: Record<string, unknown> = createSelection()) {
  const root = await mkdtemp(join(tmpdir(), "ea-handoff-"));
  const base = loadPublicRuntimeConfig([]);
  const config = { ...base, paths: { ...base.paths, agentWorkDir: root, workspaceDir: join(root, "workspace") } };
  await mkdir(config.paths.workspaceDir, { recursive: true });
  const f = await filePayloadFixture();
  const states: RequestToolState[] = [];
  const inputs: HandoffModelInput[] = [];
  const events: { name: string; [key: string]: unknown }[] = [];
  const decisions: Record<string, unknown>[] = [
    { action: "search_tools", query: "create_text read_text" },
    { ...selection, workingDirectory: null },
  ];
  const authors: Array<(input: HandoffModelInput) => string | Promise<string>> = [];
  f.invoke.mockImplementation(async (input) => {
    inputs.push(input);
    if (input.modelStep === "execution.file_payload.raw") {
      const author = authors.shift();
      if (!author) throw new Error("unexpected_file_author");
      return { text: await author(input), meta: {} };
    }
    if (input.modelStep === "execution.response") return { text: "Done.", meta: {} };
    if (input.modelStep !== "execution.decision") throw new Error(`unexpected_step:${input.modelStep}`);
    const decision = decisions.shift() ?? { action: "respond" };
    return { text: JSON.stringify({ decision }), meta: {} };
  });
  async function compose(snapshot?: unknown) {
    const state = new RequestToolState();
    states.push(state);
    if (snapshot) state.restore(snapshot);
    const registry = createConfiguredToolRegistry(config, fileTestModules(config));
    const preparedRegistry = await registry.prepareRequest!({
      requestId: f.request.requestId, rootContractId: "execution_agent",
      runtimePathResolver: createRuntimeToolPathResolver(config.paths), requestState: state.port,
    });
    state.assertRestoredStateClaimed();
    const request = createTestRequestExecutionScopeWithCapabilities({
      ...f.request, toolPermissionMode: permission,
      ...(permission === "ask" ? { approvalGate: { resolve: async () => ({ kind: "awaiting_approval" as const }) } } : {}),
      onEvent: (name, value) => events.push({ name, ...value }),
    }, (view) => createRequestWorkerCapabilityProvider({
      request: view, runtimeConfig: config, toolRegistryOverride: preparedRegistry,
      executionPolicyAuthority: f.request.executionPolicy.authority,
    }), { executionPolicy: f.request.executionPolicy });
    return { request, state };
  }
  const initial = await compose();
  return { ...f, ...initial, root, inputs, events, authors, decisions, compose,
    async dispose() {
      await Promise.all(states.map((state) => state.dispose()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
