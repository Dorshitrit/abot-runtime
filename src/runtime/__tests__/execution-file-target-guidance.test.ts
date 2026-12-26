import { executionFileScopeFixture } from "./support/execution-file-handoff-fixture.js";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type WebSocket from "ws";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { handleRunRequest } from "../request/handler.js";
import { FILE_PAYLOAD_OUTPUT_INSTRUCTIONS } from "../request/execution-file-payload/output.js";
import { PLUGIN_DISCOVERY_CATALOG_HEADER as GROUP_HEADER } from "../context/capability-descriptions.js";
import {
  capsules,
  decision,
  messages,
  type FilesystemModelInput,
} from "./support/filesystem-scope-integration-fixture.js";

type Fixture = Awaited<ReturnType<typeof executionFileScopeFixture>>;
const ACTIVE_KIND = "runtime_tool_search_results_v1";
const CAPABILITY_ID = "create_text";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each(["LUNA/index.html", "LUNA/README"])(
  "projects the registered file summary to EA and writes %s directly through RAW",
  async (path) => {
    const fixture = await executionFileScopeFixture(32_000, ["create_text"]);
    try {
      const { summary, operation } = writeMetadata(fixture);
      const body = "Exact requested file content.\n";
      const inputs: FilesystemModelInput[] = [];
      const scripted = fixture.script(
        [
          {
            step: "execution.decision",
            output: decision({
              action: "search_tools",
              query: CAPABILITY_ID,
            }),
          },
          {
            step: "execution.decision",
            output: decision({
              action: "invoke_capability",
              capabilityId: CAPABILITY_ID,
              operationObjective: `Write exactly ${JSON.stringify(body)}.`,
              selectionControls: { path },
              workingDirectory: null,
            }),
          },
          { step: "execution.file_payload.raw", output: (input) => filePayloadOutput(input.messages, body) },
          {
            step: "execution.decision",
            output: decision({ action: "respond" }),
          },
          { step: "execution.response", output: `Created ${path}.` },
        ],
        (input) => inputs.push(input),
      );

      expect(await readdir(fixture.config.paths.agentWorkDir)).toEqual([]);
      await run(
        fixture,
        scripted.model,
        `Create ${path} containing exactly ${JSON.stringify(body)}.`,
      );
      scripted.assertComplete();
      expect(inputs.map(({ modelStep }) => modelStep)).toEqual([
        "execution.decision",
        "execution.decision",
        "execution.file_payload.raw",
        "execution.decision",
        "execution.response",
      ]);

      for (const input of inputs.filter(
        ({ modelStep }) => modelStep === "execution.decision",
      )) {
        const groups = messages(input).filter(({ content }) =>
          content.startsWith(GROUP_HEADER),
        );
        expect(groups).toHaveLength(0);
        expect(occurrences(groups, summary)).toBe(0);
        const active = capsules(input, ACTIVE_KIND);
        expect(occurrences(active, summary)).toBe(input === inputs[0] ? 0 : 1);
        expect(active.flatMap((capsule) => capsule.matches)).toEqual(
          input === inputs[0]
            ? []
            : [{ capabilityId: CAPABILITY_ID, summary }],
        );
      }

      const selection = invocationVariants(inputs[1]!).find(({ properties }) =>
        properties.capabilityId.enum.includes(CAPABILITY_ID),
      );
      expect(selection).toBeDefined();
      expect(selection!.properties.selectionControls).toEqual(operation.input);
      expect(operation.input).toEqual({
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", minLength: 1, maxLength: 4096 },
        },
        required: ["path"],
      });

      const raw = inputs[2]!;
      expect(messages(raw)[0]).toMatchObject({
        role: "system",
        content: expect.stringContaining(FILE_PAYLOAD_OUTPUT_INSTRUCTIONS),
      });
      expect(occurrences(messages(raw), FILE_PAYLOAD_OUTPUT_INSTRUCTIONS)).toBe(1);
      expect(JSON.stringify(messages(raw))).not.toContain("lookupPrefix");
      const prefix = "Canonical runtime context:\n";
      const canonical = messages(raw).filter(({ content }) =>
        content.startsWith(prefix),
      );
      expect(canonical).toHaveLength(1);
      const context = JSON.parse(canonical[0]!.content.slice(prefix.length));
      expect(context).toMatchObject({
        kind: "execution_file_evidence_v1",
        settledCapabilityResults: [],
      });
      expect(capsules(raw, "execution_file_assignment_v1")).toEqual([
        expect.objectContaining({
          authority: "accepted_assignment", path, mode: "create", objective: `Write exactly ${JSON.stringify(body)}.`,
          outputProtocol: {
            abortPrefix: expect.any(String), evidencePrefix: expect.any(String), suffix: expect.any(String),
          },
        }),
      ]);
      const source = capsules(raw, "execution_file_source_v1");
      expect(source).toEqual([expect.objectContaining({ path, mode: "create" })]);
      expect(source[0]).not.toHaveProperty("sourceText");
      expect(source[0]).not.toHaveProperty("selectedRangeContentVersion");
      expect(source[0]).not.toHaveProperty("coverage");
      // Only the EA decision receives a tool catalog.
      expect(capsules(raw, "execution_file_tools_v1")).toEqual([]);
      expect(occurrences(messages(raw), summary)).toBe(0);
      expect(
        await readFile(join(fixture.config.paths.agentWorkDir, path), "utf8"),
      ).toBe(body);
    } finally {
      await fixture.close();
    }
  },
);

test("an unrelated direct response does not select or author a filesystem operation", async () => {
  const fixture = await executionFileScopeFixture(32_000, ["create_text"]);
  try {
    const { summary } = writeMetadata(fixture);
    const inputs: FilesystemModelInput[] = [];
    const scripted = fixture.script(
      [
        {
          step: "execution.decision",
          output: decision({
            action: "respond",
          }),
        },
        { step: "execution.response", output: "Four." },
      ],
      (input) => inputs.push(input),
    );
    await run(fixture, scripted.model, "What is two plus two?");
    scripted.assertComplete();
    expect(inputs.map(({ modelStep }) => modelStep)).toEqual([
      "execution.decision",
      "execution.response",
    ]);
    expect(occurrences(messages(inputs[0]!), summary)).toBe(0);
    expect(capsules(inputs[0]!, ACTIVE_KIND)).toEqual([]);
    expect(occurrences(messages(inputs[1]!), summary)).toBe(0);
    expect(await readdir(fixture.config.paths.agentWorkDir)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

function writeMetadata(fixture: Fixture) {
  const registration = fixture.registry.listNormalInvocations!().find(
    ({ toolName }) => toolName === "create_text",
  );
  expect(registration).toBeDefined();
  const operation = registration!.contract.operations.find(
    ({ operationId }) => operationId === CAPABILITY_ID,
  );
  expect(operation).toBeDefined();
  // This suite checks projection and execution, not instruction wording.
  // Review the manifest-owned guidance semantics without freezing prompt prose.
  const summary = operation!.summary;
  expect(summary.trim()).not.toBe("");
  return { summary, operation: operation! };
}

function occurrences(value: unknown, text: string): number {
  return (
    JSON.stringify(value).split(JSON.stringify(text).slice(1, -1)).length - 1
  );
}

type InvocationVariant = {
  properties: {
    action: { enum: string[] };
    capabilityId: { enum: string[] };
    selectionControls?: unknown;
  };
};

function invocationVariants(input: FilesystemModelInput): InvocationVariant[] {
  const format = input.format as {
    schema: {
      properties: {
        decision: InvocationVariant & { anyOf?: InvocationVariant[] };
      };
    };
  };
  const schema = format.schema.properties.decision;
  return (schema.anyOf ?? [schema]).filter(({ properties }) =>
    properties.action.enum.includes("invoke_capability"),
  );
}

function run(fixture: Fixture, model: ModelGatewayClient, prompt: string) {
  return handleRunRequest(
    {
      send: (data: string) => fixture.events.push(JSON.parse(data)),
    } as unknown as WebSocket,
    {
      type: "run_request",
      requestId: "file-target-guidance-request",
      sessionId: "filesystem-session",
      input: prompt,
      agentMode: "reasoning",
      toolPermissionMode: "full_access",
      modelPreference: { profileId: "scripted", scope: "all" },
    },
    {
      runtimeConfig: fixture.config,
      sessionStore: fixture.sessions,
      toolRegistry: fixture.registry,
      modelGatewayClient: model,
      toolApprovalController: {
        requestToolApproval: async () => ({ approved: true }),
      },
    },
  );
}
